// 应用安装、秒级免重签刷新 (misagent)、更新检查、LiveContainer 协同与中断断点恢复编排：
// - 严格遵守红线：
//   1) 付费开发者团队 (`!team.free`) 绝不套用免费账号的 3 应用 / 7 天过期 / 10 App ID 限制
//   2) 开发证书满额 (`CERTS_FULL === 7460`) 时必须通过弹窗询问用户，绝不自动吊销任何已有证书
// - 支持断点状态机 (`task-checkpoint.json`)：若上传或安装途中因 iOS 挂起中断，回到前台自动对账已装列表；
//   若未装完则保留本地 `signed.ipa`，用户一键即可继续上传安装，无需重下或重签！

import * as fs from "node:fs";
import * as path from "node:path";
import { Widget } from "scripting";
import { toBase64, toHex, toNodeBuffer } from "../core/bytes";
import { debugLog } from "../core/debug";
import { loadPairing } from "../core/pairing";
import { isPlistDict, type PlistDict } from "../core/plist";
import {
  ApiUnsupportedError,
  checkRuntimeApiSupport,
  openManagedTunnel,
  type TunnelMode,
} from "../core/tunnel_session";
import type { DeviceTunnel } from "../core/device_tunnel";
import { openLoopbackTunnel } from "../device/loopback/tunnel";
import { loadAppleAccount, resumeAppleSession, type AppleAccount, type GrandSlamClient } from "../apple/gsa";
import {
  CERTS_FULL,
  DeveloperPortal,
  FREE_APP_IDS_LIMIT,
  MACHINE_NAME,
  PortalError,
  type CertSummary,
  type DevCert,
  type DeveloperTeam,
  type PortalAppId,
} from "../apple/portal";
import { launchAppViaCoreDevice } from "../device/jit";
import {
  getDeviceBasicInfo,
  installProvisioningProfile,
  installSignedIpaToDevice,
  isSideloadedDeviceApp,
  listInstalledUserApps,
  placePairingFileInAppContainer,
  type DeviceInstalledApp,
  type EcosystemAppKind,
} from "../device/services";
import { resolveCertChain } from "../sign/apple_certs";
import { extractMachOEntitlements } from "../sign/codesign";
import {
  extractProfilePlist,
  IpaArchive,
  type AppBundleInfo,
  type BundleSigningSpec,
  type SigningPlan,
} from "../sign/bundle";
import { randomBytes } from "../sign/crypto_pure";
import * as der from "../sign/der";
import { decodeAnyImageToRgba } from "../sign/icons";
import { buildP12, generateP12Password } from "../sign/p12";
import {
  downloadVersionIpa,
  isCachedIpaValid,
  type StoreApp,
  type StoreVersion,
} from "./catalog";
import { dataDir, dataPath, readJsonFile, sharedDataPath, writeJsonFile } from "./paths";
import { withKeepAlive } from "../utils/keepalive";
import {
  isTaskCancelledError,
  TaskCancelledError,
  type TaskController,
} from "../utils/task_control";

declare const Safari:
  | {
      openURL(url: string): Promise<boolean> | void;
    }
  | undefined;

export interface StoreSettings {
  tunnelMode: TunnelMode;
  reflectHost: string;
  selectedTeamId: string;
  selectedTeamFree?: boolean;
  selectedTeamName?: string;
  selectedTeamMembershipExpires?: number;
  defaultRemoveExtensions: boolean;
  defaultIncreasedMemory: boolean;
  reuseExtensionAppIds: boolean;
  autoRefreshEnabled: boolean;
  autoRefreshThresholdDays: number;
}

const DEFAULT_SETTINGS: StoreSettings = {
  tunnelMode: "auto",
  reflectHost: "10.7.0.1",
  selectedTeamId: "",
  defaultRemoveExtensions: false,
  defaultIncreasedMemory: false,
  reuseExtensionAppIds: false,
  autoRefreshEnabled: true,
  autoRefreshThresholdDays: 3,
};

export function loadStoreSettings(): StoreSettings {
  const saved = readJsonFile<Partial<StoreSettings>>(dataPath("settings.json"), {});
  const rawThreshold =
    typeof saved.autoRefreshThresholdDays === "number" ? saved.autoRefreshThresholdDays : 3;
  const thresholdDays =
    rawThreshold >= 1 && rawThreshold <= 6 ? Math.round(rawThreshold) : DEFAULT_SETTINGS.autoRefreshThresholdDays;
  return {
    tunnelMode:
      saved.tunnelMode === "builtIn" ||
      saved.tunnelMode === "proxyApp" ||
      saved.tunnelMode === "loopback" ||
      saved.tunnelMode === "auto"
        ? saved.tunnelMode
        : DEFAULT_SETTINGS.tunnelMode,
    reflectHost:
      typeof saved.reflectHost === "string" && saved.reflectHost.trim()
        ? saved.reflectHost.trim()
        : DEFAULT_SETTINGS.reflectHost,
    selectedTeamId: typeof saved.selectedTeamId === "string" ? saved.selectedTeamId : "",
    selectedTeamFree:
      typeof saved.selectedTeamFree === "boolean" ? saved.selectedTeamFree : undefined,
    selectedTeamName:
      typeof saved.selectedTeamName === "string" ? saved.selectedTeamName : undefined,
    selectedTeamMembershipExpires:
      typeof saved.selectedTeamMembershipExpires === "number" && saved.selectedTeamMembershipExpires > 0
        ? saved.selectedTeamMembershipExpires
        : undefined,
    defaultRemoveExtensions: Boolean(saved.defaultRemoveExtensions),
    defaultIncreasedMemory: Boolean(saved.defaultIncreasedMemory),
    reuseExtensionAppIds: Boolean(saved.reuseExtensionAppIds),
    autoRefreshEnabled:
      typeof saved.autoRefreshEnabled === "boolean"
        ? saved.autoRefreshEnabled
        : DEFAULT_SETTINGS.autoRefreshEnabled,
    autoRefreshThresholdDays: thresholdDays,
  };
}

export interface AutoRefreshSharedSnapshot {
  enabled: boolean;
  thresholdDays: number;
  managedCount: number;
  earliestExpires: number;
  earliestAppName: string;
  hasSetup: boolean;
  lastAttemptAt: number;
  lastSuccessAt: number;
  lastResultSummary: string;
}

export function loadAutoRefreshSnapshot(): AutoRefreshSharedSnapshot {
  const fallback: AutoRefreshSharedSnapshot = {
    enabled: true,
    thresholdDays: 3,
    managedCount: 0,
    earliestExpires: 0,
    earliestAppName: "",
    hasSetup: false,
    lastAttemptAt: 0,
    lastSuccessAt: 0,
    lastResultSummary: "",
  };
  return {
    ...fallback,
    ...readJsonFile<Partial<AutoRefreshSharedSnapshot>>(
      sharedDataPath("auto-refresh-state.json"),
      fallback
    ),
  };
}

export function syncAutoRefreshSnapshot(
  patch?: Partial<
    Pick<AutoRefreshSharedSnapshot, "lastAttemptAt" | "lastSuccessAt" | "lastResultSummary">
  >
): AutoRefreshSharedSnapshot {
  const prev = loadAutoRefreshSnapshot();
  const settings = loadStoreSettings();
  const records = readJsonFile<InstalledAppRecord[]>(dataPath("installed.json"), []);
  const timed = records.filter((r) => r.expires > 0);
  let earliestExpires = 0;
  let earliestAppName = "";
  for (const r of timed) {
    if (earliestExpires === 0 || r.expires < earliestExpires) {
      earliestExpires = r.expires;
      earliestAppName = r.name;
    }
  }
  // 配对不一定在商店自己手里：走「回环」借道时，配对凭据在回环的 Keychain 里，
  // 商店这边没有本地配对记录也算「已具备续期条件」。
  const apiSupport = checkRuntimeApiSupport();
  const loopbackUsable =
    settings.tunnelMode === "loopback" ||
    (settings.tunnelMode === "auto" && !apiSupport.supported);
  const next: AutoRefreshSharedSnapshot = {
    enabled: settings.autoRefreshEnabled,
    thresholdDays: settings.autoRefreshThresholdDays,
    managedCount: records.length,
    earliestExpires,
    earliestAppName,
    hasSetup: Boolean((loadPairing() || loopbackUsable) && loadAppleAccount()),
    lastAttemptAt: patch?.lastAttemptAt ?? prev.lastAttemptAt,
    lastSuccessAt: patch?.lastSuccessAt ?? prev.lastSuccessAt,
    lastResultSummary: patch?.lastResultSummary ?? prev.lastResultSummary,
  };
  writeJsonFile(sharedDataPath("auto-refresh-state.json"), next);
  return next;
}

export function saveStoreSettings(patch: Partial<StoreSettings>): StoreSettings {
  const next = { ...loadStoreSettings(), ...patch };
  writeJsonFile(dataPath("settings.json"), next);
  try {
    syncAutoRefreshSnapshot();
  } catch {
    // ignore in non-app environments
  }
  return next;
}

export interface SigningUserOptions {
  removeExtensions: boolean;
  increasedMemory: boolean;
  /** `app-icons/` 下的文件名，空串代表保留原图标。 */
  customIconFile: string;
  /** 指定复用的主应用 App ID（空串代表新建/沿用自身 App ID）。 */
  reuseMainAppId?: string;
}

export type ExpiryLimitSource = "profile" | "cert" | "membership";

export interface InstalledAppRecord {
  bundleId: string; // 实际安装到设备上的标识符（含 .TEAMID）
  originalId: string;
  name: string;
  version: string;
  sourceUrl: string;
  ipaPath: string;
  teamId: string;
  teamFree: boolean;
  /** 真实有效截止时间（Unix 秒）= min(描述文件到期, 签名证书到期, 开发者会员到期)。 */
  expires: number;
  profileExpires?: number;
  certExpires?: number;
  membershipExpires?: number;
  expiryLimitedBy?: ExpiryLimitSource;
  installedAt: number;
  options: SigningUserOptions;
  iconUrl: string;
  /** 包内各 Bundle 目录 -> 实际使用的 App ID。 */
  bundleIds: Record<string, string>;
  increasedMemory: boolean;
  kind: EcosystemAppKind;
  certSerial: string;
  storeKey: string;
  origin: string;
  channel: string;
  customIconFile: string;
  lcCertSerial?: string;
}

/**
 * 计算应用的真实有效截止时间（木桶最短板法则）：
 * - 描述文件 ExpirationDate
 * - 当前开发证书 X.509 notAfter（证书早于描述文件过期时 iOS 内核会拒绝启动）
 * - 付费开发者会员 dateExpire（会员到期未续订时 Apple 会冻结团队描述文件）
 *   同时兼容 Apple 在服务端已将付费团队描述文件截断至会员到期日但子成员未返回 dateExpire 的情形。
 */
export function computeEffectiveAppExpiry(params: {
  profileExpires: number;
  certExpires: number;
  membershipExpires: number;
  teamFree: boolean;
  nowSec?: number;
}): {
  expires: number;
  inferredMembershipExpires: number;
  limitedBy: ExpiryLimitSource;
} {
  const now = params.nowSec ?? Math.floor(Date.now() / 1000);
  const prof = params.profileExpires > 0 ? params.profileExpires : 0;
  const cert = params.certExpires > 0 ? params.certExpires : 0;
  // 若会员到期日已过但 Apple 仍签发了未来有效的描述文件（如自动续费扣款宽限期），不强行置为已过期
  const futureMemb =
    !params.teamFree && params.membershipExpires > now ? params.membershipExpires : 0;

  // 若付费团队 listTeams 未返回 dateExpire，但新签描述文件比证书早到期超过 7 天且不足 350 天，说明 Apple 服务端按会员到期日截断了描述文件
  const inferredMemb =
    futureMemb > 0
      ? futureMemb
      : !params.teamFree &&
          prof > now &&
          prof < now + 350 * 86400 &&
          (cert === 0 || prof < cert - 7 * 86400)
        ? prof
        : 0;

  const positives = [prof, cert, inferredMemb].filter((v) => v > 0);
  const effective = positives.length > 0 ? Math.min(...positives) : 0;

  if (params.teamFree) {
    const byCert = cert > 0 && prof > 0 && cert < prof - 3600;
    return {
      expires: effective,
      inferredMembershipExpires: 0,
      limitedBy: byCert ? "cert" : "profile",
    };
  }

  const nearFullYear = now + 358 * 86400;
  if (
    inferredMemb > 0 &&
    inferredMemb < nearFullYear &&
    effective <= inferredMemb + 2 * 86400 &&
    (cert === 0 || inferredMemb <= cert + 2 * 86400)
  ) {
    return {
      expires: effective,
      inferredMembershipExpires: inferredMemb,
      limitedBy: "membership",
    };
  }
  if (cert > 0 && cert < nearFullYear && effective <= cert + 2 * 86400) {
    return {
      expires: effective,
      inferredMembershipExpires: inferredMemb,
      limitedBy: "cert",
    };
  }
  return {
    expires: effective,
    inferredMembershipExpires: inferredMemb,
    limitedBy: "profile",
  };
}

/** 用最新的团队会员到期日与证书列表同步校准本地已托管记录的有效天数（打开账号页时即可即时校准）。 */
export function syncInstalledRecordsWithTeamAndCerts(
  team: DeveloperTeam,
  certs: readonly CertSummary[]
): boolean {
  const records = loadInstalledRecords();
  let changed = false;
  for (const rec of records) {
    if (rec.teamId !== team.id) continue;
    const matchedCert =
      certs.find((c) => rec.certSerial && c.serial === rec.certSerial) ??
      certs.find((c) => c.current);
    const rawProfileExp = rec.profileExpires && rec.profileExpires > 0 ? rec.profileExpires : rec.expires;
    const certExp = matchedCert?.expires || rec.certExpires || 0;
    const calc = computeEffectiveAppExpiry({
      profileExpires: rawProfileExp,
      certExpires: certExp,
      membershipExpires: team.membershipExpires,
      teamFree: team.free,
    });
    if (
      rec.expires !== calc.expires ||
      rec.expiryLimitedBy !== calc.limitedBy ||
      rec.certExpires !== (certExp || undefined) ||
      rec.membershipExpires !== (calc.inferredMembershipExpires || undefined)
    ) {
      rec.profileExpires = rawProfileExp;
      rec.certExpires = certExp || undefined;
      rec.membershipExpires = calc.inferredMembershipExpires || undefined;
      rec.expires = calc.expires;
      rec.expiryLimitedBy = calc.limitedBy;
      changed = true;
    }
  }
  if (changed) {
    saveInstalledRecords(records);
  }
  return changed;
}

export function loadInstalledRecords(): InstalledAppRecord[] {
  return readJsonFile<InstalledAppRecord[]>(dataPath("installed.json"), []);
}

export function saveInstalledRecords(list: InstalledAppRecord[]): void {
  writeJsonFile(dataPath("installed.json"), list);
  try {
    syncAutoRefreshSnapshot();
  } catch {
    // ignore in non-app environments
  }
}

// ── 中断断点恢复状态机 ──────────────────────────────────────────────────────

export interface InstallCheckpoint {
  stage: "downloaded" | "signed" | "installing";
  updatedAt: number;
  appName: string;
  ipaPath: string;
  signedIpaPath?: string;
  pendingRecord: InstalledAppRecord;
}

export function loadInstallCheckpoint(): InstallCheckpoint | null {
  const cp = readJsonFile<InstallCheckpoint | null>(dataPath("task-checkpoint.json"), null);
  if (!cp || !cp.pendingRecord?.bundleId) return null;
  return cp;
}

export function saveInstallCheckpoint(cp: InstallCheckpoint): void {
  writeJsonFile(dataPath("task-checkpoint.json"), cp);
}

export function clearInstallCheckpoint(): void {
  const p = dataPath("task-checkpoint.json");
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {
    // ignore
  }
}

// ── 自定义图标持久化 ────────────────────────────────────────────────────────

export function saveUserCustomIcon(imageBytes: Uint8Array): string {
  // 先验证能正常解码且尺寸合法
  decodeAnyImageToRgba(imageBytes);
  const fileName = `${toHex(randomBytes(12))}.png`;
  const full = path.join(dataDir("app-icons"), fileName);
  fs.writeFileSync(full, toNodeBuffer(imageBytes));
  return fileName;
}

export function loadUserCustomIconBytes(fileName: string): Uint8Array | null {
  if (!/^[0-9a-f]{24}\.png$/.test(fileName)) return null;
  const full = path.join(dataDir("app-icons"), fileName);
  if (!fs.existsSync(full)) return null;
  const b = fs.readFileSync(full);
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

// ── App ID 命名与生态类型识别 ───────────────────────────────────────────────

export function appendTeamSuffix(originalId: string, teamId: string): string {
  return originalId.endsWith(`.${teamId}`) ? originalId : `${originalId}.${teamId}`;
}

/**
 * 「新建 App ID」规则：
 * 若自身 `<id>.<TEAM>` 未被当前设备上的其他应用占用，直接取 `<id>.<TEAM>`；
 * 若已被占用，则依次取 `<id>2.<TEAM>`、`<id>3.<TEAM>`……绝不静默覆盖已有应用！
 */
export function allocateFreshMainIdentifier(
  originalId: string,
  teamId: string,
  installedOnDevice: readonly string[]
): string {
  const own = appendTeamSuffix(originalId, teamId);
  if (!installedOnDevice.includes(own)) return own;
  const base = own.endsWith(`.${teamId}`) ? own.slice(0, -(teamId.length + 1)) : own;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}${n}.${teamId}`;
    if (!installedOnDevice.includes(candidate)) return candidate;
  }
  return own;
}

export function validateCustomAppIdInput(typed: string, teamId: string): string {
  const clean = typed.trim();
  const ok =
    clean.includes(".") &&
    !clean.startsWith(".") &&
    !clean.endsWith(".") &&
    !clean.includes("..") &&
    /^[A-Za-z0-9.-]+$/.test(clean);
  if (!ok) {
    throw new Error("自定义 App ID 格式应形如 com.example.app（仅含字母、数字、连字符与点号）");
  }
  const full = appendTeamSuffix(clean, teamId);
  if (full.length > 155) {
    throw new Error("自定义 App ID 长度超出 Apple 限制 (155 字符)");
  }
  return full;
}

export function computeBundleIdentifierMap(
  appAndExtBundles: readonly AppBundleInfo[],
  mainBundle: AppBundleInfo,
  mainNewId: string,
  previousMap?: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const b of appAndExtBundles) {
    if (b.dir === mainBundle.dir) {
      out[b.dir] = mainNewId;
    } else if (previousMap?.[b.dir] && previousMap[b.dir].startsWith(`${mainNewId}.`)) {
      out[b.dir] = previousMap[b.dir];
    } else if (b.id.startsWith(`${mainBundle.id}.`)) {
      const rest = b.id.slice(mainBundle.id.length + 1);
      out[b.dir] = `${mainNewId}.${rest}`;
    } else {
      const suffix = b.id.split(".").pop() || "extension";
      out[b.dir] = `${mainNewId}.${suffix}`;
    }
  }
  return out;
}

function hasEmbeddedSideStoreFramework(ipa: IpaArchive): boolean {
  for (const p of ipa.files.keys()) {
    if (
      p.includes("/Frameworks/SideStoreApp.framework/") ||
      p.includes("/Frameworks/SideStore.framework/")
    ) {
      return true;
    }
  }
  return false;
}

export function detectEcosystemAppKind(
  originalMainId: string,
  sideStoreInside: boolean
): EcosystemAppKind {
  const lower = originalMainId.toLowerCase();
  if (lower.includes(".beta")) return "";
  if (lower.startsWith("com.sidestore.sidestore")) return "sidestore";
  if (lower.startsWith("com.rileytestut.altstore")) return "altstore";
  if (lower.startsWith("com.kdt.livecontainer")) {
    return sideStoreInside ? "livecontainer+sidestore" : "livecontainer";
  }
  if (lower.startsWith("com.stik.")) return "stikdebug";
  return "";
}

export function needsEcosystemAppGroup(
  originalMainId: string,
  teamId: string,
  sideStoreInside: boolean
): string | null {
  const base = originalMainId.replace(/\.Beta$/, "");
  if (base === "com.kdt.livecontainer" && sideStoreInside) {
    return `group.com.SideStore.SideStore.${teamId}`;
  }
  if (
    base === "com.SideStore.SideStore" ||
    base === "com.rileytestut.AltStore" ||
    base === "com.kdt.livecontainer"
  ) {
    return `group.${originalMainId}.${teamId}`;
  }
  return null;
}

export function appReadsPairingFile(kind: EcosystemAppKind): boolean {
  return (
    kind === "sidestore" ||
    kind === "altstore" ||
    kind === "livecontainer+sidestore" ||
    kind === "stikdebug"
  );
}

export function appTakesLiveContainerCert(kind: EcosystemAppKind): boolean {
  return kind === "livecontainer" || kind === "livecontainer+sidestore";
}

// ── LiveContainer URL Scheme 联动 ───────────────────────────────────────────

export function percentEncodeStrict(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x2d ||
      b === 0x2e ||
      b === 0x5f ||
      b === 0x7e
    ) {
      out += String.fromCharCode(b);
    } else {
      out += `%${b.toString(16).padStart(2, "0").toUpperCase()}`;
    }
  }
  return out;
}

export function buildLiveContainerCertificateUrl(p12Bytes: Uint8Array, password: string): string {
  const b64 = toBase64(p12Bytes);
  return `livecontainer://certificate?cert=${percentEncodeStrict(b64)}&password=${percentEncodeStrict(
    password
  )}`;
}

export function buildLiveContainerInstallUrl(downloadUrl: string): string {
  return `livecontainer://install?url=${percentEncodeStrict(downloadUrl)}`;
}

export async function openInLiveContainer(url: string): Promise<void> {
  if (typeof Safari !== "undefined" && Safari !== null && typeof Safari.openURL === "function") {
    const opened = await Safari.openURL(url);
    if (!opened) {
      throw new Error(
        "未能唤起 LiveContainer。若刚首次安装，请先前往「设置 → 通用 → VPN 与设备管理」信任开发者证书后再试。"
      );
    }
    return;
  }
  throw new Error("当前运行环境不支持唤起外部 URL Scheme");
}

// ── 交互提问回调类型 ────────────────────────────────────────────────────────

/** 向用户弹出单选菜单（返回选中的选项文本，取消返回 `null`）。 */
export type ChoiceAsker = (
  title: string,
  message: string,
  options: string[]
) => Promise<string | null>;

const OPT_IMPORT_P12_INSTEAD = "改为导入其他设备的 .p12 证书（不吊销）";

function formatUnixDate(unixSec: number): string {
  if (!unixSec) return "";
  return new Date(unixSec * 1000).toISOString().slice(0, 10);
}

/** 获取开发证书；若满额 (7460) 则弹窗请用户决定是否吊销其中一张或改走 .p12 导入。 */
export async function obtainDevCertWithUserConsent(
  portal: DeveloperPortal,
  teamId: string,
  askChoice: ChoiceAsker
): Promise<DevCert> {
  try {
    return await portal.ensureDevelopmentCert(teamId);
  } catch (err) {
    if (!(err instanceof PortalError) || err.code !== CERTS_FULL) {
      throw err;
    }

    const certs = await portal.certificateList(teamId);
    const revokeLabels = certs.map((c) => {
      const exp = c.expires > 0 ? `，到期 ${formatUnixDate(c.expires)}` : "";
      const tail = c.serial.slice(-6);
      return `吊销 ${c.name}${exp} (${tail})`;
    });
    const hasOtherStoreCert = certs.some((c) => c.name === MACHINE_NAME);
    const options = [...revokeLabels];
    if (hasOtherStoreCert) {
      options.push(OPT_IMPORT_P12_INSTEAD);
    }
    options.push("取消");

    const msg = hasOtherStoreCert
      ? "当前 Apple ID 的开发证书名额已满，且存在另一台设备（或重装前）由本商店生成的开发证书。吊销它会使那台设备上用它签名的应用失效。若希望多设备共用同一张证书，可在原设备导出 .p12 后在此导入；或者选择下方某张旧证书吊销："
      : `当前 Apple ID 已有 ${certs.length} 张开发证书（已达 Apple 上限）。请选择一张不再使用的旧证书吊销以生成新证书（被吊销证书签名的旧应用需重装）：`;

    const picked = await askChoice("开发证书名额已满", msg, options);
    if (picked === OPT_IMPORT_P12_INSTEAD) {
      throw new Error("未吊销任何证书。请前往「设置 › Apple 账号 › 开发证书 › 导入 .p12」导入原设备导出的证书后再试。");
    }
    const idx = picked ? revokeLabels.indexOf(picked) : -1;
    if (idx < 0) {
      throw new Error("已取消操作（未吊销任何证书）。");
    }
    await portal.revokeCertificate(teamId, certs[idx].serial);
    return await portal.ensureDevelopmentCert(teamId);
  }
}

export async function selectDeveloperTeam(
  portal: DeveloperPortal,
  askChoice?: ChoiceAsker
): Promise<DeveloperTeam> {
  const teams = await portal.listTeams();
  if (teams.length === 0) {
    throw new Error("该 Apple ID 下未找到任何开发者团队，请先使用此账号登录一次 Xcode 或同意 Apple 开发者协议。");
  }
  const settings = loadStoreSettings();
  const persistTeamSelection = (chosen: DeveloperTeam) => {
    saveStoreSettings({
      selectedTeamId: chosen.id,
      selectedTeamFree: chosen.free,
      selectedTeamName: chosen.name,
      selectedTeamMembershipExpires: chosen.membershipExpires || undefined,
    });
  };
  if (settings.selectedTeamId) {
    const matched = teams.find((t) => t.id === settings.selectedTeamId);
    if (matched) {
      persistTeamSelection(matched);
      return matched;
    }
  }
  // 优先自动选择付费团队（若存在且未手动指定）
  if (teams.length === 1) {
    persistTeamSelection(teams[0]);
    return teams[0];
  }
  if (askChoice) {
    const labels = teams.map((t) => {
      const membSuffix =
        !t.free && t.membershipExpires > 0
          ? ` · 会员至 ${formatUnixDate(t.membershipExpires)}`
          : "";
      return `${t.name} (${t.free ? "免费个人团队" : "付费开发者团队"}${membSuffix} · ${t.id})`;
    });
    const picked = await askChoice("选择签名团队", "检测到多个开发者团队，请选择用于侧载签名的团队：", [
      ...labels,
      "取消",
    ]);
    const idx = picked ? labels.indexOf(picked) : -1;
    if (idx >= 0) {
      persistTeamSelection(teams[idx]);
      return teams[idx];
    }
  }
  const paidFirst = teams.find((t) => !t.free) ?? teams[0];
  persistTeamSelection(paidFirst);
  return paidFirst;
}

// ── 完整准备与重签名核心 ────────────────────────────────────────────────────

const INCREASED_MEMORY_ENTITLEMENT = "com.apple.developer.kernel.increased-memory-limit";

interface SharedInstallContext {
  gs: GrandSlamClient;
  account: AppleAccount;
  portal: DeveloperPortal;
  team: DeveloperTeam;
  cert: DevCert;
  appIds: PortalAppId[];
  onDeviceIds: string[];
  udid: string;
  deviceName: string;
}

async function buildSharedContext(
  tunnel: DeviceTunnel,
  askChoice: ChoiceAsker,
  onStatus?: (msg: string) => void,
  ctrl?: TaskController
): Promise<SharedInstallContext> {
  await ctrl?.checkpoint();
  onStatus?.("正在连接 Apple 开发者服务与本机通道…");
  const [{ gs, account }, devInfo, userApps] = await Promise.all([
    resumeAppleSession(),
    getDeviceBasicInfo(tunnel),
    listInstalledUserApps(tunnel),
  ]);
  await ctrl?.checkpoint();
  if (!devInfo.udid) {
    throw new Error("无法从本机读取 UDID，请确认本机配对有效。");
  }
  if (devInfo.developerMode === false) {
    throw new Error("本机尚未开启「开发者模式」。请前往系统「设置 › 隐私与安全性 › 开发者模式」开启并重启后再安装。");
  }

  const portal = new DeveloperPortal(gs, account);
  const savedTeamId = loadStoreSettings().selectedTeamId;
  let team: DeveloperTeam | undefined;
  let cert: DevCert | undefined;
  let appIds: PortalAppId[] | undefined;

  if (savedTeamId) {
    onStatus?.("正在并发核对团队、开发证书、设备注册与 App ID 配额…");
    try {
      const [teams, c, , ids] = await Promise.all([
        portal.listTeams(),
        obtainDevCertWithUserConsent(portal, savedTeamId, askChoice),
        portal.ensureDevice(savedTeamId, devInfo.udid, devInfo.deviceName),
        portal.listAppIds(savedTeamId),
      ]);
      const matched = teams.find((t) => t.id === savedTeamId);
      if (matched) {
        team = matched;
        cert = c;
        appIds = ids;
        saveStoreSettings({
          selectedTeamId: matched.id,
          selectedTeamFree: matched.free,
          selectedTeamName: matched.name,
          selectedTeamMembershipExpires: matched.membershipExpires || undefined,
        });
      }
    } catch (e) {
      debugLog("portal", `parallel savedTeamId fast-path fallback: ${String(e)}`);
    }
  }

  if (!team || !cert || !appIds) {
    team = await selectDeveloperTeam(portal, askChoice);
    await ctrl?.checkpoint();
    onStatus?.("正在核对设备注册、开发证书与 App ID 配额…");
    [cert, , appIds] = await Promise.all([
      obtainDevCertWithUserConsent(portal, team.id, askChoice),
      portal.ensureDevice(team.id, devInfo.udid, devInfo.deviceName),
      portal.listAppIds(team.id),
    ]);
  }
  await ctrl?.checkpoint();

  return {
    gs,
    account,
    portal,
    team,
    cert,
    appIds,
    onDeviceIds: userApps.map((a) => a.bundleId),
    udid: devInfo.udid,
    deviceName: devInfo.deviceName,
  };
}

async function ensureAppIdsFitQuota(
  shared: SharedInstallContext,
  appBundles: readonly AppBundleInfo[],
  mainBundle: AppBundleInfo,
  idMap: Record<string, string>,
  reuseExtensions: boolean,
  askChoice: ChoiceAsker,
  onStatus?: (msg: string) => void
): Promise<Record<string, string>> {
  const known = (identifier: string) => shared.appIds.some((a) => a.identifier === identifier);
  const countMissing = (m: Record<string, string>) =>
    Object.values(m).filter((id) => !known(id)).length;

  // 付费团队无 10 个 App ID 限制！
  const remainingSlots = shared.team.free
    ? Math.max(0, FREE_APP_IDS_LIMIT - shared.appIds.length)
    : Number.MAX_SAFE_INTEGER;
  const wantsExtReuse = reuseExtensions && appBundles.length > 1;

  let currentMap = { ...idMap };
  if (countMissing(currentMap) <= remainingSlots && !wantsExtReuse) {
    return currentMap;
  }

  onStatus?.("正在检查可复用的闲置 App ID…");
  const isUsedOnDevice = (identifier: string) =>
    shared.onDeviceIds.some((d) => identifier === d || identifier.startsWith(`${d}.`));
  const taken = new Set(Object.values(currentMap));
  const freePool = shared.appIds.filter(
    (a) => !isUsedOnDevice(a.identifier) && !taken.has(a.identifier)
  );

  const buildOutOfQuotaMsg = (m: Record<string, string>) => {
    const earliest = shared.appIds
      .map((a) => a.expires)
      .filter((x) => x > 0)
      .sort((a, b) => a - b)[0];
    const when = earliest ? ` 最早将于 ${formatUnixDate(earliest)} 释放配额。` : "";
    return `免费账号本周可用 App ID 配额不足：此应用需要新建 ${countMissing(
      m
    )} 个，剩余 ${remainingSlots}/${FREE_APP_IDS_LIMIT} 个。${when}建议勾选「移除应用扩展」以减少消耗。`;
  };

  if (countMissing(currentMap) > remainingSlots && !known(currentMap[mainBundle.dir])) {
    if (freePool.length === 0) {
      throw new Error(buildOutOfQuotaMsg(currentMap));
    }
    const labels = freePool.map((a) => `${a.name} (${a.identifier})`);
    const picked = await askChoice(
      "App ID 配额不足",
      `此应用需要 ${countMissing(
        currentMap
      )} 个新 App ID，但免费团队仅剩 ${remainingSlots}/${FREE_APP_IDS_LIMIT} 个。可复用一个当前未安装在本机的旧 App ID：`,
      [...labels, "取消"]
    );
    const idx = picked ? labels.indexOf(picked) : -1;
    if (idx < 0) throw new Error("已取消安装");
    const chosen = freePool.splice(idx, 1)[0];
    currentMap = computeBundleIdentifierMap(appBundles, mainBundle, chosen.identifier);
  }

  if (wantsExtReuse || countMissing(currentMap) > remainingSlots) {
    const mainNew = currentMap[mainBundle.dir];
    for (const b of appBundles) {
      if (b.dir === mainBundle.dir || known(currentMap[b.dir])) continue;
      const pos = freePool.findIndex((a) => a.identifier.startsWith(`${mainNew}.`));
      if (pos >= 0) {
        const chosenExt = freePool.splice(pos, 1)[0];
        currentMap[b.dir] = chosenExt.identifier;
      }
    }
  }

  if (countMissing(currentMap) > remainingSlots) {
    throw new Error(buildOutOfQuotaMsg(currentMap));
  }
  return currentMap;
}

function buildAltStoreFamilyFiles(
  allBundles: readonly AppBundleInfo[],
  mainBundle: AppBundleInfo,
  cert: DevCert,
  udid: string,
  infoEdits: Map<string, PlistDict>
): Array<[string, Uint8Array]> {
  const target =
    allBundles.find((b) => b.kind === "framework" && b.id === "com.SideStore.SideStore") ??
    (mainBundle.id.startsWith("com.SideStore.SideStore") ||
    mainBundle.id.startsWith("com.rileytestut.AltStore")
      ? mainBundle
      : undefined);

  if (!target || !cert.machineId || !cert.serial) return [];

  const p12 = buildP12(cert.der, cert.key, cert.machineId, "LocalStore");
  const curTargetEdits = infoEdits.get(target.dir) ?? {};
  curTargetEdits.ALTCertificateID = cert.serial;
  infoEdits.set(target.dir, curTargetEdits);

  if (mainBundle.id.startsWith("com.rileytestut.AltStore")) {
    const mainEdits = infoEdits.get(mainBundle.dir) ?? {};
    mainEdits.ALTDeviceID = udid;
    infoEdits.set(mainBundle.dir, mainEdits);
  }
  return [[`${target.dir}/ALTCertificate.p12`, p12]];
}

async function prepareAndSignIpa(params: {
  shared: SharedInstallContext;
  ipaPath: string;
  options: SigningUserOptions;
  previousIds?: { mainId: string; map: Record<string, string> };
  askChoice: ChoiceAsker;
  onProgress?: (stage: string, pct: number) => void;
  ctrl?: TaskController;
}): Promise<{
  signedIpaPath: string;
  mainId: string;
  originalId: string;
  appName: string;
  version: string;
  expires: number;
  profileExpires: number;
  certExpires: number;
  membershipExpires: number;
  expiryLimitedBy: ExpiryLimitSource;
  bundleIds: Record<string, string>;
  increasedMemory: boolean;
  kind: EcosystemAppKind;
  certSerial: string;
}> {
  const { shared, ipaPath, options, previousIds, askChoice, onProgress, ctrl } = params;
  await ctrl?.checkpoint();
  onProgress?.("正在解析 IPA 包结构…", 0);
  const ipa = await IpaArchive.open(
    ipaPath,
    (done, total) => {
      onProgress?.("正在解析 IPA 包…", Math.round((done * 100) / Math.max(1, total)));
    },
    ctrl
  );

  if (options.removeExtensions) {
    ipa.dropExtensions();
  }
  const main = ipa.mainApp();
  const originalMainId = main.id;

  if (options.customIconFile) {
    const iconBytes = loadUserCustomIconBytes(options.customIconFile);
    if (!iconBytes) {
      throw new Error("所选的自定义图标文件已不存在，请重新选择图标。");
    }
    ipa.replaceMainIcon(main, iconBytes);
  }

  const allBundles = ipa.bundles();
  const appBundles = allBundles
    .filter((b) => b.kind !== "framework")
    .sort((a, b) => a.depth - b.depth);

  const settings = loadStoreSettings();
  let mainNewId =
    previousIds?.map[main.dir] ??
    previousIds?.mainId ??
    (options.reuseMainAppId ? options.reuseMainAppId : appendTeamSuffix(main.id, shared.team.id));

  let idMap = computeBundleIdentifierMap(appBundles, main, mainNewId, previousIds?.map);

  if (
    !previousIds &&
    !options.reuseMainAppId &&
    shared.appIds.some((a) => a.identifier === mainNewId)
  ) {
    const fresh = allocateFreshMainIdentifier(main.id, shared.team.id, shared.onDeviceIds);
    if (fresh !== mainNewId) {
      mainNewId = fresh;
      idMap = computeBundleIdentifierMap(appBundles, main, mainNewId);
    }
  }

  idMap = await ensureAppIdsFitQuota(
    shared,
    appBundles,
    main,
    idMap,
    settings.reuseExtensionAppIds,
    askChoice,
    (msg) => onProgress?.(msg, 0)
  );

  // 注册缺失的 App ID
  const portalAppIds = new Map<string, PortalAppId>();
  for (const b of appBundles) {
    await ctrl?.checkpoint();
    const wantedId = idMap[b.dir];
    let found = shared.appIds.find((a) => a.identifier === wantedId);
    if (!found) {
      onProgress?.(`正在申请 App ID (${b.name})…`, 0);
      try {
        found = await shared.portal.addAppId(shared.team.id, wantedId, b.name);
        shared.appIds.push(found);
      } catch (e) {
        const pe = e instanceof PortalError ? e : null;
        if (pe && (pe.code === 9401 || pe.message.toLowerCase().includes("maximum"))) {
          throw new Error(
            `Apple 拒绝注册新的 App ID (${b.name}: ${pe.message})。建议开启「移除应用扩展」以节省 App ID。`
          );
        }
        throw e;
      }
    }
    portalAppIds.set(b.dir, found);
  }

  if (!shared.onDeviceIds.includes(idMap[main.dir])) {
    shared.onDeviceIds.push(idMap[main.dir]);
  }

  const sideStoreInside = hasEmbeddedSideStoreFramework(ipa);
  const appGroupName = needsEcosystemAppGroup(originalMainId, shared.team.id, sideStoreInside);
  const portalGroupId = appGroupName
    ? await shared.portal.ensureGroupId(shared.team.id, appGroupName)
    : null;

  await ctrl?.checkpoint();
  onProgress?.(`正在获取描述文件 (${main.name})…`, 25);
  const profileResults = await Promise.all(
    appBundles.map(async (b) => {
      const appIdObj = portalAppIds.get(b.dir)!;
      const grouped = portalGroupId
        ? await shared.portal.assignGroup(shared.team.id, appIdObj, portalGroupId)
        : false;
      if (options.increasedMemory && b.dir === main.dir) {
        await shared.portal.addIncreasedMemoryLimit(shared.team.id, appIdObj).catch((e) => {
          debugLog("portal", `Increased memory refused: ${String(e)}`);
        });
      }
      const profile = await shared.portal.downloadProfile(shared.team.id, appIdObj);
      return { dir: b.dir, grouped, profile };
    })
  );
  await ctrl?.checkpoint();

  const signingBundles = new Map<string, BundleSigningSpec>();
  const infoEdits = new Map<string, PlistDict>();
  let minExpires = Number.MAX_SAFE_INTEGER;
  let hasIncreasedMemory = false;

  for (const res of profileResults) {
    const newId = idMap[res.dir];
    if (res.grouped && appGroupName) {
      infoEdits.set(res.dir, { ...(infoEdits.get(res.dir) ?? {}), ALTAppGroups: [appGroupName] });
    }
    const profDict = extractProfilePlist(res.profile);
    if (profDict.ExpirationDate instanceof Date) {
      const expSec = Math.floor(profDict.ExpirationDate.getTime() / 1000);
      if (expSec > 0 && expSec < minExpires) minExpires = expSec;
    }
    if (!isPlistDict(profDict.Entitlements)) {
      throw new Error("Apple 返回的描述文件中缺少 Entitlements");
    }
    const entitlements: PlistDict = { ...profDict.Entitlements };
    if (res.dir === main.dir) {
      hasIncreasedMemory = entitlements[INCREASED_MEMORY_ENTITLEMENT] === true;
    }
    entitlements["application-identifier"] = `${shared.team.id}.${newId}`;
    entitlements["com.apple.developer.team-identifier"] = shared.team.id;

    // 保留原二进制中声明的 keychain-access-groups（并将旧团队前缀改写为当前 Team ID）。
    // 苹果描述文件默认只给 "<TEAM>.*" 通配授权，若直接照搬会导致 LiveContainer 等应用缺失
    // 128 个隔离钥匙串分组（<TEAM>.com.kdt.livecontainer.shared[.1..127]）而在启动子应用时闪退！
    const profKag = Array.isArray(entitlements["keychain-access-groups"])
      ? entitlements["keychain-access-groups"].filter((x): x is string => typeof x === "string")
      : [];
    const allowsWildcardKag = profKag.includes(`${shared.team.id}.*`);
    if (allowsWildcardKag) {
      const bundleInfo = appBundles.find((b) => b.dir === res.dir);
      const exeRec = bundleInfo ? ipa.files.get(`${bundleInfo.dir}/${bundleInfo.executable}`) : undefined;
      const origEnt = exeRec ? extractMachOEntitlements(exeRec.data) : null;
      const origKag =
        origEnt && Array.isArray(origEnt["keychain-access-groups"])
          ? origEnt["keychain-access-groups"].filter((x): x is string => typeof x === "string")
          : [];

      const mergedKag: string[] = [];
      const addKag = (entry: string) => {
        if (entry && !mergedKag.includes(entry)) mergedKag.push(entry);
      };

      for (const raw of origKag) {
        let suffix = raw;
        if (suffix.startsWith("$(AppIdentifierPrefix)")) {
          suffix = suffix.slice("$(AppIdentifierPrefix)".length);
        } else if (/^[A-Z0-9]{10}\./.test(suffix)) {
          suffix = suffix.slice(11);
        }
        if (suffix && suffix !== "*") {
          addKag(`${shared.team.id}.${suffix}`);
        }
      }

      // 针对 LiveContainer 主程序与 LiveProcess 扩展兜底补齐全部 128 个共享钥匙串分组
      if (originalMainId.startsWith("com.kdt.livecontainer")) {
        addKag(`${shared.team.id}.com.kdt.livecontainer.shared`);
        for (let i = 1; i < 128; i++) {
          addKag(`${shared.team.id}.com.kdt.livecontainer.shared.${i}`);
        }
      }

      if (mergedKag.length > 0) {
        entitlements["keychain-access-groups"] = mergedKag;
      }
    }

    signingBundles.set(res.dir, { newId, profile: res.profile, entitlements });
  }

  const fullChain = resolveCertChain(shared.cert.der);
  if (fullChain.length < 2) {
    throw new Error("无法为当前开发证书匹配 Apple WWDR 中间证书链");
  }
  const leafInfo = der.certInfo(shared.cert.der);
  const commonName = der.nameValue(leafInfo.subject, "2.5.4.3") ?? "";

  const addFiles = buildAltStoreFamilyFiles(
    allBundles,
    main,
    shared.cert,
    shared.udid,
    infoEdits
  );

  const plan: SigningPlan = {
    identity: {
      leaf: shared.cert.der,
      chain: fullChain.slice(1),
      key: shared.cert.key,
      team: shared.team.id,
      commonName,
    },
    bundles: signingBundles,
    infoEdits,
    addFiles,
  };

  onProgress?.("正在本机执行 Mach-O 与 CMS 代码重签名…", 50);
  await ipa.signAllAsync(
    plan,
    (done, total) => {
      onProgress?.(
        `正在签名组件 (${done}/${total})…`,
        Math.round((done * 100) / Math.max(1, total))
      );
    },
    ctrl
  );

  onProgress?.("正在流式封包已签名 IPA…", 90);
  const signedIpaPath = dataPath("signed.ipa");
  await ipa.writeSignedIpaAsync(signedIpaPath, ctrl, (done, total) => {
    onProgress?.(
      "正在流式封包已签名 IPA…",
      Math.round((done * 100) / Math.max(1, total))
    );
  });

  const rawProfileExpires = minExpires === Number.MAX_SAFE_INTEGER ? 0 : minExpires;
  const certExpires = shared.cert.expires || leafInfo.notAfter || 0;
  const expiryCalc = computeEffectiveAppExpiry({
    profileExpires: rawProfileExpires,
    certExpires,
    membershipExpires: shared.team.membershipExpires,
    teamFree: shared.team.free,
  });
  if (!shared.team.free && expiryCalc.inferredMembershipExpires > 0 && !shared.team.membershipExpires) {
    saveStoreSettings({ selectedTeamMembershipExpires: expiryCalc.inferredMembershipExpires });
  }

  return {
    signedIpaPath,
    mainId: idMap[main.dir],
    originalId: originalMainId,
    appName: main.name,
    version: main.version,
    expires: expiryCalc.expires,
    profileExpires: rawProfileExpires,
    certExpires,
    membershipExpires: expiryCalc.inferredMembershipExpires,
    expiryLimitedBy: expiryCalc.limitedBy,
    bundleIds: idMap,
    increasedMemory: hasIncreasedMemory,
    kind: detectEcosystemAppKind(originalMainId, sideStoreInside),
    certSerial: shared.cert.serial,
  };
}

// ── 高层编排：安装 / 更新 / 断点续装 / 秒级刷新 / 前台对账 ──────────────────

export async function withDefaultTunnel<T>(
  work: (tunnel: DeviceTunnel) => Promise<T>,
  onStatus?: (msg: string) => void
): Promise<T> {
  const settings = loadStoreSettings();
  let tunnel: DeviceTunnel;
  if (settings.tunnelMode === "loopback") {
    tunnel = await openLoopbackTunnel(onStatus);
  } else {
    const support = checkRuntimeApiSupport();
    if (!support.supported) {
      // 本机 Scripting 没有原生开发者通道 API：auto 模式自动改走「回环」借道，
      // 显式选择内置/代理模式时仍然报错——那是用户明确要求的通路。
      if (settings.tunnelMode === "auto") {
        onStatus?.(
          `本机 Scripting 缺少开发者通道 API（${support.missing.join("、")}），改用「回环」借道…`
        );
        tunnel = await openLoopbackTunnel(onStatus);
      } else {
        throw new ApiUnsupportedError(support.missing);
      }
    } else {
      tunnel = await openManagedTunnel({
        endpoint: { host: settings.reflectHost, mode: settings.tunnelMode },
        onStatus,
      });
    }
  }
  try {
    return await work(tunnel);
  } finally {
    await tunnel.close().catch(() => undefined);
  }
}

/**
 * 安装商店应用或本地导入的 IPA（全程带 `BackgroundKeeper` 保活与 `task-checkpoint.json` 断点保护）。
 */
export async function installStoreOrLocalApp(params: {
  app: StoreApp;
  version: StoreVersion;
  localIpaPath?: string;
  options: SigningUserOptions;
  existingRecord?: InstalledAppRecord;
  askChoice: ChoiceAsker;
  onProgress?: (stage: string, pct: number) => void;
  ctrl?: TaskController;
}): Promise<InstalledAppRecord> {
  const { app, version, localIpaPath, options, existingRecord, askChoice, onProgress, ctrl } = params;

  await ctrl?.checkpoint();

  // 第一步：下载或校验缓存 IPA（支持暂停挂起恢复与即时取消清理）
  const ipaPath = localIpaPath
    ? localIpaPath
    : await downloadVersionIpa(
        version,
        app.name,
        (done, total) => {
          const pct = total > 0 ? Math.round((done * 100) / total) : 0;
          onProgress?.("正在下载 IPA 安装包…", pct);
        },
        ctrl
      );

  await ctrl?.checkpoint();

  return await withKeepAlive("install", async () => {
    return await withDefaultTunnel(
      async (tunnel) => {
        const shared = await buildSharedContext(tunnel, askChoice, (m) => onProgress?.(m, 0), ctrl);

        const prepared = await prepareAndSignIpa({
          shared,
          ipaPath,
          options,
          previousIds: existingRecord
            ? { mainId: existingRecord.bundleId, map: existingRecord.bundleIds }
            : undefined,
          askChoice,
          onProgress,
          ctrl,
        });

        const record: InstalledAppRecord = {
          bundleId: prepared.mainId,
          originalId: prepared.originalId,
          name: app.name || prepared.appName,
          version: version.version || prepared.version,
          sourceUrl: version.url,
          ipaPath,
          teamId: shared.team.id,
          teamFree: shared.team.free,
          expires: prepared.expires,
          profileExpires: prepared.profileExpires || undefined,
          certExpires: prepared.certExpires || undefined,
          membershipExpires: prepared.membershipExpires || undefined,
          expiryLimitedBy: prepared.expiryLimitedBy,
          installedAt: Math.floor(Date.now() / 1000),
          options,
          iconUrl: app.icon,
          bundleIds: prepared.bundleIds,
          increasedMemory: prepared.increasedMemory,
          kind: prepared.kind,
          certSerial: prepared.certSerial,
          storeKey: app.key,
          origin: version.source,
          channel: version.channel,
          customIconFile: options.customIconFile,
          lcCertSerial: existingRecord?.lcCertSerial,
        };

        // 写入已签名断点：若接下来的上传/安装被 iOS 强行挂起（非用户主动取消），下次可直接从 signed.ipa 续装！
        saveInstallCheckpoint({
          stage: "installing",
          updatedAt: Math.floor(Date.now() / 1000),
          appName: record.name,
          ipaPath,
          signedIpaPath: prepared.signedIpaPath,
          pendingRecord: record,
        });

        try {
          await installSignedIpaToDevice(tunnel, prepared.signedIpaPath, onProgress, ctrl);
        } catch (err) {
          if (ctrl?.cancelled || isTaskCancelledError(err)) {
            // 用户主动取消安装：清理本次生成的临时签名包与断点记录
            try {
              if (fs.existsSync(prepared.signedIpaPath)) fs.unlinkSync(prepared.signedIpaPath);
            } catch {
              // ignore
            }
            clearInstallCheckpoint();
            throw new TaskCancelledError();
          }
          throw err;
        }

        try {
          if (fs.existsSync(prepared.signedIpaPath)) fs.unlinkSync(prepared.signedIpaPath);
        } catch {
          // ignore
        }
        clearInstallCheckpoint();

        const pairing = loadPairing();
        if (pairing && appReadsPairingFile(record.kind)) {
          onProgress?.("正在向应用容器注入本机配对文件…", 100);
          await placePairingFileInAppContainer(tunnel, record.bundleId, record.kind, pairing).catch(
            (e) => debugLog("install", `placePairingFile warning: ${String(e)}`)
          );
        }

        const list = loadInstalledRecords().filter((r) => r.bundleId !== record.bundleId);
        list.push(record);
        saveInstalledRecords(list);
        return record;
      },
      (m) => onProgress?.(m, 0)
    );
  });
}

/** 从上次中断保存的 `signed.ipa` 断点直接恢复上传与安装（无需重新下载和重签名）。 */
export async function resumeInterruptedInstall(
  onProgress?: (stage: string, pct: number) => void,
  ctrl?: TaskController
): Promise<InstalledAppRecord> {
  const cp = loadInstallCheckpoint();
  if (!cp || !cp.signedIpaPath || !fs.existsSync(cp.signedIpaPath)) {
    clearInstallCheckpoint();
    throw new Error("未找到可恢复的已签名安装包，请重新发起安装。");
  }

  await ctrl?.checkpoint();

  return await withKeepAlive("install", async () => {
    return await withDefaultTunnel(
      async (tunnel) => {
        await ctrl?.checkpoint();
        // 先检查设备是否其实在挂起前已经装上了
        const onDevice = await listInstalledUserApps(tunnel);
        const alreadyThere = onDevice.find((a) => a.bundleId === cp.pendingRecord.bundleId);
        if (!alreadyThere || (cp.pendingRecord.version && alreadyThere.version !== cp.pendingRecord.version)) {
          await installSignedIpaToDevice(tunnel, cp.signedIpaPath!, onProgress, ctrl);
        }

        try {
          if (fs.existsSync(cp.signedIpaPath!)) fs.unlinkSync(cp.signedIpaPath!);
        } catch {
          // ignore
        }
        clearInstallCheckpoint();

        const record: InstalledAppRecord = {
          ...cp.pendingRecord,
          installedAt: Math.floor(Date.now() / 1000),
        };
        const pairing = loadPairing();
        if (pairing && appReadsPairingFile(record.kind)) {
          await placePairingFileInAppContainer(tunnel, record.bundleId, record.kind, pairing).catch(
            () => undefined
          );
        }
        const list = loadInstalledRecords().filter((r) => r.bundleId !== record.bundleId);
        list.push(record);
        saveInstalledRecords(list);
        return record;
      },
      (m) => onProgress?.(m, 0)
    );
  });
}

export function loadDiscoveredSideloadedApps(): DeviceInstalledApp[] {
  return readJsonFile<DeviceInstalledApp[]>(dataPath("discovered-sideloaded.json"), []);
}

export function saveDiscoveredSideloadedApps(list: DeviceInstalledApp[]): void {
  writeJsonFile(dataPath("discovered-sideloaded.json"), list);
}

/** 直接打开本机已安装的指定 Bundle ID 应用（优先走系统原生打开，回退走 CoreDevice AppService）。 */
export async function openInstalledAppOnDevice(bundleId: string): Promise<void> {
  try {
    if (typeof Widget !== "undefined" && Widget !== null && typeof Widget.openApp === "function") {
      Widget.openApp(bundleId);
      return;
    }
  } catch (e) {
    debugLog("launch", `Widget.openApp fallback: ${String(e)}`);
  }
  await withDefaultTunnel(async (tunnel) => {
    await launchAppViaCoreDevice(tunnel, bundleId, false);
  });
}

/**
 * 回到前台或打开「我的应用」时与本机实际安装列表对账：
 * - 若未完成断点中的应用其实已在后台由 `installd` 完成安装，自动落库并清除断点；
 * - 移除用户在系统桌面手动删除的应用记录；
 * - 自动扫描并缓存本机所有其他开发者证书签名的侧载应用，供一键打开 / JIT / 配对注入 / 卸载管理。
 */
export async function reconcileInstalledAppsWithDevice(): Promise<{
  records: InstalledAppRecord[];
  deviceApps: DeviceInstalledApp[];
  externalSideloaded: DeviceInstalledApp[];
  autoCompletedApp?: string;
}> {
  return await withDefaultTunnel(async (tunnel) => {
    const deviceApps = await listInstalledUserApps(tunnel);
    const deviceIds = new Set(deviceApps.map((a) => a.bundleId));
    let list =
      deviceApps.length > 0
        ? loadInstalledRecords().filter((r) => deviceIds.has(r.bundleId))
        : loadInstalledRecords();
    let autoCompletedApp: string | undefined;

    const cp = loadInstallCheckpoint();
    if (cp && deviceIds.has(cp.pendingRecord.bundleId)) {
      const devApp = deviceApps.find((a) => a.bundleId === cp.pendingRecord.bundleId);
      if (!cp.pendingRecord.version || !devApp?.version || devApp.version === cp.pendingRecord.version) {
        list = list.filter((r) => r.bundleId !== cp.pendingRecord.bundleId);
        list.push({ ...cp.pendingRecord, installedAt: Math.floor(Date.now() / 1000) });
        if (cp.signedIpaPath && fs.existsSync(cp.signedIpaPath)) {
          try {
            fs.unlinkSync(cp.signedIpaPath);
          } catch {
            // ignore
          }
        }
        clearInstallCheckpoint();
        autoCompletedApp = cp.pendingRecord.name;
      }
    }

    saveInstalledRecords(list);
    const managedIds = new Set(list.map((r) => r.bundleId));
    const externalSideloaded = deviceApps
      .filter((a) => isSideloadedDeviceApp(a) && !managedIds.has(a.bundleId))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
    saveDiscoveredSideloadedApps(externalSideloaded);
    return { records: list, deviceApps, externalSideloaded, autoCompletedApp };
  });
}

function isSignedWithCurrentCert(
  entry: InstalledAppRecord,
  cert: DevCert,
  teamId: string
): boolean {
  if (entry.certSerial) return entry.certSerial === cert.serial;
  try {
    const made = der.certInfo(cert.der).notBefore;
    return entry.teamId === teamId && made > 0 && made <= entry.installedAt;
  } catch {
    return false;
  }
}

/**
 * 一键续期刷新（对齐 AltStore / SideStore 快速刷新机制）：
 * - 对当前证书签名且 App ID 未过期的应用，直接并发拉取新描述文件并通过 `misagent` 秒级安装，免重签、免重传 IPA！
 * - 仅当证书变更或 App ID 过期时，自动回退为利用缓存 IPA（或源 URL 重新下载）执行完整重签安装。
 */
export async function refreshAppsOnDevice(params: {
  targetBundleIds?: string[]; // 省略则刷新全部已记录应用
  askChoice: ChoiceAsker;
  onProgress?: (stage: string, pct: number) => void;
  ctrl?: TaskController;
}): Promise<{ refreshedCount: number; fullResignedCount: number; warnings: string[] }> {
  const { targetBundleIds, askChoice, onProgress, ctrl } = params;

  return await withKeepAlive("install", async () => {
    return await withDefaultTunnel(
      async (tunnel) => {
        const shared = await buildSharedContext(tunnel, askChoice, (m) => onProgress?.(m, 0), ctrl);
        const onDeviceSet = new Set(shared.onDeviceIds);

        // 同步剔除用户已在桌面手动卸载的应用
        let allRecords = loadInstalledRecords().filter((r) => onDeviceSet.has(r.bundleId));
        saveInstalledRecords(allRecords);

        const targets = targetBundleIds
          ? allRecords.filter((r) => targetBundleIds.includes(r.bundleId))
          : allRecords;

        if (targets.length === 0) {
          return { refreshedCount: 0, fullResignedCount: 0, warnings: [] };
        }

        const nowSec = Math.floor(Date.now() / 1000);
        // 若开发证书本身剩余不足 7 天（且并非受更早的会员到期限制），询问用户是否换新一年证书并完整重签
        if (
          shared.cert.expires > 0 &&
          shared.cert.expires - nowSec <= 7 * 86400 &&
          (shared.team.free ||
            shared.team.membershipExpires === 0 ||
            shared.team.membershipExpires > shared.cert.expires + 2 * 86400)
        ) {
          const daysLeft = Math.max(0, Math.floor((shared.cert.expires - nowSec) / 86400));
          const optRotate = "换新证书并完整重签（推荐）";
          const optProfileOnly = "暂不换证，仅刷新描述文件";
          const picked = await askChoice(
            "开发证书即将到期",
            `当前签名证书将在 ${daysLeft} 天后到期（${formatUnixDate(shared.cert.expires)}）。仅刷新描述文件无法突破证书本身的到期日；是否立即吊销该临期证书并签发新一年证书，完成完整重签续期（保留应用数据）？`,
            [optRotate, optProfileOnly, "取消"]
          );
          if (!picked || picked === "取消") {
            throw new TaskCancelledError();
          }
          if (picked === optRotate) {
            onProgress?.("正在更换临期开发证书…", 15);
            await shared.portal.revokeCertificate(shared.team.id, shared.cert.serial);
            shared.cert = await obtainDevCertWithUserConsent(
              shared.portal,
              shared.team.id,
              askChoice
            );
          }
        }

        // 规划每个应用可否走 misagent 秒级描述文件续期
        const fastPlans = targets.map((entry) => {
          if (!isSignedWithCurrentCert(entry, shared.cert, shared.team.id)) {
            return { entry, ok: false as const, reason: "签名证书已变更" };
          }
          const neededIds =
            Object.keys(entry.bundleIds).length > 0
              ? Object.values(entry.bundleIds)
              : [entry.bundleId];
          const appIdObjs: PortalAppId[] = [];
          for (const id of neededIds) {
            const found = shared.appIds.find((a) => a.identifier === id);
            if (!found) {
              return { entry, ok: false as const, reason: `App ID (${id}) 已过期释放` };
            }
            appIdObjs.push(found);
          }
          return { entry, ok: true as const, appIdObjs };
        });

        const uniqueAppIds = new Map<string, PortalAppId>();
        for (const p of fastPlans) {
          if (p.ok) {
            for (const a of p.appIdObjs) uniqueAppIds.set(a.id, a);
          }
        }

        const downloadedProfiles = new Map<string, { bytes: Uint8Array; expires: number }>();
        const profileErrors = new Map<string, string>();

        if (uniqueAppIds.size > 0) {
          onProgress?.(`正在从 Apple 获取 ${uniqueAppIds.size} 份最新描述文件…`, 30);
          await Promise.all(
            Array.from(uniqueAppIds.values()).map(async (appIdObj) => {
              try {
                const bytes = await shared.portal.downloadProfile(shared.team.id, appIdObj);
                const pDict = extractProfilePlist(bytes);
                const certsArr = Array.isArray(pDict.DeveloperCertificates)
                  ? pDict.DeveloperCertificates
                  : [];
                const listsCert = certsArr.some(
                  (c) => c instanceof Uint8Array && der.bytesEqual(c, shared.cert.der)
                );
                if (!listsCert) {
                  throw new Error("新描述文件未包含当前签名证书");
                }
                const expires =
                  pDict.ExpirationDate instanceof Date
                    ? Math.floor(pDict.ExpirationDate.getTime() / 1000)
                    : 0;
                downloadedProfiles.set(appIdObj.id, { bytes, expires });
              } catch (e) {
                profileErrors.set(appIdObj.id, e instanceof Error ? e.message : String(e));
              }
            })
          );
        }

        let refreshedCount = 0;
        let fullResignedCount = 0;
        const warnings: string[] = [];
        const needFullResign: InstalledAppRecord[] = [];
        const installedProfileIds = new Set<string>();

        onProgress?.("正在通过 misagent 快速安装续期描述文件…", 60);
        for (const plan of fastPlans) {
          await ctrl?.checkpoint();
          if (!plan.ok) {
            needFullResign.push(plan.entry);
            continue;
          }
          let minExp = Number.MAX_SAFE_INTEGER;
          let failedReason: string | null = null;

          for (const appIdObj of plan.appIdObjs) {
            const prof = downloadedProfiles.get(appIdObj.id);
            if (!prof) {
              failedReason = profileErrors.get(appIdObj.id) ?? "获取描述文件失败";
              break;
            }
            if (!installedProfileIds.has(appIdObj.id)) {
              try {
                await installProvisioningProfile(tunnel, prof.bytes);
                installedProfileIds.add(appIdObj.id);
              } catch (e) {
                failedReason = e instanceof Error ? e.message : String(e);
                break;
              }
            }
            if (prof.expires > 0 && prof.expires < minExp) minExp = prof.expires;
          }

          if (failedReason) {
            needFullResign.push(plan.entry);
          } else {
            const rawProfExp = minExp === Number.MAX_SAFE_INTEGER ? 0 : minExp;
            const expiryCalc = computeEffectiveAppExpiry({
              profileExpires: rawProfExp,
              certExpires: shared.cert.expires,
              membershipExpires: shared.team.membershipExpires,
              teamFree: shared.team.free,
              nowSec,
            });
            if (
              !shared.team.free &&
              expiryCalc.inferredMembershipExpires > 0 &&
              !shared.team.membershipExpires
            ) {
              saveStoreSettings({
                selectedTeamMembershipExpires: expiryCalc.inferredMembershipExpires,
              });
            }
            plan.entry.profileExpires = rawProfExp || undefined;
            plan.entry.certExpires = shared.cert.expires || undefined;
            plan.entry.membershipExpires = expiryCalc.inferredMembershipExpires || undefined;
            plan.entry.expiryLimitedBy = expiryCalc.limitedBy;
            plan.entry.expires = expiryCalc.expires;
            plan.entry.certSerial = shared.cert.serial;
            refreshedCount++;
          }
        }

        if (
          !shared.team.free &&
          shared.team.membershipExpires > 0 &&
          shared.team.membershipExpires <= nowSec
        ) {
          warnings.push(
            `开发者会员到期日 (${formatUnixDate(shared.team.membershipExpires)}) 已过，请确认是否已完成自动续费，以免描述文件被 Apple 置为失效。`
          );
        }

        // 对无法快速刷新的应用，执行完整重签覆盖安装
        for (const entry of needFullResign) {
          await ctrl?.checkpoint();
          try {
            let ipaPath = entry.ipaPath;
            if (!(await isCachedIpaValid(ipaPath))) {
              if (entry.sourceUrl.startsWith("https://") || entry.sourceUrl.startsWith("http://")) {
                ipaPath = await downloadVersionIpa(
                  {
                    source: entry.origin,
                    sourceUrl: "",
                    channel: entry.channel,
                    version: entry.version,
                    date: "",
                    url: entry.sourceUrl,
                    size: 0,
                    sha256: "",
                    minOs: "",
                    notes: "",
                    warning: "",
                  },
                  entry.name,
                  (d, t) =>
                    onProgress?.(
                      `正在重新下载 ${entry.name}…`,
                      t > 0 ? Math.round((d * 100) / t) : 0
                    ),
                  ctrl
                );
                entry.ipaPath = ipaPath;
              } else {
                warnings.push(`「${entry.name}」的本地缓存 IPA 已清理且无远程源地址，请重新导入 IPA 安装。`);
                continue;
              }
            }

            const prepared = await prepareAndSignIpa({
              shared,
              ipaPath,
              options: {
                ...entry.options,
                increasedMemory: entry.options.increasedMemory || entry.increasedMemory,
                customIconFile: entry.customIconFile || entry.options.customIconFile,
              },
              previousIds: { mainId: entry.bundleId, map: entry.bundleIds },
              askChoice,
              onProgress,
              ctrl,
            });
            await installSignedIpaToDevice(tunnel, prepared.signedIpaPath, onProgress, ctrl);
            try {
              if (fs.existsSync(prepared.signedIpaPath)) fs.unlinkSync(prepared.signedIpaPath);
            } catch {
              // ignore
            }
            entry.expires = prepared.expires;
            entry.profileExpires = prepared.profileExpires || undefined;
            entry.certExpires = prepared.certExpires || undefined;
            entry.membershipExpires = prepared.membershipExpires || undefined;
            entry.expiryLimitedBy = prepared.expiryLimitedBy;
            entry.certSerial = prepared.certSerial;
            entry.bundleIds = prepared.bundleIds;
            entry.increasedMemory = prepared.increasedMemory;
            fullResignedCount++;
          } catch (e) {
            if (ctrl?.cancelled || isTaskCancelledError(e)) {
              throw new TaskCancelledError();
            }
            warnings.push(`刷新「${entry.name}」失败: ${e instanceof Error ? e.message : String(e)}`);
          }
        }

        saveInstalledRecords(allRecords);
        onProgress?.("刷新完成", 100);
        return { refreshedCount, fullResignedCount, warnings };
      },
      (m) => onProgress?.(m, 0)
    );
  });
}

/** 查找目录中有新版本可更新的已安装应用。 */
export function findAvailableUpdates(
  installed: readonly InstalledAppRecord[],
  catalog: readonly StoreApp[]
): Array<{ record: InstalledAppRecord; app: StoreApp; latestVersion: StoreVersion }> {
  const out: Array<{ record: InstalledAppRecord; app: StoreApp; latestVersion: StoreVersion }> = [];
  for (const rec of installed) {
    const app =
      catalog.find((a) => rec.storeKey && a.key === rec.storeKey) ??
      catalog.find((a) => a.bundleId === rec.originalId);
    if (!app) continue;
    const sameChannel =
      app.versions.find((v) => v.channel === rec.channel && (!rec.origin || v.source === rec.origin)) ??
      app.versions.find((v) => v.channel === rec.channel);
    const preferredTop = app.versions[0];
    // 若原先安装的是已被上游标记为过时的旧稳定版（如 LiveContainer 3.8.0），自动提示升级至首选 Nightly 通道
    const ver =
      sameChannel && sameChannel.warning.includes("过时") && preferredTop && !preferredTop.warning.includes("过时")
        ? preferredTop
        : (sameChannel ?? preferredTop);
    if (!ver || !ver.version || !rec.version) continue;
    if (ver.version !== rec.version) {
      out.push({ record: rec, app, latestVersion: ver });
    }
  }
  return out;
}

/** 导出当前开发证书到 LiveContainer 以启用其免 JIT 运行模式。 */
export async function sendCurrentCertificateToLiveContainer(
  askChoice: ChoiceAsker
): Promise<{ serial: string }> {
  const { gs, account } = await resumeAppleSession();
  const portal = new DeveloperPortal(gs, account);
  const team = await selectDeveloperTeam(portal, askChoice);
  const cert = await obtainDevCertWithUserConsent(portal, team.id, askChoice);
  const password = generateP12Password();
  const p12 = buildP12(cert.der, cert.key, password, "LocalStore");
  const url = buildLiveContainerCertificateUrl(p12, password);
  await openInLiveContainer(url);

  const records = loadInstalledRecords();
  for (const r of records) {
    if (appTakesLiveContainerCert(r.kind)) {
      r.lcCertSerial = cert.serial;
    }
  }
  saveInstalledRecords(records);
  return { serial: cert.serial };
}

/** 格式化剩余有效期（如 `6 天 21 小时`、`已过期`、`长期有效`）。 */
export function formatRemainingExpiry(expiresUnixSec: number): {
  label: string;
  urgent: boolean;
  expired: boolean;
} {
  if (!expiresUnixSec || expiresUnixSec <= 0) {
    return { label: "长期有效", urgent: false, expired: false };
  }
  const diffSec = expiresUnixSec - Math.floor(Date.now() / 1000);
  if (diffSec <= 0) {
    return { label: "已过期（点击刷新恢复）", urgent: true, expired: true };
  }
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  if (days > 30) {
    return { label: `剩余 ${days} 天`, urgent: false, expired: false };
  }
  if (days >= 1) {
    return { label: `剩余 ${days} 天 ${hours} 小时`, urgent: days < 2, expired: false };
  }
  const mins = Math.max(1, Math.floor((diffSec % 3600) / 60));
  return {
    label: hours > 0 ? `剩余 ${hours} 小时 ${mins} 分` : `剩余 ${mins} 分钟`,
    urgent: true,
    expired: false,
  };
}
