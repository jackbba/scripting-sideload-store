// 设备隧道抽象：原生 RSD 隧道与「回环借道」隧道共用的最小接口。
//
// 为什么要抽这层：
// 1. 本机 Scripting 有可能是「无开发者接口」构建（没有 VPN.localDevVPN / DeviceServices.openRSDSession），
//    此时自建隧道不可行，只能借用「回环」脚本的一次性本机通道访问同一批 RSD 设备服务。
// 2. 设备服务层（device/services.ts）只关心「拿到某个 RSD 服务并收发 plist / 原始字节」，
//    不关心底下是原生隧道还是借道通道——上层续签/安装逻辑因此完全不用改。

import type { ByteStream } from "./stream";

/** RSD 服务目录里的一项。 */
export interface TunnelService {
  name: string;
  port?: number;
}

/** AFC（文件访问）客户端的最小能力面。 */
export interface AfcClientLike {
  remove(path: string): Promise<void>;
  readDirectory(path: string): Promise<string[]>;
  makeDirectory(path: string): Promise<void>;
  upload(options: {
    localPath: string;
    remotePath: string;
    onProgress?: (progress: { bytesTransferred: number; totalBytes: number }) => void;
  }): { result: Promise<{ bytesTransferred: number }>; cancel(): void };
  download(options: {
    remotePath: string;
    localPath: string;
    onProgress?: (progress: { bytesTransferred: number; totalBytes: number }) => void;
  }): { result: Promise<{ bytesTransferred: number }>; cancel(): void };
  close(): Promise<void>;
}

/** plist 通道的连接能力（与 Scripting `DeviceServices.Connection` 语义一致）。 */
export interface PlistConnectionLike {
  writePlist(
    value: unknown,
    options?: { format?: "xml" | "binary"; timeout?: number }
  ): Promise<void>;
  readPlist(options?: { timeout?: number }): Promise<unknown>;
  openAFC(options?: { timeout?: number }): Promise<AfcClientLike>;
  close(): Promise<void>;
}

/** 一次服务会话交给上层的句柄。 */
export interface PlistServiceLike {
  connection: PlistConnectionLike;
}

export interface DeviceTunnel {
  /** 通道来源标识：`native`（自建 RSD 隧道）/ `loopback`（回环借道）。 */
  readonly source: string;
  /** 查询并缓存设备服务目录。 */
  listServices(refresh?: boolean): Promise<Map<string, TunnelService>>;
  /** 取某个服务；缺失时可刷新目录重试。 */
  requireService(serviceName: string, refreshIfMissing?: boolean): Promise<TunnelService>;
  /** 在连接配额保护下使用一个 plist 服务。 */
  withPlistService<T>(
    serviceName: string,
    work: (service: PlistServiceLike) => Promise<T>,
    timeoutMs?: number
  ): Promise<T>;
  /** 在连接配额保护下使用一个原始字节流服务。 */
  withRawService<T>(
    serviceName: string,
    work: (stream: ByteStream) => Promise<T>,
    options?: { refreshServices?: boolean; timeoutMs?: number }
  ): Promise<T>;
  /** 释放自己持有的句柄（不触碰其他脚本/回环的句柄）。 */
  close(): Promise<void>;
}
