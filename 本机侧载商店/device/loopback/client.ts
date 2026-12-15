// 「回环」脚本的 ScriptSession 客户端（可移植部分，移植自回环脚本 client/loopback.ts）。
//
// 用途：本机侧载商店不自己实现配对与 RSD 隧道，而是在本机 Scripting 没有原生开发者接口时，
// 借用回环已经配对好的隧道，通过一次性本机通道（127.0.0.1 + token）访问同一批 RSD 设备服务。
//
// 边界（重要）：
// - 只借用通道，不索取回环的配对凭据、私钥或 PSK，也不把任何凭据落盘。
// - 借来的会话由自己关闭；不调用 `releaseTunnel`——那是回环自己的句柄。

import { createConnection } from "node:net";

export const LOOPBACK_SCRIPT = "Loopback";

export interface LoopbackStatus {
  status: "paired" | "tunnel_open" | "not_paired" | "tunnel_closed" | "unsupported" | "error";
  backend?: "native" | "python";
  engine?: string;
  sessionId?: string;
  plistChannel?: boolean;
  serviceCount?: number;
  ready?: boolean;
  released?: boolean;
  message?: string;
}

export interface LoopbackService {
  name: string;
  port: number;
}

/** 借道得到的原始字节通道（与 core/stream.ts 的 ByteStream 语义一致）。 */
export interface LoopbackChannel {
  read(maximum?: number): Promise<Uint8Array | null>;
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export interface LoopbackTunnel {
  readonly sessionId: string;
  listServices(options?: { refresh?: boolean; timeout?: number }): Promise<LoopbackService[]>;
  connect(options: {
    serviceName?: string;
    port?: number;
    timeout?: number;
  }): Promise<LoopbackChannel>;
  close(): Promise<void>;
}

type ChannelReply = LoopbackStatus & {
  port?: number;
  token?: string;
  services?: Record<string, number>;
  // ScriptSession.call 的返回类型要求带索引签名。
  [key: string]: any;
};

async function call(
  command: string,
  args: Record<string, unknown> = {},
  timeout = 180_000
): Promise<ChannelReply> {
  const reply = await ScriptSession.call<ChannelReply>({
    name: LOOPBACK_SCRIPT,
    message: { command, ...args } as unknown as ScriptSession.Value,
    timeout,
  });
  return reply;
}

/** 查询回环当前的配对 / 隧道状态（从不打开 UI）。 */
export async function loopbackStatus(timeout = 60_000): Promise<LoopbackStatus> {
  return await call("status", {}, timeout);
}

/** 请求回环确保隧道就绪；已配对时不会打开配对页。 */
export async function openLoopback(timeout = 180_000): Promise<LoopbackStatus> {
  return await call("ensureTunnel", { minimizeAfterConnect: true }, timeout);
}

/**
 * 建立一次性的本机通道连接。
 * 回环在本机开一个监听端口，先把 token 以原始字节写入，随后这条连接即直通设备的 RSD 服务。
 */
function connectChannel(
  reply: ChannelReply,
  onClose: (channel: LoopbackChannel) => void
): Promise<LoopbackChannel> {
  const { port, token } = reply;
  if (
    !port ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !token ||
    !/^[0-9a-f]{64}$/.test(token)
  ) {
    throw new Error(reply.message || "回环通道参数无效");
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const chunks: Uint8Array[] = [];
    let buffered = 0;
    let paused = false;
    let closed = false;
    let failure: Error | undefined;
    let wake: (() => void) | undefined;
    const timer = setTimeout(() => finish(new Error("回环通道连接超时")), 5000);

    function finish(error?: Error): void {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      failure = error;
      reject(error ?? new Error("回环通道已关闭"));
      wake?.();
      onClose(stream);
      socket.destroy();
    }

    const stream: LoopbackChannel = {
      async read(maximum = 16384) {
        if (!Number.isInteger(maximum) || maximum < 1 || maximum > 16384) {
          throw new Error("读取长度非法");
        }
        if (wake) throw new Error("已有未完成的读取");
        if (!chunks.length && !closed) {
          await new Promise<void>((resume) => {
            wake = resume;
          });
        }
        wake = undefined;
        const chunk = chunks[0];
        if (!chunk) {
          if (failure) throw failure;
          return null;
        }
        const data = chunk.subarray(0, maximum);
        if (chunk.length <= maximum) chunks.shift();
        else chunks[0] = chunk.subarray(maximum);
        buffered -= data.length;
        if (paused && buffered < 512 * 1024) {
          paused = false;
          socket.resume();
        }
        return data;
      },
      write(data) {
        return new Promise<void>((done, fail) => {
          if (closed) return fail(failure ?? new Error("回环通道已关闭"));
          socket.write(data, (error) => (error ? fail(error) : done()));
        });
      },
      async close() {
        finish();
      },
    };

    socket.on("error", (error) => finish(error instanceof Error ? error : new Error(String(error))));
    socket.on("end", () => finish());
    socket.on("close", () => finish());
    socket.on("data", (chunk: Buffer) => {
      if (closed) return;
      buffered += chunk.length;
      if (buffered > 4 * 1024 * 1024) return finish(new Error("回环通道接收缓冲超限"));
      if (!paused && buffered >= 1024 * 1024) {
        paused = true;
        socket.pause();
      }
      chunks.push(new Uint8Array(chunk));
      wake?.();
    });
    socket.on("connect", () => {
      socket.write(new TextEncoder().encode(token), (error) => {
        if (error) return finish(error);
        clearTimeout(timer);
        resolve(stream);
      });
    });
  });
}

/**
 * 附着到回环已经打开的会话（借道句柄）。
 * 只支持 python 后端（WASM / Python / rsd-sdk）：原生 RSD 句柄回环不外借。
 */
export async function attachLoopbackTunnel(
  state: LoopbackStatus
): Promise<LoopbackTunnel | null> {
  if (state.backend !== "python") return null;
  if (!state.ready || !state.sessionId) return null;
  const sessionId = state.sessionId;
  let closed = false;
  const channels = new Set<LoopbackChannel>();

  async function request(
    command: string,
    args: Record<string, unknown> = {},
    timeout = 60_000
  ): Promise<ChannelReply> {
    if (closed) throw new Error("回环会话已关闭");
    const reply = await call(command, { sessionId, ...args }, timeout);
    if (closed || reply.sessionId !== sessionId || reply.status === "error") {
      throw new Error(reply.message || "回环会话已过期");
    }
    return reply;
  }

  async function listServices(options?: { refresh?: boolean; timeout?: number }) {
    const result = await request(
      "listServices",
      { refresh: options?.refresh === true },
      options?.timeout ?? 60_000
    );
    if (!result.services) throw new Error(result.message || "回环未返回设备服务目录");
    return Object.entries(result.services).map(([name, port]) => ({ name, port }));
  }

  return {
    sessionId,
    listServices,
    async connect(options) {
      const target: Record<string, unknown> = {};
      if (options.serviceName !== undefined) target.serviceName = options.serviceName;
      else target.port = options.port;
      const reply = await request("openServiceChannel", target, options.timeout ?? 60_000);
      const channel = await connectChannel(reply, (item) => channels.delete(item));
      if (closed) {
        await channel.close();
        throw new Error("回环会话已关闭");
      }
      channels.add(channel);
      return channel;
    },
    async close() {
      closed = true;
      await Promise.all([...channels].map((channel) => channel.close().catch(() => undefined)));
      channels.clear();
    },
  };
}
