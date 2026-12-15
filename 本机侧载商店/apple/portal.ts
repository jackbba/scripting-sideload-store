// Apple 开发者门户客户端 (developerservices2.apple.com, 协议 QH65B2 / clientId XABBG36SBA)：
// - 列出团队并精准区分免费个人团队 (Free Provisioning) 与付费开发者团队（付费团队绝不套用 3 应用 / 7 天 / 10 App ID 限制）
// - 注册本机 UDID、列出/申请/导入开发证书（满额 7460 时绝不自动吊销，交由用户确认）
// - 管理/复用主应用与扩展 App ID、App Groups 能力、下载描述文件 (.mobileprovision)
// - 通过 v1/bundleIds JSON:API 启用 Increased Memory Limit（免费团队同样可用）

import { fromBase64, fromUtf8 } from "../core/bytes";
import { debugLog } from "../core/debug";
import {
  asNumber,
  decodePlist,
  encodeXmlPlist,
  isPlistDict,
  parsePlistDate,
  type PlistDict,
  type PlistNode,
} from "../core/plist";
import { uuidV4 } from "../sign/crypto_pure";
import * as der from "../sign/der";
import {
  buildCsr,
  encodePkcs1PublicKeyDer,
  loadOrCreateSigningKeyAsync,
  loadSigningKey,
  saveSigningKey,
  type RsaPrivateKey,
} from "../sign/rsa";
import { headersToPairs } from "./anisette";
import type { AppleAccount, GrandSlamClient } from "./gsa";
import { appleHttpRequest } from "./http_apple";

export const MACHINE_NAME = "LocalStore";
/** submitDevelopmentCSR 返回码：团队开发证书槽位已满。绝不可未经用户同意自动撤销！ */
export const CERTS_FULL = 7460;
/** 免费个人团队在 7 天窗口内最多可持有的 App ID 数。 */
export const FREE_APP_IDS_LIMIT = 10;
/** 免费个人团队在单台设备上同时可激活的侧载应用数。 */
export const FREE_ACTIVE_APPS_LIMIT = 3;

export class PortalError extends Error {
  readonly code: number;
  readonly rawMessage: string;

  constructor(code: number, message: string) {
    super(code === 0 ? message : `${message} (Apple code ${code})`);
    this.code = code;
    this.rawMessage = message;
  }
}

export interface DevCert {
  der: Uint8Array;
  key: RsaPrivateKey;
  serial: string;
  machineId: string;
  /** 证书到期时间（Unix 秒，取自门户 expirationDate 或 X.509 notAfter）。 */
  expires: number;
}

export interface CertSummary {
  serial: string;
  name: string;
  expires: number;
  current: boolean;
}

export interface DeveloperTeam {
  id: string;
  name: string;
  kind: string;
  /** true = 免费 Apple ID 个人签名团队；false = 付费 Apple Developer Program / 企业团队（不套免费限制）。 */
  free: boolean;
  /** 付费开发者会员到期时间（Unix 秒）；免费团队或未返回固定到期日时为 0。 */
  membershipExpires: number;
  /** 会员计划名称（如 "Apple Developer Program"）。 */
  membershipName?: string;
}

export interface PortalAppId {
  id: string;
  identifier: string;
  name: string;
  features: PlistDict;
  /** Unix 秒；付费团队通常为 0（不过期）。 */
  expires: number;
}

function strField(d: PlistDict, key: string): string {
  const v = d[key];
  return typeof v === "string" ? v : "";
}

function dictList(d: PlistDict, key: string): PlistDict[] {
  const arr = d[key];
  if (!Array.isArray(arr)) return [];
  return arr.filter(isPlistDict);
}

function dateFieldSeconds(v: PlistNode | undefined): number {
  if (v instanceof Date) {
    const ms = v.getTime();
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  }
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return v > 1e12 ? Math.floor(v / 1000) : v > 1e8 ? Math.floor(v) : 0;
  }
  if (typeof v === "string" && v.trim().length > 0) {
    const ms = parsePlistDate(v).getTime();
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  }
  return 0;
}

const MEMBERSHIP_DATE_KEYS = [
  "dateExpire",
  "expirationDate",
  "expireDate",
  "dateExpires",
  "expiresAt",
  "endDate",
  "membershipExpirationDate",
] as const;

function firstDateSeconds(d: PlistDict, keys: readonly string[]): number {
  for (const k of keys) {
    const sec = dateFieldSeconds(d[k]);
    if (sec > 0) return sec;
  }
  return 0;
}

/** 从 `listTeams` 团队字典中提取付费开发者会员到期时间与计划名（免费团队返回 0）。 */
export function extractTeamMembershipInfo(
  t: PlistDict,
  isFree: boolean
): { membershipExpires: number; membershipName?: string } {
  if (isFree) return { membershipExpires: 0 };

  const memberships = dictList(t, "memberships");
  let bestActiveExp = 0;
  let bestAnyExp = 0;
  let bestName: string | undefined;

  for (const m of memberships) {
    const name = strField(m, "name").trim();
    const status = strField(m, "status").trim().toLowerCase();
    if (name.toLowerCase().includes("free")) continue;
    if (status.includes("neverexpire")) {
      if (!bestName && name) bestName = name;
      continue;
    }
    const exp = firstDateSeconds(m, MEMBERSHIP_DATE_KEYS);
    const isActive = !status || status === "active" || status === "valid";
    if (isActive && exp > bestActiveExp) {
      bestActiveExp = exp;
      if (name) bestName = name;
    }
    if (exp > bestAnyExp) {
      bestAnyExp = exp;
      if (!bestName && name) bestName = name;
    }
  }

  let chosenExp = bestActiveExp > 0 ? bestActiveExp : bestAnyExp;
  if (chosenExp === 0) {
    chosenExp = firstDateSeconds(t, MEMBERSHIP_DATE_KEYS);
  }
  if (chosenExp === 0 && isPlistDict(t.currentTeamMember)) {
    chosenExp = firstDateSeconds(t.currentTeamMember, MEMBERSHIP_DATE_KEYS);
  }

  debugLog(
    "portal",
    `team type=${strField(t, "type")} free=${isFree} memberships=${memberships.length} keys=[${memberships
      .map((m) => Object.keys(m).join(","))
      .join("|")}] membershipExpires=${chosenExp}`
  );

  return { membershipExpires: chosenExp, membershipName: bestName };
}

const BINARY_JSON_KEYS = new Set(["certContent", "encodedProfile", "csrContent"]);

function jsonValueToPlistNode(v: unknown, keyHint = ""): PlistNode {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean" || typeof v === "number") return v;
  if (typeof v === "string") {
    if (BINARY_JSON_KEYS.has(keyHint) && v.length > 0) {
      try {
        return fromBase64(v.replace(/\s+/g, ""));
      } catch {
        return v;
      }
    }
    return v;
  }
  if (Array.isArray(v)) {
    return v.map((item) => jsonValueToPlistNode(item));
  }
  if (typeof v === "object") {
    const out: PlistDict = {};
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (child !== undefined) {
        out[k] = jsonValueToPlistNode(child, k);
      }
    }
    return out;
  }
  return String(v);
}

function sanitizePreview(bytes: Uint8Array, maxChars = 160): string {
  if (bytes.length === 0) return "(空响应体)";
  const decoded = fromUtf8(bytes)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return decoded.length > 0 ? decoded.slice(0, maxChars) : `(${bytes.length} 字节二进制数据)`;
}

export function decodePortalReply(body: Uint8Array): PlistDict {
  if (body.length === 0) {
    throw new Error("empty response body");
  }
  try {
    const node = decodePlist(body);
    if (isPlistDict(node)) return node;
    throw new Error("top-level plist node is not a dict");
  } catch (plistErr) {
    const trimmed = fromUtf8(body).replace(/^\uFEFF/, "").trim();
    if (trimmed.startsWith("{")) {
      const parsedJson = JSON.parse(trimmed) as unknown;
      const converted = jsonValueToPlistNode(parsedJson);
      if (isPlistDict(converted)) return converted;
    }
    throw plistErr;
  }
}

/**
 * 判断团队是否为免费个人团队（对齐 AltSign 团队成员角色规则）：
 * - Company/Organization 或 In-House 必为付费团队
 * - Individual 若有 memberships，仅当唯一 membership 名称含 "free" 时为免费团队
 * - 若 memberships 为空，检查 currentTeamMember.roles：含 TEAM_ADMIN 且不含 FREE 时亦为付费团队
 */
export function isFreeTeamDict(t: PlistDict): boolean {
  const kind = strField(t, "type");
  if (kind === "Company/Organization" || kind === "In-House") {
    return false;
  }
  const names = dictList(t, "memberships")
    .map((m) => strField(m, "name").toLowerCase())
    .filter((n) => n.length > 0);
  if (names.length > 0) {
    return names.length === 1 && names[0].includes("free");
  }
  if (isPlistDict(t.currentTeamMember) && Array.isArray(t.currentTeamMember.roles)) {
    const roles = t.currentTeamMember.roles
      .filter((r): r is string => typeof r === "string")
      .map((r) => r.toUpperCase());
    if (roles.length > 0 && !roles.some((r) => r.includes("FREE")) && roles.includes("TEAM_ADMIN")) {
      return false;
    }
  }
  return true;
}

/** Apple App ID 名称仅接受 ASCII 字母、数字与空格。 */
export function cleanPortalName(name: string): string {
  const cleaned = Array.from(name)
    .map((ch) => (/^[A-Za-z0-9 ]$/.test(ch) ? ch : " "))
    .join("")
    .trim()
    .replace(/\s+/g, " ");
  return cleaned.length === 0 ? "LocalStore App" : cleaned.slice(0, 60);
}

function spkiMatchesKey(spki: Uint8Array, pkcs1Public: Uint8Array): boolean {
  return der.bytesContainsSubslice(spki, pkcs1Public);
}

function parseAppIdDict(d: PlistDict): PortalAppId {
  const expires = dateFieldSeconds(d.expirationDate);
  return {
    id: strField(d, "appIdId"),
    identifier: strField(d, "identifier"),
    name: strField(d, "name"),
    features: isPlistDict(d.features) ? d.features : {},
    expires,
  };
}

function makeDevCert(c: PlistDict, content: Uint8Array, key: RsaPrivateKey): DevCert {
  const s1 = strField(c, "serialNumber");
  const serial = s1.length > 0 ? s1 : strField(c, "serialNum");
  let notAfter = 0;
  try {
    notAfter = der.certInfo(content).notAfter;
  } catch {
    notAfter = 0;
  }
  const parsedExp = dateFieldSeconds(c.expirationDate);
  const expires =
    parsedExp > 0 && notAfter > 0
      ? Math.min(parsedExp, notAfter)
      : parsedExp > 0
        ? parsedExp
        : notAfter;
  return {
    der: content,
    key,
    serial,
    machineId: strField(c, "machineId"),
    expires,
  };
}

export class DeveloperPortal {
  readonly gs: GrandSlamClient;
  readonly account: AppleAccount;

  constructor(gs: GrandSlamClient, account: AppleAccount) {
    this.gs = gs;
    this.account = account;
  }

  private async buildHeaders(): Promise<Array<[string, string]>> {
    const a = await this.gs.portalHeaders().catch((e) => {
      throw new PortalError(0, e instanceof Error ? e.message : String(e));
    });
    return [
      ...this.gs.baseHeaders(false),
      ...headersToPairs(a),
      ["X-Apple-GS-Token", this.account.xcodeToken],
      ["X-Apple-I-Identity-Id", this.account.adsid],
    ];
  }

  async call(endpoint: string, teamId: string | null, body: PlistDict = {}): Promise<PlistDict> {
    const platform = endpoint === "listTeams" ? "" : "ios/";
    const url = `https://developerservices2.apple.com/services/QH65B2/${platform}${endpoint}.action?clientId=XABBG36SBA`;
    const reqBody: PlistDict = {
      ...body,
      clientId: "XABBG36SBA",
      protocolVersion: "QH65B2",
      requestId: uuidV4().toUpperCase(),
      userLocale: ["en_US"],
    };
    if (teamId) {
      reqBody.teamId = teamId;
    }

    const headers = await this.buildHeaders();
    const xmlPayload = encodeXmlPlist(reqBody);

    let resp = await appleHttpRequest(url, {
      method: "POST",
      headers,
      body: xmlPayload,
      timeoutMs: 45_000,
    }).catch((e) => {
      throw new PortalError(0, `连接开发者门户失败: ${e instanceof Error ? e.message : String(e)}`);
    });

    let replyNode: PlistDict | null = null;
    let decodeErrMsg = "";
    try {
      replyNode = decodePortalReply(resp.body);
    } catch (firstErr) {
      decodeErrMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      debugLog(
        "portal",
        `${endpoint} initial decode failed (HTTP ${resp.status}, len=${resp.body.length}, ct=${resp.headers["content-type"] ?? "?"}): ${decodeErrMsg}; retrying via fetch`
      );
      try {
        resp = await appleHttpRequest(url, {
          method: "POST",
          headers,
          body: xmlPayload,
          timeoutMs: 45_000,
          forceFetch: true,
        });
        replyNode = decodePortalReply(resp.body);
      } catch (secondErr) {
        decodeErrMsg = secondErr instanceof Error ? secondErr.message : String(secondErr);
      }
    }

    if (!replyNode) {
      const ct = resp.headers["content-type"] ?? "unknown";
      const preview = sanitizePreview(resp.body, 140);
      debugLog(
        "portal",
        `${endpoint} decode failed HTTP ${resp.status} (${ct}, ${resp.body.length}B, err=${decodeErrMsg}): ${preview}`
      );
      throw new PortalError(
        0,
        `开发者门户返回异常 HTTP ${resp.status} (${ct}, ${resp.body.length}B, ${decodeErrMsg}): ${preview}`
      );
    }

    const code = asNumber(replyNode.resultCode) ?? 0;
    if (code !== 0) {
      const msg =
        (typeof replyNode.userString === "string" && replyNode.userString) ||
        (typeof replyNode.resultString === "string" && replyNode.resultString) ||
        "操作被开发者门户拒绝";
      debugLog("portal", `${endpoint} -> ${code} ${msg}`);
      throw new PortalError(code, msg);
    }
    return replyNode;
  }

  async listTeams(): Promise<DeveloperTeam[]> {
    const r = await this.call("listTeams", null);
    return dictList(r, "teams").map((t) => {
      const free = isFreeTeamDict(t);
      const { membershipExpires, membershipName } = extractTeamMembershipInfo(t, free);
      return {
        id: strField(t, "teamId"),
        name: strField(t, "name"),
        kind: strField(t, "type"),
        free,
        membershipExpires,
        membershipName,
      };
    });
  }

  async ensureDevice(teamId: string, udid: string, deviceName: string): Promise<void> {
    const r = await this.call("listDevices", teamId);
    const norm = (u: string) => u.replace(/-/g, "").toLowerCase();
    const exists = dictList(r, "devices").some((d) => norm(strField(d, "deviceNumber")) === norm(udid));
    if (exists) return;
    await this.call("addDevice", teamId, {
      deviceNumber: udid,
      name: deviceName || "iPhone",
    });
  }

  async certificates(teamId: string): Promise<PlistDict[]> {
    const r = await this.call("listAllDevelopmentCerts", teamId);
    return dictList(r, "certificates");
  }

  async certificateList(teamId: string): Promise<CertSummary[]> {
    const localKey = loadSigningKey();
    const pubPkcs1 = localKey ? encodePkcs1PublicKeyDer(localKey) : null;
    const rawList = await this.certificates(teamId);
    const out: CertSummary[] = rawList.map((c) => {
      const content = c.certContent instanceof Uint8Array ? c.certContent : new Uint8Array(0);
      let info: der.CertInfo | null = null;
      try {
        info = der.certInfo(content);
      } catch {
        info = null;
      }
      const parsedExp = dateFieldSeconds(c.expirationDate);
      const expires = parsedExp > 0 ? parsedExp : (info?.notAfter ?? 0);
      const current = Boolean(info && pubPkcs1 && spkiMatchesKey(info.spki, pubPkcs1));
      const name = strField(c, "machineName") || strField(c, "name") || "未命名证书";
      const serial = strField(c, "serialNumber") || strField(c, "serialNum");
      return { serial, name, expires, current };
    });
    out.sort((a, b) => a.expires - b.expires);
    return out;
  }

  /** 仅在用户明确点击确认后由 UI 调用！内部绝不自动调用。 */
  async revokeCertificate(teamId: string, serialNumber: string): Promise<void> {
    await this.call("revokeDevelopmentCert", teamId, {
      serialNumber,
    });
  }

  /**
   * 复用或申请本机开发证书。
   * 若团队证书槽位已满，抛出 `PortalError(code === CERTS_FULL)`，绝不自动吊销其他工具/设备的证书！
   */
  async ensureDevelopmentCert(teamId: string): Promise<DevCert> {
    const key = await loadOrCreateSigningKeyAsync();
    const pubPkcs1 = encodePkcs1PublicKeyDer(key);
    const nowSec = Math.floor(Date.now() / 1000);
    for (const c of await this.certificates(teamId)) {
      if (c.certContent instanceof Uint8Array) {
        try {
          const info = der.certInfo(c.certContent);
          if (spkiMatchesKey(info.spki, pubPkcs1)) {
            const existing = makeDevCert(c, c.certContent, key);
            // 跳过门户列表中已过期的旧证书，避免签出启动即报错的无效包
            if (existing.expires > 0 && existing.expires <= nowSec + 60) {
              continue;
            }
            return existing;
          }
        } catch {
          // ignore
        }
      }
    }

    const csr = buildCsr(key, MACHINE_NAME);
    const machineId = uuidV4().toUpperCase();
    const submitted = await this.call("submitDevelopmentCSR", teamId, {
      csrContent: csr,
      machineName: MACHINE_NAME,
      machineId,
    });
    const requestId = isPlistDict(submitted.certRequest)
      ? strField(submitted.certRequest, "certRequestId")
      : "";

    for (const c of await this.certificates(teamId)) {
      const content = c.certContent instanceof Uint8Array ? c.certContent : new Uint8Array(0);
      const matchesId = requestId.length > 0 && strField(c, "certificateId") === requestId;
      let matchesKey = false;
      try {
        matchesKey = spkiMatchesKey(der.certInfo(content).spki, pubPkcs1);
      } catch {
        matchesKey = false;
      }
      if (matchesId || matchesKey) {
        const devCert = makeDevCert(c, content, key);
        if (!devCert.machineId) devCert.machineId = machineId;
        return devCert;
      }
    }
    throw new PortalError(0, "Apple 已签发开发证书但尚未出现在列表中，请等待半分钟后重试。");
  }

  /** 导入外部 .p12 中的证书与私钥作为本机签名身份（避免吊销已有证书）。 */
  async adoptCertificate(
    teamId: string,
    certDer: Uint8Array,
    key: RsaPrivateKey
  ): Promise<string> {
    const pubPkcs1 = encodePkcs1PublicKeyDer(key);
    const info = der.certInfo(certDer);
    if (!spkiMatchesKey(info.spki, pubPkcs1)) {
      throw new PortalError(0, ".p12 中的私钥与证书不匹配。");
    }
    const listed = (await this.certificates(teamId)).find(
      (c) => c.certContent instanceof Uint8Array && der.bytesEqual(c.certContent, certDer)
    );
    if (!listed) {
      throw new PortalError(
        0,
        "当前 Apple ID 团队下未找到该证书（可能属于其他账号或已被撤销）。"
      );
    }
    saveSigningKey(key);
    return makeDevCert(listed, certDer, key).serial;
  }

  async listAppIds(teamId: string): Promise<PortalAppId[]> {
    const r = await this.call("listAppIds", teamId);
    return dictList(r, "appIds").map(parseAppIdDict);
  }

  async addAppId(teamId: string, identifier: string, name: string): Promise<PortalAppId> {
    const r = await this.call("addAppId", teamId, {
      identifier,
      name: cleanPortalName(name),
    });
    if (!isPlistDict(r.appId)) {
      throw new PortalError(0, "addAppId 未返回 App ID 字典");
    }
    return parseAppIdDict(r.appId);
  }

  async updateFeatures(
    teamId: string,
    app: PortalAppId,
    features: PlistDict
  ): Promise<PortalAppId> {
    const r = await this.call("updateAppId", teamId, {
      ...features,
      appIdId: app.id,
    });
    return isPlistDict(r.appId) ? parseAppIdDict(r.appId) : app;
  }

  async ensureGroupId(teamId: string, groupIdentifier: string): Promise<string | null> {
    const r = await this.call("listApplicationGroups", teamId);
    const found = dictList(r, "applicationGroupList").find(
      (g) => strField(g, "identifier") === groupIdentifier
    );
    if (found) return strField(found, "applicationGroup");
    try {
      const created = await this.call("addApplicationGroup", teamId, {
        identifier: groupIdentifier,
        name: cleanPortalName(`LocalStore ${groupIdentifier}`),
      });
      if (isPlistDict(created.applicationGroup)) {
        return strField(created.applicationGroup, "applicationGroup");
      }
    } catch (e) {
      debugLog("portal", `cannot create group ${groupIdentifier}: ${String(e)}`);
    }
    return null;
  }

  async assignGroup(teamId: string, app: PortalAppId, portalGroupId: string): Promise<boolean> {
    if (app.features["APG3427HIY"] !== true) {
      try {
        await this.updateFeatures(teamId, app, { APG3427HIY: true });
      } catch {
        return false;
      }
    }
    try {
      await this.call("assignApplicationGroupToAppId", teamId, {
        appIdId: app.id,
        applicationGroups: portalGroupId,
      });
      return true;
    } catch {
      return false;
    }
  }

  async downloadProfile(teamId: string, app: PortalAppId): Promise<Uint8Array> {
    const r = await this.call("downloadTeamProvisioningProfile", teamId, {
      appIdId: app.id,
    });
    const prof = isPlistDict(r.provisioningProfile) ? r.provisioningProfile : null;
    const encoded = prof && prof.encodedProfile instanceof Uint8Array ? prof.encodedProfile : null;
    if (!encoded) {
      throw new PortalError(0, "开发者门户未返回描述文件数据");
    }
    return encoded;
  }

  async addIncreasedMemoryLimit(teamId: string, app: PortalAppId): Promise<void> {
    const body = JSON.stringify({
      data: {
        type: "bundleIds",
        id: app.id,
        attributes: {
          hasExclusiveManagedCapabilities: false,
          teamId,
          bundleType: "bundle",
          identifier: app.identifier,
          seedId: teamId,
          name: app.name,
        },
        relationships: {
          bundleIdCapabilities: {
            data: [
              {
                type: "bundleIdCapabilities",
                attributes: { settings: [], enabled: true },
                relationships: {
                  capability: {
                    data: { id: "INCREASED_MEMORY_LIMIT", type: "capabilities" },
                  },
                },
              },
            ],
          },
        },
      },
    });

    const headers: Array<[string, string]> = (await this.buildHeaders()).filter(
      ([k]) => k.toLowerCase() !== "content-type" && k.toLowerCase() !== "accept"
    );
    headers.push(["Content-Type", "application/vnd.api+json"]);
    headers.push(["Accept", "application/vnd.api+json"]);

    const resp = await appleHttpRequest(
      `https://developerservices2.apple.com/services/v1/bundleIds/${app.id}`,
      {
        method: "PATCH",
        headers,
        body,
      }
    );
    if (resp.status < 200 || resp.status >= 300) {
      throw new PortalError(
        0,
        `Apple 拒绝启用扩展内存上限 (HTTP ${resp.status}): ${resp.text().slice(0, 200)}`
      );
    }
  }
}
