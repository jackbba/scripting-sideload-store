// 回环借道上的设备服务客户端（可移植部分，移植自回环脚本 client/deviceServices.ts）。
//
// 两种取数方式：
// 1. plist 通道（本机有 DeviceServices.connect 时）：回环在本机开监听端口，宿主用原生 connect 连上去，
//    先写一个带 token 的 plist，随后这条连接直通设备的 RSD 服务——AFC 也由宿主实现，支持下载与 ZIP 转换。
// 2. 纯脚本通道：直接用一次性字节通道自己组帧（长度前缀 + 二进制 plist），AFC 用脚本实现的分块上传。
//
// 两种方式都必须在业务 plist 之前完成 RSD checkin 握手。

import { uploadClient, type ServiceIO, type UploadClient } from "./afc";
import {
  attachLoopbackTunnel,
  LOOPBACK_SCRIPT,
  type LoopbackChannel,
  type LoopbackService,
  type LoopbackTunnel,
} from "./client";

export type { UploadClient };

export interface PlistCodec {
  build(value: unknown, options: { format: "binary" }): Uint8Array;
  parse(bytes: Uint8Array): unknown;
}

export interface NativeConnectionLike {
  writePlist(value: unknown, options?: { format?: "xml" | "binary"; timeout?: number }): Promise<void>;
  readPlist(options?: { timeout?: number }): Promise<unknown>;
  openAFC?(options?: { timeout?: number }): Promise<UploadClient>;
  checkin?(options?: { timeout?: number }): Promise<void>;
  close(): Promise<void>;
}

export interface PlistConnection {
  writePlist(value: unknown, options?: { format?: "xml" | "binary"; timeout?: number }): Promise<void>;
  readPlist(options?: { timeout?: number }): Promise<unknown>;
  openAFC(options?: { timeout?: number }): Promise<UploadClient>;
  close(): Promise<void>;
}

export interface ServiceSession {
  openService(options: {
    serviceName: string;
    timeout?: number;
    maximumFrameBytes?: number;
  }): Promise<{ connection: PlistConnection }>;
  close(): Promise<void>;
}

export interface DeviceTunnelHandle {
  backend: "native" | "python";
  listServices(options?: { refresh?: boolean; timeout?: number }): Promise<LoopbackService[]>;
  connect(options: { serviceName: string; timeout?: number }): Promise<LoopbackChannel>;
  openSession(
    codec: PlistCodec,
    options?: { forcePortable?: boolean }
  ): Promise<ServiceSession>;
  close(): Promise<void>;
}

function deviceServicesGlobal(): any {
  const g = globalThis as Record<string, any>;
  const services = g.DeviceServices;
  if (!services || typeof services !== "object") return null;
  return services;
}

function serviceIO(raw: LoopbackChannel): ServiceIO {
  return {
    close: () => raw.close(),
    write: (data: Uint8Array) => raw.write(data),
    async readExact(size: number): Promise<Uint8Array> {
      const result = new Uint8Array(size);
      let offset = 0;
      while (offset < size) {
        const bytes = await raw.read(Math.min(16384, size - offset));
        if (!bytes?.length) throw new Error("RSD_UNEXPECTED_EOF");
        result.set(bytes, offset);
        offset += bytes.length;
      }
      return result;
    },
    async timed<T>(job: () => Promise<T>, timeout: number): Promise<T> {
      let timer: number | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("RSD_SERVICE_TIMEOUT"));
          void raw.close().catch(() => undefined);
        }, timeout);
      });
      try {
        return await Promise.race([job(), deadline]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

function portableConnection(io: ServiceIO, codec: PlistCodec, maximum: number): PlistConnection {
  let transferred = false;
  return {
    close: () => io.close(),
    async openAFC(options) {
      if (transferred) throw new Error("RSD_AFC_ALREADY_OPEN");
      transferred = true;
      return uploadClient(io, options?.timeout ?? 30000);
    },
    async writePlist(value, options) {
      if (transferred) throw new Error("RSD_AFC_ALREADY_OPEN");
      return io.timed(async () => {
        const bytes = codec.build(value, { format: "binary" });
        if (!bytes.length || bytes.length > maximum) throw new Error("RSD_INVALID_PLIST_LENGTH");
        const frame = new Uint8Array(4 + bytes.length);
        new DataView(frame.buffer).setUint32(0, bytes.length);
        frame.set(bytes, 4);
        await io.write(frame);
      }, options?.timeout ?? 30000);
    },
    async readPlist(options) {
      if (transferred) throw new Error("RSD_AFC_ALREADY_OPEN");
      return io.timed(async () => {
        const size = new DataView((await io.readExact(4)).buffer).getUint32(0);
        if (!size || size > maximum) throw new Error("RSD_INVALID_PLIST_LENGTH");
        return codec.parse(await io.readExact(size));
      }, options?.timeout ?? 30000);
    },
  };
}

/** RSD checkin：先发 RSDCheckin，再发 StartService，等设备把服务切到目标通道。 */
async function checkin(connection: PlistConnection, remaining: () => number): Promise<void> {
  if (typeof (connection as NativeConnectionLike).checkin === "function") {
    await (connection as NativeConnectionLike).checkin!({ timeout: remaining() });
    return;
  }
  await connection.writePlist(
    { Request: "RSDCheckin", Label: "LocalStore", ProtocolVersion: "2" },
    { timeout: remaining() }
  );
  for (const request of ["RSDCheckin", "StartService"]) {
    const message = await connection.readPlist({ timeout: remaining() });
    if (
      !message ||
      typeof message !== "object" ||
      !("Request" in (message as Record<string, unknown>)) ||
      (message as Record<string, unknown>).Request !== request ||
      (message as Record<string, unknown>).Error ||
      (message as Record<string, unknown>).EnableServiceSSL
    ) {
      throw new Error("RSD_CHECKIN_FAILED");
    }
  }
}

/** 走宿主原生 connect 的 plist 通道：首个 plist 只被回环消费，之后直通设备。 */
async function localConnection(
  sessionId: string,
  serviceName: string,
  maximumFrameBytes: number,
  remaining: () => number
): Promise<PlistConnection> {
  const reply = await ScriptSession.call<{
    status: string;
    sessionId?: string;
    auth?: string;
    port?: number;
    token?: string;
    message?: string;
  }>({
    name: LOOPBACK_SCRIPT,
    message: { command: "openServiceChannel", sessionId, serviceName, auth: "plist" },
    timeout: remaining(),
  });
  const { port, token } = reply;
  if (
    reply.status !== "service_channel" ||
    reply.auth !== "plist" ||
    reply.sessionId !== sessionId ||
    !port ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !token ||
    !/^[0-9a-f]{64}$/.test(token)
  ) {
    throw new Error(reply.message || "RSD_INVALID_CHANNEL");
  }
  const services = deviceServicesGlobal();
  if (!services || typeof services.connect !== "function") {
    throw new Error("宿主缺少 DeviceServices.connect，无法使用 plist 借道通道");
  }
  const connection: NativeConnectionLike = await services.connect({
    host: "127.0.0.1",
    port,
    maximumFrameBytes,
    timeout: remaining(),
  });
  try {
    await connection.writePlist(
      { LoopbackToken: new TextEncoder().encode(token) },
      { format: "binary", timeout: remaining() }
    );
  } catch (error) {
    await connection.close().catch(() => undefined);
    throw error;
  }
  return {
    writePlist: (value, options) => connection.writePlist(value, options),
    readPlist: (options) => connection.readPlist(options),
    openAFC: async (options) => {
      if (typeof connection.openAFC !== "function") throw new Error("RSD_AFC_UNSUPPORTED");
      return await connection.openAFC(options);
    },
    close: () => connection.close(),
  };
}

function pythonSession(
  tunnel: LoopbackTunnel,
  sessionId: string,
  useLocal: boolean,
  codec: PlistCodec
): ServiceSession {
  const children = new Set<PlistConnection>();
  let closed = false;
  return {
    async openService({ serviceName, timeout = 30000, maximumFrameBytes = 1048576 }) {
      const deadline = Date.now() + timeout;
      const remaining = () => {
        if (closed) throw new Error("RSD_SESSION_CLOSED");
        const ms = deadline - Date.now();
        if (ms <= 0) throw new Error("RSD_SERVICE_TIMEOUT");
        return ms;
      };
      const connection = useLocal
        ? await localConnection(sessionId, serviceName, maximumFrameBytes, remaining)
        : portableConnection(
            serviceIO(await tunnel.connect({ serviceName, timeout: remaining() })),
            codec,
            maximumFrameBytes
          );
      children.add(connection);
      try {
        await checkin(connection, remaining);
        if (closed) throw new Error("RSD_SESSION_CLOSED");
        return { connection };
      } catch (error) {
        children.delete(connection);
        await connection.close().catch(() => undefined);
        throw error;
      }
    },
    async close() {
      closed = true;
      await Promise.allSettled([...children].map((connection) => connection.close()));
      children.clear();
    },
  };
}

/** 附着到回环会话，得到一个可开服务、可传字节的设备句柄。 */
export async function attachDeviceTunnel(state: {
  backend?: "native" | "python";
  sessionId?: string;
  ready?: boolean;
  plistChannel?: boolean;
}): Promise<DeviceTunnelHandle | null> {
  if (state.backend !== "python") return null;
  const { sessionId, ready } = state;
  if (!sessionId || !ready) return null;
  const tunnel = await attachLoopbackTunnel({
    status: "tunnel_open",
    backend: "python",
    ready,
    sessionId,
  });
  if (!tunnel) return null;
  const services = deviceServicesGlobal();
  const local = !!state.plistChannel && !!services && typeof services.connect === "function";
  const sessions = new Set<ServiceSession>();
  let closed = false;
  return {
    backend: "python",
    async listServices(options) {
      return await tunnel.listServices(options);
    },
    async connect(options) {
      return await tunnel.connect(options);
    },
    async openSession(codec, options) {
      if (closed) throw new Error("RSD_TUNNEL_CLOSED");
      // forcePortable：宿主 connect 通道没有 AFC 能力时（如部分 Scripting 构建），
      // 改走一次性字节通道 + 脚本实现的 AFC 上传。
      const session = pythonSession(tunnel, sessionId, local && !options?.forcePortable, codec);
      sessions.add(session);
      return {
        openService: session.openService,
        close: () => {
          sessions.delete(session);
          return session.close();
        },
      };
    },
    async close() {
      closed = true;
      await Promise.allSettled([...sessions].map((session) => session.close()));
      sessions.clear();
      await tunnel.close();
    },
  };
}
