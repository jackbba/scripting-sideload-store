// 本机即时编译 (JIT) 开启与开发者磁盘镜像 (Developer Disk Image Cryptex) 自动个性化挂载：
// 1. 通过 `com.apple.security.cryptexd.remote` 检查是否已挂载 `com.apple.MobileAsset.DDI`；
//    未挂载时自动拉取 BuildManifest 与四项 Cryptex 负载（缓存在本地 `ddi/`），向 Apple TSS (`gs.apple.com`)
//    请求针对本机芯片 ECID + Nonce 的 `Cryptex1,Ticket` 签名票据，并通过 RemoteXPC 多路文件流挂载。
// 2. 通过 `com.apple.coredevice.appservice` 启动目标应用并取得 PID。
// 3. 通过 `com.apple.internal.dt.remote.debugproxy` 发送 GDB 远程串行协议 (RSP)：
//    - 常规应用：Attach 后立即 Detach 解锁进程 `CS_DEBUGGED` JIT 标记
//    - Legacy 模拟器（UTM / DolphiniOS / Flycast 等）：响应一次 `brk #0x69` 预热 16 KiB 内存页后脱离
//    - Universal iOS 26+ 应用（MeloNX / Manic EMU / Amethyst 等）：响应 `brk #0xf00d` 分配与预热内存页（包裹保活守护）

import * as fs from "node:fs";
import * as path from "node:path";
import { appleHttpRequest } from "../apple/http_apple";
import { concat, fromHex, fromUtf8, readU32LE, toHex, toNodeBuffer, utf8 } from "../core/bytes";
import { debugLog } from "../core/debug";
import {
  asNumber,
  decodePlist,
  encodeXmlPlist,
  encodeXmlPlistBytes,
  isPlistDict,
  type PlistDict,
  type PlistNode,
} from "../core/plist";
import { BufferedReader, withTimeout, type ByteStream } from "../core/stream";
import type { DeviceTunnel } from "../core/device_tunnel";
import { uuidV4 } from "../sign/crypto_pure";
import { dataDir, replaceFileSync } from "../store/paths";
import { withKeepAlive } from "../utils/keepalive";
import { plistNodeToXpc, RemoteXpcClient, xpc, xpcToPlistNode, type XpcValue } from "./remotexpc";

const DDI_BASE_URL =
  "https://raw.githubusercontent.com/doronz88/DeveloperDiskImage/main/PersonalizedImages/Xcode_iOS_DDI_Cryptex";
const TSS_URL = "http://gs.apple.com/TSS/controller?action=2";

export const CRYPTEXD_SERVICE = "com.apple.security.cryptexd.remote";
export const COREDEVICE_APP_SERVICE = "com.apple.coredevice.appservice";
export const DEBUG_PROXY_SERVICE = "com.apple.internal.dt.remote.debugproxy";
const DDI_IDENTIFIER = "com.apple.MobileAsset.DDI";

const DDI_PAYLOAD_KEYS = [
  "Cryptex1,GenericDmg",
  "Cryptex1,GenericTrustCache",
  "Cryptex1,CryptexInfoPlist",
  "Cryptex1,GenericVolume",
] as const;

const UNIVERSAL_BRK_APPS = new Set([
  "Amethyst",
  "Andarium",
  "MeloNX",
  "XeniOS",
  "MeloCafe",
  "Manic EMU",
  "DukeX",
  "TachyonU",
  "touchHLE",
  "HyperHLE",
  "Applesauce",
  "RPCS3",
  "AetherPS4",
  "Husk",
  "Utsuro",
  "Henge",
]);

const LEGACY_BRK_APPS = new Set(["UTM", "DolphiniOS", "Flycast", "ARMSX2 iOS"]);

export type JitScriptMode = "detach" | "legacy" | "universal";

export function selectJitModeForApp(appName: string): JitScriptMode {
  if (UNIVERSAL_BRK_APPS.has(appName)) return "universal";
  if (LEGACY_BRK_APPS.has(appName)) return "legacy";
  return "detach";
}

// ── Cryptexd & Apple TSS ────────────────────────────────────────────────────

async function callCryptexdRoutine(
  tunnel: DeviceTunnel,
  routine: string,
  argv: XpcValue,
  files: ReadonlyArray<[number, Uint8Array]> = [],
  onTransferProgress?: (fileIndex: number, sent: number, total: number) => void
): Promise<PlistDict | null> {
  return await tunnel.withRawService(
    CRYPTEXD_SERVICE,
    async (stream) => {
      const client = await RemoteXpcClient.connect(stream);
      await client.sendMessage(
        xpc.dict([
          ["routine", xpc.str(routine)],
          ["argv", argv],
        ]),
        true
      );
      for (let i = 0; i < files.length; i++) {
        const [id, bytes] = files[i];
        await client.sendFileTransfer(id, bytes, (sent, total) =>
          onTransferProgress?.(i, sent, total)
        );
      }
      const rawReply = await withTimeout(
        client.receiveMessage(),
        300_000,
        `cryptexd ${routine} 响应超时`
      );
      const replyNode = xpcToPlistNode(rawReply);
      if (!isPlistDict(replyNode)) {
        throw new Error(`cryptexd ${routine} 返回非字典格式`);
      }
      if (isPlistDict(replyNode.cferr)) {
        const ui = isPlistDict(replyNode.cferr.cferr_userinfo)
          ? replyNode.cferr.cferr_userinfo
          : null;
        const desc =
          ui && typeof ui.NSLocalizedDescription === "string"
            ? ui.NSLocalizedDescription
            : "未知错误";
        throw new Error(`cryptexd (${routine}): ${desc}`);
      }
      const errCode = asNumber(replyNode.error);
      if (errCode !== undefined && errCode !== 0) {
        throw new Error(`cryptexd (${routine}) 失败 (errno ${errCode})`);
      }
      return isPlistDict(replyNode.argv) ? replyNode.argv : null;
    },
    { timeoutMs: 60_000 }
  );
}

/** 检查当前设备是否已经挂载了开发者磁盘镜像 (DDI)。 */
export async function isDdiMounted(tunnel: DeviceTunnel): Promise<boolean> {
  // 若 debugproxy 服务已经出现在服务目录，也代表开发者镜像已就绪
  const services = await tunnel.listServices(false);
  if (services.has(DEBUG_PROXY_SERVICE)) return true;

  if (!services.has(CRYPTEXD_SERVICE)) return false;
  const argv = await callCryptexdRoutine(tunnel, "copy-installed", xpc.dict([]));
  const arr = argv && Array.isArray(argv["remote-cryptex-array"]) ? argv["remote-cryptex-array"] : [];
  return arr.some(
    (item) => isPlistDict(item) && item["remote-cryptex-identifier"] === DDI_IDENTIFIER
  );
}

function findCryptexIdentity(manifest: PlistDict): PlistDict {
  const list = Array.isArray(manifest.BuildIdentities) ? manifest.BuildIdentities : [];
  for (const item of list) {
    if (!isPlistDict(item)) continue;
    const info = isPlistDict(item.Info) ? item.Info : null;
    if (
      info &&
      typeof info.Variant === "string" &&
      info.Variant.endsWith("Developer Disk Image Cryptex")
    ) {
      return item;
    }
  }
  throw new Error("BuildManifest.plist 中未找到 Developer Disk Image Cryptex 条目");
}

function getManifestPayloadPath(identity: PlistDict, key: string): string {
  const m = isPlistDict(identity.Manifest) ? identity.Manifest : null;
  const entry = m && isPlistDict(m[key]) ? (m[key] as PlistDict) : null;
  const info = entry && isPlistDict(entry.Info) ? entry.Info : null;
  if (!info || typeof info.Path !== "string" || !info.Path) {
    throw new Error(`DDI 清单缺少 ${key} 文件路径`);
  }
  return info.Path;
}

function parseUnsignedBigInt(v: PlistNode | undefined, fieldName: string): bigint {
  if (typeof v === "bigint" && v >= 0n) return v;
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string") {
    const s = v.trim();
    return s.startsWith("0x") || s.startsWith("0X") ? BigInt(s) : BigInt(parseInt(s, 10));
  }
  throw new Error(`DDI 字段 ${fieldName} 无效`);
}

function u64beFromBigInt(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, v, false);
  return out;
}

async function fetchOrReadDdiFile(relPath: string): Promise<Uint8Array> {
  const localPath = path.join(dataDir("ddi"), relPath);
  if (fs.existsSync(localPath)) {
    const existing = fs.readFileSync(localPath);
    if (existing.length > 0) {
      return new Uint8Array(existing.buffer, existing.byteOffset, existing.byteLength);
    }
  }
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  const resp = await appleHttpRequest(`${DDI_BASE_URL}/${relPath}`, {
    method: "GET",
    timeoutMs: 15 * 60 * 1000,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`下载开发者磁盘镜像失败 (${relPath}: HTTP ${resp.status})`);
  }
  const tmp = `${localPath}.part`;
  fs.writeFileSync(tmp, toNodeBuffer(resp.body));
  replaceFileSync(tmp, localPath);
  return resp.body;
}

async function requestAppleTssCryptexTicket(
  identity: PlistDict,
  chip: PlistDict,
  nonce: Uint8Array
): Promise<Uint8Array> {
  const req: PlistDict = {
    "@HostPlatformInfo": "mac",
    "@VersionInfo": "libauthinstall-1033.0.2",
    "@UUID": uuidV4().toUpperCase(),
    "@Cryptex1,Ticket": true,
    "Cryptex1,ChipID": parseUnsignedBigInt(identity["Cryptex1,ChipID"], "Cryptex1,ChipID"),
    "Cryptex1,ProductClass": parseUnsignedBigInt(
      identity["Cryptex1,ProductClass"],
      "Cryptex1,ProductClass"
    ),
    "Cryptex1,Nonce": nonce,
  };

  for (const key of [
    "Cryptex1,Type",
    "Cryptex1,SubType",
    "Cryptex1,UseProductClass",
    "Cryptex1,NonceDomain",
    "Cryptex1,Version",
    "Cryptex1,PreauthorizationVersion",
  ]) {
    if (identity[key] === undefined) {
      throw new Error(`DDI 清单缺少 ${key}`);
    }
    req[key] = identity[key];
  }

  const cpro = chip["img4_chip_cpro"];
  const production =
    typeof cpro === "boolean" ? cpro : (asNumber(cpro) ?? 1) !== 0;
  req["Cryptex1,ProductionMode"] = production;

  const chipId = parseUnsignedBigInt(chip["img4_chip_chip"], "img4_chip_chip");
  const ecid = parseUnsignedBigInt(chip["img4_chip_ecid"], "img4_chip_ecid");
  req["Cryptex1,UDID"] = concat(u64beFromBigInt(chipId), u64beFromBigInt(ecid));
  req["Cryptex1,UniqueTagList"] = new Uint8Array(0);

  if (isPlistDict(identity.Manifest)) {
    for (const [k, entry] of Object.entries(identity.Manifest)) {
      if (!k.startsWith("Cryptex1,") || !isPlistDict(entry)) continue;
      const info = isPlistDict(entry.Info) ? entry.Info : null;
      if (info?.Personalize === true && entry.Digest instanceof Uint8Array) {
        req[k] = { Digest: entry.Digest };
      }
    }
  }

  const resp = await appleHttpRequest(TSS_URL, {
    method: "POST",
    headers: [
      ["Cache-Control", "no-cache"],
      ["Content-type", 'text/xml; charset="utf-8"'],
      ["User-Agent", "InetURL/1.0"],
    ],
    body: encodeXmlPlist(req),
    timeoutMs: 60_000,
  });

  const text = resp.text();
  const marker = "REQUEST_STRING=";
  const idx = text.indexOf(marker);
  if (idx < 0) {
    throw new Error(`Apple TSS 签名服务器拒绝了开发者镜像请求: ${text.slice(0, 180)}`);
  }
  const plistText = text.slice(idx + marker.length);
  const reply = decodePlist(plistText);
  if (!isPlistDict(reply)) {
    throw new Error("Apple TSS 响应格式无效");
  }
  const ticket = reply["Cryptex1,Ticket"] ?? reply["ApImg4Ticket"];
  if (!(ticket instanceof Uint8Array)) {
    throw new Error("Apple TSS 响应中未包含 Cryptex1,Ticket");
  }
  return ticket;
}

/** 确保本机已挂载开发者磁盘镜像；若新执行了挂载，自动刷新隧道服务列表。 */
export async function ensureDeveloperDiskImage(
  tunnel: DeviceTunnel,
  onStatus?: (msg: string) => void
): Promise<boolean> {
  if (await isDdiMounted(tunnel)) {
    return false;
  }

  onStatus?.("正在下载开发者磁盘镜像清单 (DDI)…");
  const manifestBytes = await fetchOrReadDdiFile("BuildManifest.plist");
  const manifestNode = decodePlist(manifestBytes);
  if (!isPlistDict(manifestNode)) {
    throw new Error("DDI BuildManifest.plist 解析失败");
  }
  const identity = findCryptexIdentity(manifestNode);

  const payloads: Uint8Array[] = [];
  for (let i = 0; i < DDI_PAYLOAD_KEYS.length; i++) {
    const key = DDI_PAYLOAD_KEYS[i];
    const rel = getManifestPayloadPath(identity, key);
    onStatus?.(`正在下载开发者磁盘镜像组件 (${i + 1}/${DDI_PAYLOAD_KEYS.length})…`);
    payloads.push(await fetchOrReadDdiFile(rel));
  }

  onStatus?.("正在读取本机芯片标识并向 Apple 请求个性化票据…");
  const chip = await callCryptexdRoutine(tunnel, "read-personalization-id", xpc.dict([]));
  if (!chip) throw new Error("cryptexd 未返回芯片个性化标识");

  const domain = parseUnsignedBigInt(identity["Cryptex1,NonceDomain"], "Cryptex1,NonceDomain");
  const nonceReply = await callCryptexdRoutine(
    tunnel,
    "get-nonce",
    xpc.dict([["nonce-domain-handle", xpc.uint(domain)]])
  );
  const nonceBlob = nonceReply?.nonce instanceof Uint8Array ? nonceReply.nonce : null;
  if (!nonceBlob || nonceBlob.length < 6) {
    throw new Error("cryptexd 未返回有效的 Nonce");
  }
  const nonceLen = readU32LE(nonceBlob, nonceBlob.length - 4);
  if (2 + nonceLen > nonceBlob.length) {
    throw new Error("cryptexd Nonce 结构长度异常");
  }
  const nonce = nonceBlob.subarray(2, 2 + nonceLen);
  const ticket = await requestAppleTssCryptexTicket(identity, chip, nonce);

  onStatus?.("正在向本机挂载开发者磁盘镜像…");
  const properties = xpc.dict([
    ["Cryptex1,UseProductClass", plistNodeToXpc(identity["Cryptex1,UseProductClass"])],
    ["MountedCryptex", xpc.bool(false)],
    ["Cryptex1,SubType", xpc.uint(parseUnsignedBigInt(identity["Cryptex1,SubType"], "SubType"))],
    ["Cryptex1,NonceDomain", xpc.uint(domain)],
    ["Cryptex1,Version", plistNodeToXpc(identity["Cryptex1,Version"])],
    ["Cryptex1,PreauthVersion", plistNodeToXpc(identity["Cryptex1,PreauthorizationVersion"])],
  ]);

  const filesOrder: Uint8Array[] = [payloads[0], payloads[1], ticket, payloads[2], payloads[3]];
  const fileKeys = ["image", "trustcache", "im4m", "info", "volumehash"] as const;
  const argvEntries: Array<[string, XpcValue]> = [
    ["auth", xpc.uint(0)],
    ["client-version", xpc.uint(3)],
    ["cryptex1-properties", properties],
    ["image-type-index", xpc.int(10)],
    ["nonce-persistence", xpc.uint(1)],
    ["persistence", xpc.uint(2)],
  ];
  const transfers: Array<[number, Uint8Array]> = [];
  for (let i = 0; i < fileKeys.length; i++) {
    argvEntries.push([fileKeys[i], xpc.fileTransfer(i + 1, filesOrder[i].length)]);
    transfers.push([i + 1, filesOrder[i]]);
  }

  await callCryptexdRoutine(
    tunnel,
    "install",
    xpc.dict(argvEntries),
    transfers,
    (idx, sent, total) => {
      if (idx === 0 && total > 0) {
        onStatus?.(`正在推送开发者镜像 (${Math.round((sent * 100) / total)}%)…`);
      }
    }
  );

  // 刷新隧道服务表，使刚挂载出来的 debugproxy 与 appservice 可见
  await tunnel.listServices(true);
  debugLog("jit", "Developer Disk Image Cryptex mounted");
  return true;
}

// ── CoreDevice App Launch ───────────────────────────────────────────────────

export async function launchAppViaCoreDevice(
  tunnel: DeviceTunnel,
  bundleId: string,
  startStopped = false
): Promise<number> {
  return await tunnel.withRawService(
    COREDEVICE_APP_SERVICE,
    async (stream) => {
      const client = await RemoteXpcClient.connect(stream);
      const version = xpc.dict([
        ["originalComponentsCount", xpc.int(2)],
        ["components", xpc.arr([xpc.uint(629), xpc.uint(3)])],
        ["stringValue", xpc.str("629.3")],
      ]);
      const emptyPlistBytes = encodeXmlPlistBytes({}, false);
      const input = xpc.dict([
        [
          "applicationSpecifier",
          xpc.dict([["bundleIdentifier", xpc.dict([["_0", xpc.str(bundleId)]])]]),
        ],
        [
          "options",
          xpc.dict([
            ["arguments", xpc.arr([])],
            ["environmentVariables", xpc.dict([])],
            ["standardIOUsesPseudoterminals", xpc.bool(true)],
            ["startStopped", xpc.bool(startStopped)],
            ["terminateExisting", xpc.bool(true)],
            ["user", xpc.dict([["active", xpc.bool(true)]])],
            ["platformSpecificOptions", xpc.data(emptyPlistBytes)],
          ]),
        ],
        ["standardIOIdentifiers", xpc.dict([])],
      ]);
      const request = xpc.dict([
        ["CoreDevice.CoreDeviceDDIProtocolVersion", xpc.int(0)],
        ["CoreDevice.action", xpc.dict([])],
        ["CoreDevice.coreDeviceVersion", version],
        ["CoreDevice.deviceIdentifier", xpc.str(uuidV4())],
        [
          "CoreDevice.featureIdentifier",
          xpc.str("com.apple.coredevice.feature.launchapplication"),
        ],
        ["CoreDevice.input", input],
        ["CoreDevice.invocationIdentifier", xpc.str(uuidV4())],
      ]);

      await client.sendMessage(request, true);
      const rawReply = await withTimeout(client.receiveMessage(), 60_000, "CoreDevice 启动应用超时");
      const reply = xpcToPlistNode(rawReply);
      if (!isPlistDict(reply) || !isPlistDict(reply["CoreDevice.output"])) {
        throw new Error(
          `设备未能启动应用 (${bundleId}): ${JSON.stringify(
            isPlistDict(reply) ? reply["CoreDevice.error"] : reply
          )}`
        );
      }
      const token = isPlistDict(reply["CoreDevice.output"].processToken)
        ? reply["CoreDevice.output"].processToken
        : null;
      const pid = token ? asNumber(token.processIdentifier) : undefined;
      if (!pid || pid <= 0) {
        throw new Error("CoreDevice 启动成功但未返回进程 PID");
      }
      return pid;
    },
    { refreshServices: true, timeoutMs: 30_000 }
  );
}

// ── GDB Remote Serial Protocol (debugproxy) ─────────────────────────────────

export function formatGdbPacket(body: string): Uint8Array {
  const bytes = utf8(body);
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i]) & 0xff;
  return utf8(`$${body}#${sum.toString(16).padStart(2, "0")}`);
}

export function parseStopRegisterLE64(stopPacket: string, regHexNum: string): bigint | null {
  let idx = stopPacket.indexOf(`;${regHexNum}:`);
  let start = idx >= 0 ? idx + regHexNum.length + 2 : -1;
  if (start < 0 && stopPacket.startsWith(`${regHexNum}:`)) {
    start = regHexNum.length + 1;
  }
  if (start < 0 || start + 16 > stopPacket.length) return null;
  const hex16 = stopPacket.slice(start, start + 16);
  if (!/^[0-9a-fA-F]{16}$/.test(hex16)) return null;
  const bytes = fromHex(hex16);
  return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true);
}

export function parseStopThreadId(stopPacket: string): string | null {
  const idx = stopPacket.indexOf("thread:");
  if (idx < 0) return null;
  return stopPacket.slice(idx + 7).split(";")[0] ?? null;
}

export function u64ToLeHex(v: bigint): string {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return toHex(b);
}

class GdbSession {
  private readonly stream: ByteStream;
  private readonly reader: BufferedReader;
  ackMode = true;

  constructor(stream: ByteStream) {
    this.stream = stream;
    this.reader = new BufferedReader(stream);
  }

  private async readByte(): Promise<number> {
    return (await this.reader.readExact(1))[0];
  }

  async sendRaw(bytes: Uint8Array): Promise<void> {
    await this.stream.write(bytes);
  }

  async command(body: string): Promise<string> {
    await this.sendRaw(formatGdbPacket(body));
    return await this.readResponse();
  }

  async readResponse(): Promise<string> {
    let c = await this.readByte();
    while (c !== 0x24) {
      // '$'
      c = await this.readByte();
    }
    const out: number[] = [];
    while (true) {
      const b = await this.readByte();
      if (b === 0x23) break; // '#'
      if (b === 0x7d) {
        // '}' escape
        const escaped = await this.readByte();
        out.push(escaped ^ 0x20);
      } else if (b === 0x2a) {
        // '*' RLE
        const countByte = await this.readByte();
        const repeat = Math.max(0, countByte - 29);
        const last = out.length > 0 ? out[out.length - 1] : 0;
        for (let i = 0; i < repeat; i++) out.push(last);
      } else {
        out.push(b);
      }
    }
    await this.reader.readExact(2); // 2-char checksum
    if (this.ackMode) {
      await this.sendRaw(utf8("+"));
    }
    return fromUtf8(new Uint8Array(out));
  }
}

async function prepareJitMemoryRegion(gdb: GdbSession, start: bigint, size: bigint): Promise<void> {
  const PAGE = 16_384n;
  const pages = Number((size + PAGE - 1n) / PAGE);
  for (let base = 0; base < pages; base += 128) {
    const end = Math.min(pages, base + 128);
    const packets: Uint8Array[] = [];
    for (let p = base; p < end; p++) {
      const addrHex = (start + BigInt(p) * PAGE).toString(16);
      packets.push(formatGdbPacket(`M${addrHex},1:69`));
    }
    await gdb.sendRaw(concat(...packets));
    for (let p = base; p < end; p++) {
      await gdb.readResponse();
    }
  }
}

async function serveBrkRequests(gdb: GdbSession, mode: "legacy" | "universal"): Promise<void> {
  while (true) {
    const stop = await gdb.command("c");
    const tid = parseStopThreadId(stop);
    const pc = parseStopRegisterLE64(stop, "20");
    if (!tid || pc === null) {
      if (stop.startsWith("W") || stop.startsWith("X")) {
        throw new Error("目标应用在 JIT 握手期间已退出");
      }
      continue;
    }

    const wordHex = await gdb.command(`m${pc.toString(16)},4`);
    let insn = 0;
    if (wordHex.length >= 8 && /^[0-9a-fA-F]{8}/.test(wordHex)) {
      insn = readU32LE(fromHex(wordHex.slice(0, 8)), 0);
    }
    if (((insn & 0xffe0001f) >>> 0) !== 0xd4200000) {
      const sig = stop.slice(1, 3);
      if (/^[0-9a-fA-F]{2}$/.test(sig)) {
        await gdb.command(`vCont;S${sig}:${tid}`).catch(() => undefined);
      }
      continue;
    }

    const immediate = (insn >>> 5) & 0xffff;
    const x0 = parseStopRegisterLE64(stop, "00") ?? 0n;
    const x1 = parseStopRegisterLE64(stop, "01") ?? 0n;
    const x16 = parseStopRegisterLE64(stop, "10") ?? 0n;
    const skipCmd = `P20=${u64ToLeHex(pc + 4n)};thread:${tid};`;

    if (mode === "legacy" && immediate === 0x69) {
      await prepareJitMemoryRegion(gdb, x0, x1);
      await gdb.command(skipCmd);
      return;
    }

    if (mode === "universal" && immediate === 0xf00d) {
      await gdb.command(skipCmd);
      if (x16 === 0n) {
        return;
      }
      if (x16 === 1n && (x0 !== 0n || x1 !== 0n)) {
        let page = x0;
        if (page === 0n) {
          const allocReply = await gdb.command(`_M${x1.toString(16)},rx`);
          const parsed = BigInt("0x" + allocReply.trim());
          page = parsed;
        }
        await prepareJitMemoryRegion(gdb, page, x1);
        await gdb.command(`P0=${u64ToLeHex(page)};thread:${tid};`);
      }
    } else if (mode === "universal" && immediate === 0x69) {
      await gdb.command(skipCmd);
      await gdb.command(`P0=${u64ToLeHex(0xe0000069n)};thread:${tid};`);
    }
  }
}

/**
 * 为已安装应用开启 JIT（自动按需挂载 DDI -> CoreDevice 启动应用 -> debugproxy 附加激活）。
 */
export async function enableAppJit(
  tunnel: DeviceTunnel,
  bundleId: string,
  appName: string,
  onStatus?: (msg: string) => void
): Promise<string> {
  return await withKeepAlive("jit", async () => {
    await ensureDeveloperDiskImage(tunnel, onStatus);
    const mode = selectJitModeForApp(appName);

    onStatus?.(`正在启动 ${appName}…`);
    const pid = await launchAppViaCoreDevice(tunnel, bundleId, mode !== "detach");
    debugLog("jit", `Launched ${bundleId} as PID ${pid} (mode=${mode})`);

    onStatus?.("正在附加调试器激活 JIT…");
    await tunnel.withRawService(
      DEBUG_PROXY_SERVICE,
      async (stream) => {
        const gdb = new GdbSession(stream);
        const attachReply = await withTimeout(
          (async () => {
            await gdb.sendRaw(utf8("++"));
            if ((await gdb.command("QStartNoAckMode")) === "OK") {
              gdb.ackMode = false;
            }
            return await gdb.command(`vAttach;${pid.toString(16)}`);
          })(),
          20_000,
          "debugserver 附加超时"
        );

        if (attachReply.startsWith("E")) {
          throw new Error(`debugserver 无法附加到进程 (${attachReply})。请确认应用由本工具带 get-task-allow 签名安装。`);
        }

        if (mode !== "detach") {
          onStatus?.(`正在响应 ${appName} 的 JIT 内存页请求…`);
          await serveBrkRequests(gdb, mode);
        }

        await withTimeout(gdb.command("D"), 10_000, "脱离超时").catch(() => undefined);
      },
      { refreshServices: true, timeoutMs: 30_000 }
    );

    if (mode === "detach") {
      return `已为「${appName}」开启 JIT 并启动（若设备为带 TXM 的 iOS 26+ 新机型且应用持续请求动态页，建议配合 StikDebug 常驻后台使用）。`;
    }
    return `已完成「${appName}」的 JIT 内存页预热并脱离调试器。`;
  });
}
