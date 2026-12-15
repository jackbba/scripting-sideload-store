// 脚本版本号、远程版本检测、Scripting 原生导入链接与安全热更新：
// - 绑定独立公开仓库 `dingw110/scripting-sideload-store`（同步托管完整源码、构建包与版本清单）
// - 支持 SHA-256 完整性校验的本机就地热更新，绝不触碰 `Documents/LocalStore` 下的用户账号、证书与配对数据

import * as fs from "node:fs";
import * as path from "node:path";
import { Script } from "scripting";
import { appleHttpRequest } from "../apple/http_apple";
import { readU16LE, readU32LE, toHex, toNodeBuffer } from "../core/bytes";
import { debugLog } from "../core/debug";
import { inflateRaw, sha256 } from "../sign/crypto_pure";
import {
  locateCentralDirectoryFromTail,
  parseCentralDirectoryEntries,
} from "../sign/zip_stream";
import { replaceFileSync } from "../store/paths";

export const STORE_VERSION = "1.3.0";
export const GITHUB_OWNER = "jackbba";
export const GITHUB_REPO = "scripting-sideload-store";
export const GITHUB_REPO_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}`;
export const REMOTE_ZIP_URL = `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/main/dist/LocalSideloadStore.zip`;
export const REMOTE_VERSION_URL = `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/main/dist/version.json`;

export interface RemoteVersionInfo {
  name: string;
  version: string;
  publishedAt: string;
  size: number;
  sha256: string;
  downloadUrl: string;
  releaseUrl: string;
  changelog: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  info: RemoteVersionInfo;
}

export function getCurrentStoreVersion(): string {
  const metaVer = Script.metadata?.version?.trim();
  return metaVer || STORE_VERSION;
}

export function getOneTapImportUrl(zipUrl: string = REMOTE_ZIP_URL): string {
  return `scripting://import_scripts?urls=${encodeURIComponent(JSON.stringify([zipUrl]))}`;
}

function parseSemverParts(v: string): number[] {
  const clean = v.trim().replace(/^[vV]/, "").split("-")[0] ?? "";
  return clean.split(".").map((s) => {
    const n = parseInt(s, 10);
    return Number.isFinite(n) ? n : 0;
  });
}

/** 比较两个语义化版本号：a > b 返回 1，a < b 返回 -1，相等返回 0。 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

async function fetchBytesNoCache(url: string): Promise<Uint8Array> {
  const sep = url.includes("?") ? "&" : "?";
  const targetUrl = `${url}${sep}_t=${Date.now()}`;
  try {
    const resp = await fetch(targetUrl, {
      headers: {
        Accept: "*/*",
        "Cache-Control": "no-cache",
      },
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const ab = await resp.arrayBuffer();
    return new Uint8Array(ab);
  } catch (fetchErr) {
    // 若系统 NSURLSession 因代理重写或特殊协议限制报 NSURLErrorDomain -1002，自动回退纯 TLS 直连
    debugLog("update", `fetch fallback to raw TLS: ${String(fetchErr)}`);
    const rawResp = await appleHttpRequest(targetUrl, {
      method: "GET",
      headers: [
        ["Accept", "*/*"],
        ["Cache-Control", "no-cache"],
      ],
      timeoutMs: 30_000,
    });
    if (rawResp.status < 200 || rawResp.status >= 300) {
      throw new Error(`请求远程版本失败 (HTTP ${rawResp.status})`);
    }
    return rawResp.body;
  }
}

/** 请求 GitHub 分发仓库的 `dist/version.json`，检查是否有新版本可用。 */
export async function checkRemoteScriptUpdate(): Promise<UpdateCheckResult> {
  const currentVersion = getCurrentStoreVersion();
  const rawBytes = await fetchBytesNoCache(REMOTE_VERSION_URL);
  const text = new TextDecoder("utf-8").decode(rawBytes);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error("远程版本清单格式无效");
  }

  const latestVersion = typeof parsed.version === "string" ? parsed.version.trim() : "";
  if (!latestVersion) {
    throw new Error("远程版本清单缺少 version 字段");
  }

  const info: RemoteVersionInfo = {
    name: typeof parsed.name === "string" ? parsed.name : "本机侧载商店",
    version: latestVersion,
    publishedAt: typeof parsed.publishedAt === "string" ? parsed.publishedAt : "",
    size: typeof parsed.size === "number" ? parsed.size : 0,
    sha256: typeof parsed.sha256 === "string" ? parsed.sha256.trim().toLowerCase() : "",
    downloadUrl:
      typeof parsed.downloadUrl === "string" && parsed.downloadUrl.startsWith("https://")
        ? parsed.downloadUrl
        : REMOTE_ZIP_URL,
    releaseUrl:
      typeof parsed.releaseUrl === "string" && parsed.releaseUrl.startsWith("https://")
        ? parsed.releaseUrl
        : GITHUB_REPO_URL,
    changelog: typeof parsed.changelog === "string" ? parsed.changelog.trim() : "",
  };

  const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
  debugLog(
    "update",
    `checked remote=${latestVersion} current=${currentVersion} hasUpdate=${hasUpdate}`
  );
  return {
    currentVersion,
    latestVersion,
    hasUpdate,
    info,
  };
}

/** 下载远程发布压缩包，校验 SHA-256 后安全解包覆盖到 `Script.directory`（保留全部用户侧载与账号数据）。 */
export async function applyRemoteHotUpdate(info: RemoteVersionInfo): Promise<number> {
  const scriptDir = Script.directory;
  if (!scriptDir) {
    throw new Error("无法定位当前脚本安装目录");
  }

  const zipBytes = await fetchBytesNoCache(info.downloadUrl || REMOTE_ZIP_URL);
  if (zipBytes.length < 64) {
    throw new Error("下载的更新包体积异常");
  }

  if (info.sha256) {
    const actualHash = toHex(sha256(zipBytes)).toLowerCase();
    if (actualHash !== info.sha256) {
      throw new Error("更新包 SHA-256 校验不一致，已中止写入");
    }
  }

  const tailStart = Math.max(0, zipBytes.length - 65558);
  const loc = locateCentralDirectoryFromTail(zipBytes.subarray(tailStart));
  if (!loc || loc.kind !== "found") {
    throw new Error("无法解析更新包 ZIP 目录");
  }

  const entries = parseCentralDirectoryEntries(
    zipBytes.subarray(loc.offset, loc.offset + loc.size)
  );
  const entryNames = new Set(entries.map((e) => e.name));
  if (!entryNames.has("script.json") || !entryNames.has("index.tsx")) {
    throw new Error("更新包缺少核心入口文件");
  }

  let updatedFiles = 0;
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const relName = entry.name.replace(/\\/g, "/");
    if (!relName || relName.startsWith("/") || relName.includes("..")) {
      continue;
    }

    const lfhOff = entry.localHeaderOffset;
    if (lfhOff + 30 > zipBytes.length || readU32LE(zipBytes, lfhOff) !== 0x04034b50) {
      throw new Error(`损坏的更新包条目: ${relName}`);
    }
    const nameLen = readU16LE(zipBytes, lfhOff + 26);
    const extraLen = readU16LE(zipBytes, lfhOff + 28);
    const dataStart = lfhOff + 30 + nameLen + extraLen;
    const rawSlice = zipBytes.subarray(dataStart, dataStart + entry.compressedSize);

    let fileBytes: Uint8Array;
    if (entry.method === 0) {
      fileBytes = rawSlice;
    } else if (entry.method === 8) {
      fileBytes = inflateRaw(rawSlice);
    } else {
      throw new Error(`不支持的压缩算法 (${entry.method}): ${relName}`);
    }

    const destPath = path.join(scriptDir, relName);
    const tmpPath = `${destPath}.upd.tmp`;
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(tmpPath, toNodeBuffer(fileBytes));
    replaceFileSync(tmpPath, destPath);
    updatedFiles++;
  }

  debugLog("update", `hot-updated ${updatedFiles} files to v${info.version}`);
  return updatedFiles;
}
