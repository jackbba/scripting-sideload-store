// 基于 Scripting `DeviceServices` + `DeviceTunnel` 的核心设备服务协议实现：
// - `lockdown` (`com.apple.mobile.lockdown.remote.trusted`)：读取本机 UDID、设备名、系统版本、开发者模式状态
// - `installation_proxy` (`com.apple.mobile.installation_proxy.shim.remote`)：安装、列出已装应用、卸载
// - `afc` (`com.apple.afc.shim.remote`)：流式上传已签名 IPA 到 `/PublicStaging` 及安装后自动清理
// - `misagent` (`com.apple.misagent.shim.remote`)：仅更新描述文件完成秒级免重签刷新
// - `house_arrest` (`com.apple.mobile.house_arrest.shim.remote`)：向 SideStore / AltStore / StikDebug 沙盒注入本机配对文件

import * as fs from "node:fs";
import { debugLog } from "../core/debug";
import { exportRemoteOnlyXml, type PairingRecord } from "../core/pairing";
import { asNumber, decodePlist, encodeXmlPlistBytes, isPlistDict, type PlistDict } from "../core/plist";
import type { DeviceTunnel } from "../core/device_tunnel";
import { randomBytes } from "../sign/crypto_pure";
import { toHex, toNodeBuffer } from "../core/bytes";
import { dataPath } from "../store/paths";
import {
  isTaskCancelledError,
  TaskCancelledError,
  type TaskController,
} from "../utils/task_control";

export const LOCKDOWN_SERVICES = [
  "com.apple.mobile.lockdown.remote.trusted",
  "com.apple.mobile.lockdown.remote.untrusted",
] as const;
export const AFC_SERVICE = "com.apple.afc.shim.remote";
export const INSTALL_PROXY_SERVICE = "com.apple.mobile.installation_proxy.shim.remote";
export const MISAGENT_SERVICE = "com.apple.misagent.shim.remote";
export const HOUSE_ARREST_SERVICE = "com.apple.mobile.house_arrest.shim.remote";

export type EcosystemAppKind =
  | ""
  | "sidestore"
  | "altstore"
  | "livecontainer"
  | "livecontainer+sidestore"
  | "stikdebug";

export interface DeviceBasicInfo {
  udid: string;
  deviceName: string;
  productVersion: string;
  buildVersion: string;
  developerMode: boolean | null;
}

export interface DeviceInstalledApp {
  bundleId: string;
  displayName: string;
  version: string;
  buildVersion: string;
  signerIdentity: string;
  profileValidated: boolean;
  getTaskAllow?: boolean;
  isBeta?: boolean;
  path: string;
}

async function resolveFirstAvailableService(
  tunnel: DeviceTunnel,
  candidates: readonly string[]
): Promise<string> {
  const map = await tunnel.listServices(false);
  for (const name of candidates) {
    if (map.has(name)) return name;
  }
  const refreshed = await tunnel.listServices(true);
  for (const name of candidates) {
    if (refreshed.has(name)) return name;
  }
  return candidates[0];
}

function asDict(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array)
    ? (v as Record<string, unknown>)
    : null;
}

function formatInstallError(code: string, detail: string): string {
  if (code.includes("MaxAppLimitReached") || detail.includes("maximum number of installed apps")) {
    return "已达到免费 Apple ID 同时激活 3 个侧载应用的上限。请先卸载一个旧侧载应用，或改用 LiveContainer 容器运行。";
  }
  if (code.includes("ApplicationVerificationFailed")) {
    return `应用签名校验失败 (${detail || code})。请确认本机已开启开发者模式、已在开发者门户登记本机 UDID，且描述文件未过期。`;
  }
  if (code.includes("DeviceNotSupportedByThinning") || code.includes("IncorrectArchitecture")) {
    return `此应用架构与当前设备不兼容 (${detail || code})。`;
  }
  if (code.includes("MismatchedApplicationIdentifierEntitlement")) {
    return `Bundle ID 与原有已安装应用的权限组冲突 (${detail || code})。请先卸载设备上同 Bundle ID 的旧应用后再安装。`;
  }
  return detail ? `安装失败: ${code} — ${detail}` : `安装失败: ${code}`;
}

/** 判断一个设备上已安装的用户应用是否属于开发者证书侧载应用（排除 App Store 应用、TestFlight 内测包与 Scripting 宿主自身）。 */
export function isSideloadedDeviceApp(app: DeviceInstalledApp): boolean {
  if (!app.bundleId) return false;
  const lowerId = app.bundleId.toLowerCase();
  const lowerName = app.displayName.trim().toLowerCase();
  if (
    lowerId.startsWith("com.apple.") ||
    lowerId.startsWith("com.thomfang.scripting") ||
    lowerId.startsWith("fun.scripting") ||
    (lowerName === "scripting" && lowerId.includes("scripting"))
  ) {
    return false;
  }
  // 排除 TestFlight 内测构建（均携带 beta-reports-active 权限）
  if (app.isBeta) {
    return false;
  }
  const signer = app.signerIdentity.trim();
  if (!signer) return false;
  if (
    signer === "Apple iPhone OS Application Signing" ||
    signer === "Software Signing" ||
    signer.startsWith("Apple Mac OS Application Signing")
  ) {
    return false;
  }
  return true;
}

/** 读取本机 UDID、设备名称、iOS 版本与开发者模式开关状态。 */
export async function getDeviceBasicInfo(tunnel: DeviceTunnel): Promise<DeviceBasicInfo> {
  const svcName = await resolveFirstAvailableService(tunnel, LOCKDOWN_SERVICES);
  return await tunnel.withPlistService(svcName, async (svc) => {
    const getVal = async (domain: string | null, key: string | null): Promise<unknown> => {
      const req: Record<string, string> = {
        Label: "LocalStore",
        Request: "GetValue",
      };
      if (domain) req.Domain = domain;
      if (key) req.Key = key;
      await svc.connection.writePlist(req, { format: "xml" });
      const reply = asDict(await svc.connection.readPlist({ timeout: 15_000 }));
      return reply?.Value;
    };

    const all = asDict(await getVal(null, null)) ?? {};
    const devModeRaw = await getVal("com.apple.security.mac.amfi", "DeveloperModeStatus").catch(
      () => undefined
    );

    return {
      udid: typeof all.UniqueDeviceID === "string" ? all.UniqueDeviceID : "",
      deviceName: typeof all.DeviceName === "string" ? all.DeviceName : "iPhone",
      productVersion: typeof all.ProductVersion === "string" ? all.ProductVersion : "",
      buildVersion: typeof all.BuildVersion === "string" ? all.BuildVersion : "",
      developerMode: typeof devModeRaw === "boolean" ? devModeRaw : null,
    };
  });
}

/** 列出设备上所有用户级应用（User Applications）。 */
export async function listInstalledUserApps(
  tunnel: DeviceTunnel
): Promise<DeviceInstalledApp[]> {
  return await tunnel.withPlistService(
    INSTALL_PROXY_SERVICE,
    async (svc) => {
      await svc.connection.writePlist(
        {
          Command: "Browse",
          ClientOptions: {
            ApplicationType: "User",
            ReturnAttributes: [
              "CFBundleIdentifier",
              "CFBundleDisplayName",
              "CFBundleName",
              "CFBundleShortVersionString",
              "CFBundleVersion",
              "SignerIdentity",
              "ProfileValidated",
              "Entitlements",
              "Path",
            ],
          },
        },
        { format: "xml" }
      );

      const out: DeviceInstalledApp[] = [];
      while (true) {
        const reply = asDict(await svc.connection.readPlist({ timeout: 60_000 }));
        if (!reply) break;
        if (reply.Error) {
          throw new Error(`读取已装应用列表失败: ${String(reply.Error)}`);
        }
        if (Array.isArray(reply.CurrentList)) {
          for (const raw of reply.CurrentList) {
            const d = asDict(raw);
            if (!d || typeof d.CFBundleIdentifier !== "string") continue;
            const ent = asDict(d.Entitlements);
            out.push({
              bundleId: d.CFBundleIdentifier,
              displayName:
                (typeof d.CFBundleDisplayName === "string" && d.CFBundleDisplayName) ||
                (typeof d.CFBundleName === "string" && d.CFBundleName) ||
                d.CFBundleIdentifier,
              version:
                typeof d.CFBundleShortVersionString === "string"
                  ? d.CFBundleShortVersionString
                  : "",
              buildVersion: typeof d.CFBundleVersion === "string" ? d.CFBundleVersion : "",
              signerIdentity: typeof d.SignerIdentity === "string" ? d.SignerIdentity : "",
              profileValidated: Boolean(d.ProfileValidated),
              getTaskAllow: Boolean(ent?.["get-task-allow"]),
              isBeta: Boolean(ent?.["beta-reports-active"]),
              path: typeof d.Path === "string" ? d.Path : "",
            });
          }
        }
        if (reply.Status === "Complete") break;
      }
      return out;
    },
    60_000
  );
}

/**
 * 将本地已签名的 IPA 上传至 `/PublicStaging` 并通过 `installation_proxy` 安装。
 * 注意：上传与安装串行分阶段执行，确保同一时刻仅占用 1 条 RSD 连接，且安装结束后必定清理暂存包。
 */
export async function installSignedIpaToDevice(
  tunnel: DeviceTunnel,
  localSignedIpaPath: string,
  onProgress?: (stage: string, percent: number) => void,
  ctrl?: TaskController
): Promise<void> {
  const remotePath = `/PublicStaging/localstore-${toHex(randomBytes(6))}.ipa`;

  const cleanupRemoteStaging = async () => {
    await tunnel
      .withPlistService(AFC_SERVICE, async (svc) => {
        const afc = await svc.connection.openAFC({ timeout: 15_000 });
        try {
          await afc.remove(remotePath).catch(() => undefined);
        } finally {
          await afc.close().catch(() => undefined);
        }
      })
      .catch((e) => debugLog("afc", `cleanup ${remotePath} ignored: ${String(e)}`));
  };

  try {
    // 第一阶段：AFC 原生流式有界内存上传（支持即时取消，以及暂停中断后点击继续自动重传）
    while (true) {
      await ctrl?.checkpoint();
      let pausedMidUpload = false;
      try {
        await tunnel.withPlistService(
          AFC_SERVICE,
          async (svc) => {
            const afc = await svc.connection.openAFC({ timeout: 30_000 });
            let unbindPause: (() => void) | undefined;
            let unbindCancel: (() => void) | undefined;
            try {
              await afc.makeDirectory("/PublicStaging").catch(() => undefined);
              await afc.remove(remotePath).catch(() => undefined);
              await ctrl?.checkpoint();

              const uploadTask = afc.upload({
                localPath: localSignedIpaPath,
                remotePath,
                onProgress: (p: { bytesTransferred: number; totalBytes: number }) => {
                  if (ctrl?.cancelled || ctrl?.paused) return;
                  const pct =
                    p.totalBytes > 0
                      ? Math.min(100, Math.round((p.bytesTransferred * 100) / p.totalBytes))
                      : 0;
                  onProgress?.("正在上传安装包到本机…", pct);
                },
              });

              if (ctrl) {
                unbindPause = ctrl.setPauseHooks({
                  onPause: () => {
                    pausedMidUpload = true;
                    try {
                      uploadTask.cancel();
                    } catch {
                      // ignore
                    }
                  },
                });
                unbindCancel = ctrl.addCancelCleanup(() => {
                  try {
                    uploadTask.cancel();
                  } catch {
                    // ignore
                  }
                });
              }

              await uploadTask.result;
            } finally {
              unbindPause?.();
              unbindCancel?.();
              await afc.close().catch(() => undefined);
            }
          },
          180_000
        );
        break;
      } catch (err) {
        if (ctrl?.cancelled || isTaskCancelledError(err)) {
          throw new TaskCancelledError();
        }
        if (pausedMidUpload || ctrl?.paused) {
          await cleanupRemoteStaging();
          await ctrl?.waitIfPaused();
          onProgress?.("正在恢复上传安装包到本机…", 0);
          continue;
        }
        throw err;
      }
    }

    await ctrl?.checkpoint();

    // 第二阶段：调用 installation_proxy 执行系统安装（installd 系统写入阶段不可挂起暂停）
    ctrl?.setCanPause(false);
    await tunnel.withPlistService(
      INSTALL_PROXY_SERVICE,
      async (svc) => {
        onProgress?.("正在校验签名并安装应用…", 0);
        await svc.connection.writePlist(
          {
            Command: "Install",
            ClientOptions: { PackageType: "Developer" },
            PackagePath: remotePath,
          },
          { format: "xml" }
        );

        const abortWaitPromise = ctrl
          ? new Promise<never>((_, reject) => {
              if (ctrl.cancelled) {
                reject(new TaskCancelledError());
                return;
              }
              const onAbort = () => reject(new TaskCancelledError());
              ctrl.signal.addEventListener("abort", onAbort, { once: true });
            })
          : null;

        while (true) {
          const readPromise = svc.connection.readPlist({ timeout: 300_000 });
          const rawReply = abortWaitPromise
            ? await Promise.race([readPromise, abortWaitPromise])
            : await readPromise;
          const reply = asDict(rawReply);
          if (!reply) {
            throw new Error("installation_proxy 连接提前关闭，未收到 Complete 确认");
          }
          if (reply.Error) {
            const code = String(reply.Error);
            const desc = typeof reply.ErrorDescription === "string" ? reply.ErrorDescription : "";
            throw new Error(formatInstallError(code, desc));
          }
          const status = typeof reply.Status === "string" ? reply.Status : "Installing";
          if (status === "Complete") {
            onProgress?.("安装完成", 100);
            return;
          }
          const pct = asNumber(reply.PercentComplete as any) ?? 0;
          onProgress?.(`正在安装 (${status})…`, pct);
        }
      },
      300_000
    );
  } finally {
    ctrl?.setCanPause(true);
    await cleanupRemoteStaging();
  }
}

/** 从设备卸载指定 Bundle ID 的应用。 */
export async function uninstallAppFromDevice(
  tunnel: DeviceTunnel,
  bundleId: string
): Promise<void> {
  await tunnel.withPlistService(
    INSTALL_PROXY_SERVICE,
    async (svc) => {
      await svc.connection.writePlist(
        {
          Command: "Uninstall",
          ApplicationIdentifier: bundleId,
        },
        { format: "xml" }
      );
      while (true) {
        const reply = asDict(await svc.connection.readPlist({ timeout: 120_000 }));
        if (!reply) break;
        if (reply.Error) {
          throw new Error(`卸载失败: ${String(reply.Error)}`);
        }
        if (reply.Status === "Complete") return;
      }
    },
    120_000
  );
}

/** 通过 `misagent` 直接安装新的 `.mobileprovision` 描述文件（无需重签和重传 IPA 即可续期 7 天）。 */
export async function installProvisioningProfile(
  tunnel: DeviceTunnel,
  profileBytes: Uint8Array
): Promise<void> {
  await tunnel.withPlistService(MISAGENT_SERVICE, async (svc) => {
    await svc.connection.writePlist(
      {
        MessageType: "Install",
        Profile: profileBytes,
        ProfileType: "Provisioning",
      },
      { format: "xml" }
    );
    const reply = asDict(await svc.connection.readPlist({ timeout: 30_000 }));
    const status = reply ? asNumber(reply.Status as any) : undefined;
    if (status !== 0) {
      throw new Error(`设备拒绝安装描述文件 (misagent status=${String(reply?.Status)})`);
    }
  });
}

function parentDirsOf(remotePath: string): string[] {
  const idx = remotePath.lastIndexOf("/");
  if (idx <= 0) return [];
  const parent = remotePath.slice(0, idx);
  const segs = parent.split("/").filter(Boolean);
  const dirs: string[] = [];
  let cur = "";
  for (const s of segs) {
    cur += `/${s}`;
    dirs.push(cur);
  }
  return dirs;
}

/**
 * 通过 `house_arrest` (`VendContainer`) 将本机精简配对记录自动注入支持自刷新的生态应用沙盒：
 * - SideStore：`/Documents/ALTPairingFile.mobiledevicepairing`、`/Documents/PairingFile_RemoteRP.plist` 及偏好设置 `activePairingProtocol = rppairing`
 * - LiveContainer + SideStore：`/Documents/SideStore/Documents/...`
 * - AltStore Classic：`/Documents/ALTPairingFile.plist`
 * - StikDebug：`/Documents/pairingFile.plist`
 */
export async function placePairingFileInAppContainer(
  tunnel: DeviceTunnel,
  installedBundleId: string,
  kind: EcosystemAppKind,
  record: PairingRecord
): Promise<boolean> {
  let remoteFiles: string[] = [];
  let prefsRemotePath: string | null = null;

  switch (kind) {
    case "sidestore":
      remoteFiles = [
        "/Documents/ALTPairingFile.mobiledevicepairing",
        "/Documents/PairingFile_RemoteRP.plist",
      ];
      prefsRemotePath = `/Library/Preferences/${installedBundleId}.plist`;
      break;
    case "livecontainer+sidestore":
      remoteFiles = [
        "/Documents/SideStore/Documents/ALTPairingFile.mobiledevicepairing",
        "/Documents/SideStore/Documents/PairingFile_RemoteRP.plist",
      ];
      prefsRemotePath = "/Documents/SideStore/Library/Preferences/com.SideStore.SideStore.plist";
      break;
    case "altstore":
      remoteFiles = ["/Documents/ALTPairingFile.plist"];
      break;
    case "stikdebug":
      remoteFiles = ["/Documents/pairingFile.plist"];
      break;
    default:
      return false;
  }

  const tmpLocalPairing = dataPath(`tmp-pairing-${toHex(randomBytes(4))}.plist`);
  const tmpLocalPrefs = dataPath(`tmp-prefs-${toHex(randomBytes(4))}.plist`);
  fs.writeFileSync(tmpLocalPairing, exportRemoteOnlyXml(record), "utf8");

  try {
    await tunnel.withPlistService(HOUSE_ARREST_SERVICE, async (svc) => {
      await svc.connection.writePlist(
        {
          Command: "VendContainer",
          Identifier: installedBundleId,
        },
        { format: "xml" }
      );
      const reply = asDict(await svc.connection.readPlist({ timeout: 20_000 }));
      if (reply?.Error) {
        throw new Error(`无法打开 ${installedBundleId} 容器: ${String(reply.Error)}`);
      }

      const afc = await svc.connection.openAFC({ timeout: 20_000 });
      try {
        for (const rFile of remoteFiles) {
          for (const d of parentDirsOf(rFile)) {
            await afc.makeDirectory(d).catch(() => undefined);
          }
          await afc.remove(rFile).catch(() => undefined);
          await afc.upload({ localPath: tmpLocalPairing, remotePath: rFile }).result;
        }

        if (prefsRemotePath) {
          for (const d of parentDirsOf(prefsRemotePath)) {
            await afc.makeDirectory(d).catch(() => undefined);
          }
          let prefsDict: PlistDict = {};
          try {
            if (fs.existsSync(tmpLocalPrefs)) fs.unlinkSync(tmpLocalPrefs);
            await afc.download({ remotePath: prefsRemotePath, localPath: tmpLocalPrefs }).result;
            const rawPrefs = fs.readFileSync(tmpLocalPrefs);
            const parsed = decodePlist(new Uint8Array(rawPrefs.buffer, rawPrefs.byteOffset, rawPrefs.byteLength));
            if (isPlistDict(parsed)) prefsDict = { ...parsed };
          } catch {
            prefsDict = {};
          }
          prefsDict.isPairingReset = false;
          prefsDict.activePairingProtocol = "rppairing";
          fs.writeFileSync(tmpLocalPrefs, toNodeBuffer(encodeXmlPlistBytes(prefsDict, false)));
          await afc.remove(prefsRemotePath).catch(() => undefined);
          await afc.upload({ localPath: tmpLocalPrefs, remotePath: prefsRemotePath }).result;
        }
      } finally {
        await afc.close().catch(() => undefined);
      }
    });
    debugLog("install", `Injected pairing file into ${installedBundleId} (${kind})`);
    return true;
  } finally {
    try {
      if (fs.existsSync(tmpLocalPairing)) fs.unlinkSync(tmpLocalPairing);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tmpLocalPrefs)) fs.unlinkSync(tmpLocalPrefs);
    } catch {
      // ignore
    }
  }
}
