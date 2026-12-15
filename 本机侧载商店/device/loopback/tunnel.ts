// 借「回环」脚本通道访问设备服务的隧道实现。
//
// 与 core/tunnel_session.ts 的 ManagedDeviceTunnel 同名同形：
// 设备服务层（device/services.ts）不需要区分底下是自建隧道还是借道通道，
// 因此续签（misagent）、列已装应用、上传安装等业务逻辑一行都不用改。

import { decodePlist, encodeBinaryPlist, type PlistNode } from "../../core/plist";
import type { DeviceTunnel, PlistServiceLike, TunnelService } from "../../core/device_tunnel";
import { MAX_CHUNK, type ByteStream } from "../../core/stream";
import { attachDeviceTunnel, type DeviceTunnelHandle, type PlistCodec } from "./deviceServices";
import { openLoopback, type LoopbackStatus } from "./client";

const MAX_SLOTS = 2;
const AFC_SERVICE = "com.apple.afc.shim.remote";
const HOUSE_ARREST_SERVICE = "com.apple.mobile.house_arrest.shim.remote";

const plistCodec: PlistCodec = {
  build(value: unknown) {
    return encodeBinaryPlist(value as PlistNode);
  },
  parse(bytes: Uint8Array) {
    return decodePlist(bytes);
  },
};

export class LoopbackDeviceTunnel implements DeviceTunnel {
  readonly source = "loopback";
  private closed = false;
  private activeSlots = 0;
  private readonly waiters: Array<() => void> = [];
  private serviceCache: Map<string, TunnelService> | null = null;

  constructor(private readonly handle: DeviceTunnelHandle) {}

  /** 请求回环开隧道并附着；失败时抛出可读错误。 */
  static async open(log?: (message: string) => void): Promise<LoopbackDeviceTunnel> {
    const report = log ?? (() => undefined);
    report("正在通过「回环」脚本借道连接设备…");
    const state: LoopbackStatus = await openLoopback(180_000);
    if (state.status !== "tunnel_open" || !state.ready) {
      throw new Error(
        state.message ??
          `回环未就绪（${state.status}）。请先在「回环」脚本中完成配对并开启隧道。`
      );
    }
    if (state.backend !== "python") {
      throw new Error("回环当前使用原生 RSD 后端，无法外借通道；请在回环中切换到 WASM / Python / rsd-sdk。");
    }
    const handle = await attachDeviceTunnel(state);
    if (!handle) throw new Error("回环通道附着失败");
    report("已借到回环设备通道。");
    return new LoopbackDeviceTunnel(handle);
  }

  private async acquireSlot(): Promise<() => void> {
    if (this.closed) throw new Error("回环通道已关闭");
    if (this.activeSlots >= MAX_SLOTS) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (this.closed) throw new Error("回环通道已关闭");
    this.activeSlots += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeSlots -= 1;
      this.waiters.shift()?.();
    };
  }

  async listServices(refresh = false): Promise<Map<string, TunnelService>> {
    if (this.serviceCache && !refresh) return this.serviceCache;
    const release = await this.acquireSlot();
    try {
      const list = await this.handle.listServices({ refresh });
      const map = new Map<string, TunnelService>();
      for (const item of list) map.set(item.name, { name: item.name, port: item.port });
      this.serviceCache = map;
      return map;
    } finally {
      release();
    }
  }

  async requireService(serviceName: string, refreshIfMissing = false): Promise<TunnelService> {
    let map = await this.listServices(false);
    let found = map.get(serviceName);
    if (!found && refreshIfMissing) {
      map = await this.listServices(true);
      found = map.get(serviceName);
    }
    if (!found) {
      const error = new Error(
        `设备未提供服务 ${serviceName}（RSD_SERVICE_NOT_FOUND，请确认已开启开发者模式或挂载开发者镜像）`
      );
      (error as unknown as { code: string }).code = "RSD_SERVICE_NOT_FOUND";
      throw error;
    }
    return found;
  }

  async withPlistService<T>(
    serviceName: string,
    work: (service: PlistServiceLike) => Promise<T>,
    timeoutMs = 30_000
  ): Promise<T> {
    await this.requireService(serviceName);
    const release = await this.acquireSlot();
    // AFC 需要文件读写能力：宿主 connect 通道未必提供 openAFC，
    // 这时改走一次性字节通道 + 脚本实现的分块上传/下载。
    // house_arrest 会在同一条连接上再开 AFC，所以同样要脚本实现。
    const forcePortable =
      serviceName === AFC_SERVICE || serviceName === HOUSE_ARREST_SERVICE;
    const session = await this.handle.openSession(plistCodec, { forcePortable });
    try {
      const service = await session.openService({
        serviceName,
        timeout: timeoutMs,
        maximumFrameBytes: 8_388_608,
      });
      try {
        return await work(service as PlistServiceLike);
      } finally {
        await service.connection.close().catch(() => undefined);
      }
    } finally {
      await session.close().catch(() => undefined);
      release();
    }
  }

  async withRawService<T>(
    serviceName: string,
    work: (stream: ByteStream) => Promise<T>,
    options?: { refreshServices?: boolean; timeoutMs?: number }
  ): Promise<T> {
    await this.requireService(serviceName, options?.refreshServices === true);
    const release = await this.acquireSlot();
    const raw = await this.handle.connect({
      serviceName,
      timeout: options?.timeoutMs ?? 30_000,
    });
    try {
      let readLock: Promise<unknown> = Promise.resolve();
      let writeLock: Promise<unknown> = Promise.resolve();
      const stream: ByteStream = {
        read(max: number): Promise<Uint8Array | null> {
          const clamped = Math.max(1, Math.min(MAX_CHUNK, Math.trunc(max)));
          const next = readLock.then(() => raw.read(clamped));
          readLock = next.catch(() => undefined);
          return next;
        },
        write(data: Uint8Array): Promise<void> {
          const next = writeLock.then(async () => {
            for (let offset = 0; offset < data.length; offset += MAX_CHUNK) {
              const slice = data.subarray(offset, Math.min(offset + MAX_CHUNK, data.length));
              await raw.write(slice);
            }
          });
          writeLock = next.catch(() => undefined);
          return next;
        },
        close(): Promise<void> {
          return raw.close();
        },
      };
      return await work(stream);
    } finally {
      await raw.close().catch(() => undefined);
      release();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const resume of this.waiters.splice(0)) resume();
    await this.handle.close().catch(() => undefined);
  }
}

/** 便捷入口：确保回环有隧道并附着（外部也可直接用 attachLoopbackTunnel）。 */
export async function openLoopbackTunnel(
  log?: (message: string) => void
): Promise<LoopbackDeviceTunnel> {
  return await LoopbackDeviceTunnel.open(log);
}
