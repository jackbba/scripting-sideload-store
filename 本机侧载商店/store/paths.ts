// 侧载商店本地存储与缓存目录管理：
// - 在 Scripting 环境位于 `FileManager.documentsDirectory + "/LocalStore"`
// - 在 Node 测试环境位于系统临时目录或环境变量覆盖目录
// - 严格区分「清理临时缓存」（释放图标/DDI/残留 signed.ipa，保留已缓存 IPA 与安装记录）与「清理已存 IPA」

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

declare const FileManager:
  | {
      documentsDirectory?: string;
      appGroupDocumentsDirectory?: string;
    }
  | undefined;

let overrideRoot: string | null = null;

export function setTestDataRoot(dir: string | null): void {
  overrideRoot = dir;
}

export function getDataRoot(): string {
  if (overrideRoot) {
    fs.mkdirSync(overrideRoot, { recursive: true });
    return overrideRoot;
  }
  const base =
    typeof FileManager !== "undefined" &&
    FileManager !== null &&
    typeof FileManager.documentsDirectory === "string" &&
    FileManager.documentsDirectory.length > 0
      ? path.join(FileManager.documentsDirectory, "LocalStore")
      : path.join(os.tmpdir(), "scripting-localstore-data");
  fs.mkdirSync(base, { recursive: true });
  return base;
}

export function dataPath(...segments: string[]): string {
  const full = path.join(getDataRoot(), ...segments);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  return full;
}

/**
 * 获取主 App 与快捷指令后台扩展 (`intent.tsx`) 共用的 App Group 存储目录。
 * 仅用于存放非敏感的自动续期到期日摘要快照，供快捷指令在后台 1ms 判断是否需要唤起续期。
 */
export function getSharedAppGroupDataRoot(): string {
  if (overrideRoot) {
    const dir = path.join(overrideRoot, "shared");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  const base =
    typeof FileManager !== "undefined" &&
    FileManager !== null &&
    typeof FileManager.appGroupDocumentsDirectory === "string" &&
    FileManager.appGroupDocumentsDirectory.length > 0
      ? path.join(FileManager.appGroupDocumentsDirectory, "LocalStore")
      : getDataRoot();
  fs.mkdirSync(base, { recursive: true });
  return base;
}

export function sharedDataPath(...segments: string[]): string {
  const full = path.join(getSharedAppGroupDataRoot(), ...segments);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  return full;
}

export function dataDir(subDir: "ipas" | "icons" | "app-icons" | "ddi"): string {
  const dir = path.join(getDataRoot(), subDir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * 兼容 iOS NSFileManager 的覆盖式重命名：
 * Scripting 的 `fs.renameSync` 底层调用 `moveItemAtPath`，目标文件已存在时会抛「已经存在同名项目」，
 * 因此先安全移除旧目标再移动临时文件（失败时回退直接覆写）。
 */
export function replaceFileSync(srcPath: string, destPath: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath)) {
    fs.unlinkSync(destPath);
  }
  fs.renameSync(srcPath, destPath);
}

export function writeJsonFile(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  replaceFileSync(tmp, filePath);
}

export function getDirectorySizeBytes(dirPath: string): number {
  let total = 0;
  try {
    if (!fs.existsSync(dirPath)) return 0;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += getDirectorySizeBytes(full);
      } else if (entry.isFile()) {
        total += fs.statSync(full).size;
      }
    }
  } catch {
    // ignore
  }
  return total;
}

export interface StorageBreakdown {
  tempCacheBytes: number;
  ddiBytes: number;
  storedIpasBytes: number;
}

export function getStorageBreakdown(): StorageBreakdown {
  const iconsBytes = getDirectorySizeBytes(dataDir("icons"));
  const ddiBytes = getDirectorySizeBytes(dataDir("ddi"));
  let signedBytes = 0;
  const signed = dataPath("signed.ipa");
  try {
    if (fs.existsSync(signed)) signedBytes = fs.statSync(signed).size;
  } catch {
    signedBytes = 0;
  }
  const ipasDir = dataDir("ipas");
  let storedIpasBytes = 0;
  let partBytes = 0;
  try {
    for (const f of fs.readdirSync(ipasDir)) {
      const full = path.join(ipasDir, f);
      const sz = fs.statSync(full).size;
      if (f.endsWith(".part")) partBytes += sz;
      else if (f.endsWith(".ipa")) storedIpasBytes += sz;
    }
  } catch {
    // ignore
  }

  return {
    tempCacheBytes: iconsBytes + ddiBytes + signedBytes + partBytes,
    ddiBytes,
    storedIpasBytes,
  };
}

function emptyDirectory(dirPath: string): number {
  let freed = 0;
  try {
    if (!fs.existsSync(dirPath)) return 0;
    for (const name of fs.readdirSync(dirPath)) {
      const full = path.join(dirPath, name);
      try {
        const st = fs.statSync(full);
        if (st.isDirectory()) {
          freed += emptyDirectory(full);
          fs.rmdirSync(full);
        } else {
          freed += st.size;
          fs.unlinkSync(full);
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return freed;
}

/** 清理临时缓存（缩略图、DDI 镜像缓存、残留 signed.ipa 与未完成 .part），保留已下载 IPA 与应用记录。 */
export function clearTemporaryCache(): number {
  let freed = 0;
  freed += emptyDirectory(dataDir("icons"));
  freed += emptyDirectory(dataDir("ddi"));
  const signed = dataPath("signed.ipa");
  try {
    if (fs.existsSync(signed)) {
      freed += fs.statSync(signed).size;
      fs.unlinkSync(signed);
    }
  } catch {
    // ignore
  }
  const ipasDir = dataDir("ipas");
  try {
    for (const name of fs.readdirSync(ipasDir)) {
      if (name.endsWith(".part")) {
        const full = path.join(ipasDir, name);
        freed += fs.statSync(full).size;
        fs.unlinkSync(full);
      }
    }
  } catch {
    // ignore
  }
  return freed;
}

/** 清理本地缓存的全部原始 IPA 安装包（不影响设备上已安装的应用与快速刷新）。 */
export function clearStoredIpas(): number {
  const ipasDir = dataDir("ipas");
  let freed = 0;
  try {
    for (const name of fs.readdirSync(ipasDir)) {
      if (name.endsWith(".ipa") || name.endsWith(".part")) {
        const full = path.join(ipasDir, name);
        freed += fs.statSync(full).size;
        fs.unlinkSync(full);
      }
    }
  } catch {
    // ignore
  }
  return freed;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
