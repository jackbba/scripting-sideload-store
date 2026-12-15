// 本机反射隧道建立编排（剥离非安装类开发者服务，专注侧载与设备通信）。
//
// 核心约束：
// 1. 支持 Scripting 内置反射（builtIn）与外部 VPN/代理工具反射（proxyApp），以及自动识别（auto）：
//    若外部反射已接通（RPPairing 已可达，或用户显式选 proxyApp），绝不调用 VPN.start()，避免顶掉外部隧道。
// 2. VPN.localDevVPN.getState() 只描述 Scripting 自己，不能当作外部 VPN 是否在线的判据。
// 3. 逐层用 typeof 安全探测 VPN / localDevVPN / DeviceServices，避免商店版缺失接口抛 ReferenceError。
// 4. RPPairing 控制连接（pairingStream）必须随 VPNRSDTunnel 一起存活，直到会话关闭。

import { discoverPairingService } from "./bonjour";
import { debugLog, describeError } from "./debug";
import type {
  DeviceTunnel,
  PlistServiceLike,
  TunnelService,
} from "./device_tunnel";
import { loadPairing, type PairingRecord } from "./pairing";
import { RemotePairingClient, RpPairingSocket, type PeerHandshakeInfo } from "./rppairing";
import { delay, MAX_CHUNK, withTimeout, type ByteStream } from "./stream";
import { connectTCP, probeTCP, probeTCPDetail } from "./tcp";

export type TunnelMode = "auto" | "builtIn" | "proxyApp" | "loopback";

export interface TunnelEndpoint {
  host: string;
  mode: TunnelMode;
}

export type StatusReporter = (message: string) => void;

const PORT_RANGE_START = 49152;
const PORT_RANGE_END = 51200;
const PORT_SCAN_BATCH = 64;
const PORT_SCAN_TIMEOUT = 200;
const PORT_CACHE_KEY = "localstore_pairing_target_v1";
const TUNNEL_OPEN_TIMEOUT_MS = 15_000;

interface PairingTarget {
  host: string;
  port: number;
}

export class ApiUnsupportedError extends Error {
  readonly code = "unsupported";
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`当前 Scripting 版本不支持开发者通道 API（缺少：${missing.join("、")}）。请使用包含 VPN/RSD 与 DeviceServices 接口的版本。`);
    this.missing = missing;
  }
}

export interface RuntimeApiSupport {
  supported: boolean;
  missing: string[];
  hasDeviceServices: boolean;
}

/** 安全探测全局 VPN 与 DeviceServices API（绝不裸引用 VPN）。 */
export function checkRuntimeApiSupport(): RuntimeApiSupport {
  const g = globalThis as Record<string, any>;
  const missing: string[] = [];
  const vpn = g.VPN;
  if (typeof vpn !== "object" || vpn === null) {
    missing.push("VPN");
  } else {
    if (typeof vpn.getState !== "function") missing.push("VPN.getState");
    if (typeof vpn.start !== "function") missing.push("VPN.start");
    const localDev = vpn.localDevVPN;
    if (typeof localDev !== "object" || localDev === null) {
      missing.push("VPN.localDevVPN");
    } else {
      for (const fn of ["getState", "setEnabled", "openRSDTunnel"]) {
        if (typeof localDev[fn] !== "function") missing.push(`VPN.localDevVPN.${fn}`);
      }
    }
  }
  const ds = g.DeviceServices;
  const hasDeviceServices =
    typeof ds === "object" && ds !== null && typeof ds.openRSDSession === "function";
  if (!hasDeviceServices) {
    missing.push("DeviceServices.openRSDSession");
  }
  return { supported: missing.length === 0, missing, hasDeviceServices };
}

function requireVpnGlobal(): VPNAPI {
  const check = checkRuntimeApiSupport();
  if (!check.supported) throw new ApiUnsupportedError(check.missing);
  return (globalThis as any).VPN as VPNAPI;
}

function storageGet<T>(key: string): T | null {
  try {
    return typeof Storage !== "undefined" ? (Storage.get<T>(key) ?? null) : null;
  } catch {
    return null;
  }
}

function storageSet(key: string, value: unknown): void {
  try {
    if (typeof Storage !== "undefined") Storage.set(key, value);
  } catch {
    // ignore
  }
}

function storageRemove(key: string): void {
  try {
    if (typeof Storage !== "undefined") Storage.remove(key);
  } catch {
    // ignore
  }
}

async function readLocalDevState(): Promise<VPNLocalDevState> {
  const vpn = requireVpnGlobal();
  try {
    return await vpn.localDevVPN.getState();
  } catch (error) {
    debugLog("vpn", "读自身隧道状态遇到并发变更，重试一次", describeError(error));
    await delay(600);
    return vpn.localDevVPN.getState();
  }
}

async function tryReadLocalDevState(): Promise<VPNLocalDevState | null> {
  try {
    return await readLocalDevState();
  } catch (error) {
    debugLog("vpn", "读自身隧道状态失败（忽略）", describeError(error));
    return null;
  }
}

/** 验证 host 是非环回、非组播、非 FakeIP 的可达数字 IPv4。 */
export function validateReflectHost(host: string): string {
  const trimmed = host.trim();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed);
  if (!m) {
    throw new Error(`反射地址必须是数字 IPv4（例如 10.7.0.1），当前为 "${trimmed}"`);
  }
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((n) => n < 0 || n > 255)) {
    throw new Error(`无效的 IPv4 地址：${trimmed}`);
  }
  if (octets[0] === 127 || octets[0] === 0) {
    throw new Error(`openRSDTunnel 不接受环回或 0.x 地址（${trimmed}），请使用 10.7.0.1 等反射地址`);
  }
  if (octets[0] >= 224) {
    throw new Error(`openRSDTunnel 不接受组播或保留地址（${trimmed}）`);
  }
  if (octets[0] === 198 && (octets[1] === 18 || octets[1] === 19)) {
    throw new Error(`openRSDTunnel 不接受 FakeIP 地址段 198.18.0.0/15（${trimmed}）`);
  }
  return trimmed;
}

/** 探测外部 VPN 反射是否已经把 host 接通（连接成功或立即 ECONNREFUSED 均代表路由已反射回本机）。 */
async function isReflectionRouteReachable(host: string): Promise<boolean> {
  const cached = storageGet<PairingTarget>(PORT_CACHE_KEY);
  const firstPort = cached && cached.host === host && cached.port > 0 ? cached.port : PORT_RANGE_START;
  for (let i = 0; i < 2; i++) {
    const res = await probeTCPDetail(host, firstPort, 1500);
    if (res.open || res.code === "ECONNREFUSED" || res.code === "ECONNRESET") {
      return true;
    }
    await delay(300);
  }
  return false;
}

let vpnStarting: Promise<VPNLocalDevState> | null = null;

async function ensureBuiltInLocalDevVPN(log: StatusReporter): Promise<VPNLocalDevState> {
  if (vpnStarting) return vpnStarting;
  vpnStarting = startBuiltInLocalDevVPN(log).finally(() => {
    vpnStarting = null;
  });
  return vpnStarting;
}

async function startBuiltInLocalDevVPN(log: StatusReporter): Promise<VPNLocalDevState> {
  const vpn = requireVpnGlobal();
  let state = await readLocalDevState();
  if (state.effectiveStatus === "active") return state;
  if (state.effectiveStatus === "unavailable") {
    throw new Error("本机隧道不可用，请确认已授予 Scripting VPN 与 localDevVPN 权限，且无冲突 VPN。");
  }
  if (!state.enabled) {
    log("启用 Scripting 本机反射开关…");
    state = await vpn.localDevVPN.setEnabled(true, { expectedState: state.expectedState });
  }
  if (state.vpnStatus !== "connected") {
    log("启动 Scripting VPN…");
    await vpn.start();
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    await delay(500);
    const polled = await tryReadLocalDevState();
    if (!polled) continue;
    state = polled;
    if (state.effectiveStatus === "active") return state;
  }
  throw new Error("Scripting 本机反射迟迟未生效，请检查 VPN 权限或改用外部代理反射模式。");
}

/**
 * 准备反射通路：
 * - proxyApp 模式：绝不调用 VPN.start()，仅确保 localDevVPN 权限/意图不挡路。
 * - auto 模式：先探测当前外部隧道是否已经可达，已可达则直接走外部通路，绝不调 VPN.start() 顶掉对方；
 *              不可达时才启动 Scripting 自身 VPN。
 * - builtIn 模式：启动 Scripting 自身 VPN 与本机反射。
 */
export async function ensureReflectionReady(
  endpoint: TunnelEndpoint,
  log: StatusReporter,
): Promise<"builtIn" | "proxyApp"> {
  requireVpnGlobal();
  const host = validateReflectHost(endpoint.host);

  if (endpoint.mode === "proxyApp") {
    const state = await tryReadLocalDevState();
    if (state?.vpnStatus === "connected") {
      log("提示：当前处于外部代理模式，但 Scripting 自身 VPN 仍连接着");
    }
    return "proxyApp";
  }

  if (endpoint.mode === "auto") {
    const selfState = await tryReadLocalDevState();
    if (selfState?.effectiveStatus === "active" && selfState.vpnStatus === "connected") {
      return "builtIn";
    }
    log("检测本机反射通路…");
    if (await isReflectionRouteReachable(host)) {
      debugLog("vpn", `检测到外部反射通路 ${host} 已就绪，保持外部 VPN 不调用 VPN.start()`);
      return "proxyApp";
    }
    debugLog("vpn", `未检测到外部反射，切换至启动 Scripting 内置本机反射`);
  }

  await ensureBuiltInLocalDevVPN(log);
  return "builtIn";
}

function isLoopback(host: string): boolean {
  return host === "::1" || host.startsWith("127.");
}

function isValidNumericIpv4(host: string): boolean {
  try {
    validateReflectHost(host);
    return true;
  } catch {
    return false;
  }
}

function pushTarget(list: PairingTarget[], target: PairingTarget): void {
  if (!list.some((x) => x.host === target.host && x.port === target.port)) {
    list.push(target);
  }
}

async function scanPorts(host: string, skip: number[]): Promise<number[]> {
  const ports: number[] = [];
  for (let base = PORT_RANGE_START; base <= PORT_RANGE_END; base += PORT_SCAN_BATCH) {
    const batch: Promise<number | null>[] = [];
    for (let port = base; port < base + PORT_SCAN_BATCH && port <= PORT_RANGE_END; port++) {
      if (skip.includes(port) || port === 62078) continue;
      batch.push(probeTCP(host, port, PORT_SCAN_TIMEOUT).then((open) => (open ? port : null)));
    }
    for (const p of await Promise.all(batch)) {
      if (p !== null) ports.push(p);
    }
  }
  return ports;
}

interface PairingControlSession {
  stream: ByteStream;
  client: RemotePairingClient;
  peer: PeerHandshakeInfo;
  host: string;
  port: number;
}

async function tryPairingTargets(
  targets: PairingTarget[],
  log: StatusReporter,
): Promise<{ session: PairingControlSession | null; lastError: unknown }> {
  let lastError: unknown = null;
  for (const target of targets) {
    let stream: ByteStream | null = null;
    try {
      stream = await connectTCP(target.host, target.port, 3500);
      const client = new RemotePairingClient(new RpPairingSocket(stream));
      const peer = await withTimeout(client.attemptPairVerify(), 5500, `${target.host}:${target.port} 握手超时`);
      log(`已连接配对服务端口 ${target.port}`);
      storageSet(PORT_CACHE_KEY, target);
      return { session: { stream, client, peer, host: target.host, port: target.port }, lastError: null };
    } catch (error) {
      lastError = error;
      if (stream) await stream.close().catch(() => undefined);
    }
  }
  return { session: null, lastError };
}

async function openPairingControl(
  host: string,
  record: PairingRecord,
  log: StatusReporter,
): Promise<PairingControlSession> {
  const candidates: PairingTarget[] = [];
  const cached = storageGet<PairingTarget>(PORT_CACHE_KEY);
  if (cached && isValidNumericIpv4(cached.host) && cached.port > 0) {
    pushTarget(candidates, cached);
  }
  pushTarget(candidates, { host, port: PORT_RANGE_START });

  const irk = record.altIrk.length === 16 ? record.altIrk : record.hostAltIrk;
  if (irk && irk.length === 16) {
    try {
      const announced = await discoverPairingService(irk, 3500);
      if (announced) {
        pushTarget(candidates, { host, port: announced.port });
        for (const addr of announced.addresses) {
          if (!isLoopback(addr) && isValidNumericIpv4(addr)) {
            pushTarget(candidates, { host: addr, port: announced.port });
          }
        }
      }
    } catch (error) {
      debugLog("scan", "Bonjour 解析失败，回退端口探测", describeError(error));
    }
  }

  const first = await tryPairingTargets(candidates, log);
  if (first.session) return first.session;

  // 若第一个端口直接超时，说明无路由（移动数据或未开反射 VPN），不盲扫几千个端口
  const probe = await probeTCPDetail(host, PORT_RANGE_START, 2000);
  if (probe.code === "ETIMEDOUT" || probe.code === "ENETUNREACH" || probe.code === "EHOSTUNREACH") {
    throw new Error(
      `无法连接本机反射地址 ${host}（${probe.code}）。请确认已连接 Wi‑Fi，且 Scripting 本机反射或外部回环隧道处于开启状态。`,
    );
  }

  storageRemove(PORT_CACHE_KEY);
  log("正在扫描动态配对端口…");
  const skip = candidates.filter((c) => c.host === host).map((c) => c.port);
  const openPorts = await scanPorts(host, skip);
  if (openPorts.length > 0) {
    const second = await tryPairingTargets(
      openPorts.map((port) => ({ host, port })),
      log,
    );
    if (second.session) return second.session;
  }

  throw new Error(
    `未找到 RemotePairing 服务。请确认：\n1. 已开启「设置 → 隐私与安全性 → 开发者模式」\n2. Wi‑Fi 与回环反射隧道已连接\n3. 系统升级后需重新配对`,
  );
}

/** 验证一份配对记录是否被当前设备接受。 */
export async function verifyDevicePairing(
  record: PairingRecord,
  endpoint: TunnelEndpoint,
  log: StatusReporter = () => {},
): Promise<void> {
  await ensureReflectionReady(endpoint, log);
  const host = validateReflectHost(endpoint.host);
  const control = await openPairingControl(host, record, log);
  try {
    await withTimeout(control.client.validatePairing(record), 20_000, "pair-verify 超时");
  } finally {
    await control.client.close().catch(() => undefined);
  }
}

/**
 * 封装带连接配额保护的 RSD 隧道会话：
 * - 单条原生隧道最多 4 条并发 TCP 连接，这里用信号量限制并发业务流 <= 2（预留 2 个名额给 listServices 与关闭回收）
 * - 单次读写强制 <= 16384 字节，且单条连接上串行化 read / write
 */
export class ManagedDeviceTunnel implements DeviceTunnel {
  private closed = false;
  private activeSlots = 0;
  private readonly maxSlots = 2;
  private readonly waiters: Array<() => void> = [];
  private serviceCache: Map<string, TunnelService> | null = null;

  readonly source = "native";

  constructor(
    readonly tunnel: VPNRSDTunnel,
    private readonly controlClient: RemotePairingClient | null,
    readonly effectiveSource: "builtIn" | "proxyApp" | "attached",
    readonly peerHost: string,
  ) {}

  private async acquireSlot(): Promise<() => void> {
    if (this.closed) throw new Error("RSD 隧道已关闭");
    if (this.activeSlots >= this.maxSlots) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (this.closed) throw new Error("RSD 隧道已关闭");
    this.activeSlots += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeSlots -= 1;
      const next = this.waiters.shift();
      next?.();
    };
  }

  /** 查询并缓存精确的服务目录。 */
  async listServices(refresh = false): Promise<Map<string, TunnelService>> {
    if (this.serviceCache && !refresh) return this.serviceCache;
    const release = await this.acquireSlot();
    try {
      const list = await this.tunnel.listServices(refresh ? { refresh: true } : undefined);
      const map = new Map<string, TunnelService>();
      for (const item of list) {
        map.set(item.name, { name: item.name, port: (item as { port?: number }).port });
      }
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
      const err = new Error(`设备未提供服务 ${serviceName}（RSD_SERVICE_NOT_FOUND，请确认已开启开发者模式或挂载开发者镜像）`);
      (err as any).code = "RSD_SERVICE_NOT_FOUND";
      throw err;
    }
    return found;
  }

  /** 在连接配额保护下使用 DeviceServices RSDSession 执行单次 plist / AFC 业务。 */
  async withPlistService<T>(
    serviceName: string,
    work: (service: PlistServiceLike) => Promise<T>,
    timeoutMs = 30_000,
  ): Promise<T> {
    await this.requireService(serviceName);
    const release = await this.acquireSlot();
    let rsdSession: any = null;
    try {
      rsdSession = await DeviceServices.openRSDSession(this.tunnel);
      const svc = await rsdSession.openService({
        serviceName,
        timeout: timeoutMs,
        maximumFrameBytes: 8_388_608,
      });
      try {
        return await work(svc as PlistServiceLike);
      } finally {
        await svc.close().catch(() => undefined);
      }
    } finally {
      await rsdSession?.close().catch(() => undefined);
      release();
    }
  }

  /** 在连接配额保护下打开原始字节流服务（如 cryptexd / coredevice.appservice / debugproxy），严格分片 <= 16384B 并串行化单连接读写。 */
  async withRawService<T>(
    serviceName: string,
    work: (stream: ByteStream) => Promise<T>,
    options?: { refreshServices?: boolean; timeoutMs?: number },
  ): Promise<T> {
    await this.requireService(serviceName, options?.refreshServices === true);
    const release = await this.acquireSlot();
    let conn: VPNRSDConnection | null = null;
    try {
      conn = await this.tunnel.connect({ serviceName, timeout: options?.timeoutMs ?? 30_000 });
      let readLock: Promise<unknown> = Promise.resolve();
      let writeLock: Promise<unknown> = Promise.resolve();
      const rawConn = conn;
      const stream: ByteStream = {
        read(max: number): Promise<Uint8Array | null> {
          const clamped = Math.max(1, Math.min(MAX_CHUNK, Math.trunc(max)));
          const next = readLock.then(() => rawConn.read(clamped));
          readLock = next.catch(() => undefined);
          return next;
        },
        write(data: Uint8Array): Promise<void> {
          const next = writeLock.then(async () => {
            for (let offset = 0; offset < data.length; offset += MAX_CHUNK) {
              const slice = data.subarray(offset, Math.min(offset + MAX_CHUNK, data.length));
              await rawConn.write(slice);
            }
          });
          writeLock = next.catch(() => undefined);
          return next;
        },
        close(): Promise<void> {
          return rawConn.close();
        },
      };
      return await work(stream);
    } finally {
      await conn?.close().catch(() => undefined);
      release();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.tunnel.close().catch(() => undefined);
    await this.controlClient?.close().catch(() => undefined);
  }
}

/**
 * 打开本机 RSD 隧道会话：
 * 1. 若同进程已有就绪隧道且允许复用，优先尝试 attachRSDTunnel()
 * 2. 否则通过已保存配对记录执行 pair-verify -> createTcpListener -> openRSDTunnel({ host, port, preSharedKey })
 */
export async function openManagedTunnel(options: {
  record?: PairingRecord | null;
  endpoint: TunnelEndpoint;
  onStatus?: StatusReporter;
  allowAttach?: boolean;
}): Promise<ManagedDeviceTunnel> {
  const log = options.onStatus ?? (() => {});
  const vpn = requireVpnGlobal();

  if (options.allowAttach !== false && typeof vpn.localDevVPN.attachRSDTunnel === "function") {
    try {
      const attached = await vpn.localDevVPN.attachRSDTunnel();
      if (attached) {
        debugLog("tunnel", "成功附着同进程已有 RSD 隧道");
        return new ManagedDeviceTunnel(attached, null, "attached", options.endpoint.host);
      }
    } catch (error) {
      debugLog("tunnel", "attachRSDTunnel 不可用，继续新建隧道", describeError(error));
    }
  }

  const record = options.record ?? loadPairing();
  if (!record) {
    throw new Error("尚未配置本机配对记录，请先在「本机配对管理」完成配对或复用已配对记录。");
  }

  const effectiveSource = await ensureReflectionReady(options.endpoint, log);
  const host = validateReflectHost(options.endpoint.host);
  const control = await openPairingControl(host, record, log);

  let tunnelPort: number;
  let preSharedKey: Uint8Array;
  try {
    log("正在校验本机配对…");
    await withTimeout(control.client.validatePairing(record), 20_000, "pair-verify 超时");
    log("正在申请加密隧道端口…");
    tunnelPort = await withTimeout(
      control.client.createTcpListener({ peerConnectionsInfo: false }),
      15_000,
      "申请隧道端口超时",
    );
    preSharedKey = control.client.preSharedKey.slice();
    if (preSharedKey.length !== 32) {
      throw new Error(`协商得到的 PSK 长度异常（${preSharedKey.length} 字节，预期 32 字节）`);
    }
  } catch (error) {
    await control.client.close().catch(() => undefined);
    throw error;
  }

  const tunnelHost = validateReflectHost(control.host);
  log(`正在打开 RSD 隧道 (${tunnelHost}:${tunnelPort})…`);
  try {
    const tunnel = await vpn.localDevVPN.openRSDTunnel({
      host: tunnelHost,
      port: tunnelPort,
      preSharedKey,
      timeout: TUNNEL_OPEN_TIMEOUT_MS,
    });
    return new ManagedDeviceTunnel(tunnel, control.client, effectiveSource, tunnelHost);
  } catch (error) {
    if (typeof vpn.localDevVPN.cancelRSDTunnelOpening === "function") {
      await vpn.localDevVPN.cancelRSDTunnelOpening().catch(() => undefined);
    }
    await control.client.close().catch(() => undefined);
    throw error;
  }
}

/** 固定每安装一份持久化的 Host UUID（iOS 27.2+ 要求同一隧道上所有 RemoteXPC 握手呈现一致 UUID）。 */
const HOST_UUID_KEY = "localstore_host_uuid_v1";

export function getPersistentHostUuidBytes(): Uint8Array {
  let saved = storageGet<string>(HOST_UUID_KEY);
  if (!saved || !/^[0-9a-fA-F-]{36}$/.test(saved)) {
    saved = crypto.randomUUID().toUpperCase();
    storageSet(HOST_UUID_KEY, saved);
  }
  const hex = saved.replace(/-/g, "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
