// 设置与诊断页：
// - 原生 iOS「设置」风格分组列表与彩色圆角图标徽章
// - 本机配对与 Apple 账号状态胶囊直达
// - 反射隧道模式配置（`auto` 自动检测外部反射绝不顶掉代理 / `builtIn` 内置反射 / `proxyApp` 仅用外部隧道 / `loopback` 借用回环脚本通道）
// - 存储空间双栏统计与分项安全清理
// - 一键环境与开发者模式自检 + 脱敏日志导出

import {
  Button,
  DisclosureGroup,
  HStack,
  Image,
  List,
  NavigationLink,
  NavigationStack,
  Picker,
  Script,
  Section,
  Spacer,
  Text,
  Toggle,
  useState,
  VStack,
} from "scripting";
import type { AppleAccount } from "../apple/gsa";
import { clearDebugLog, debugLogCount } from "../core/debug";
import type { PairingRecord } from "../core/pairing";
import {
  checkRuntimeApiSupport,
  type TunnelMode,
} from "../core/tunnel_session";
import { getDeviceBasicInfo } from "../device/services";
import { loopbackStatus } from "../device/loopback/client";
import {
  formatRemainingExpiry,
  loadAutoRefreshSnapshot,
  loadStoreSettings,
  saveStoreSettings,
  syncAutoRefreshSnapshot,
  withDefaultTunnel,
  type StoreSettings,
} from "../store/installer";
import { executeSilentAutoRefresh } from "../utils/auto_refresh";
import {
  AUTOREFRESH_SHORTCUT_NAME,
  presentSignedAutoRefreshShortcutImport,
} from "../utils/shortcut_bundle";
import {
  clearStoredIpas,
  clearTemporaryCache,
  formatByteSize,
  getStorageBreakdown,
} from "../store/paths";
import { exportRedactedDebugLog } from "../utils/ui_dialogs";
import {
  applyRemoteHotUpdate,
  checkRemoteScriptUpdate,
  getCurrentStoreVersion,
  getOneTapImportUrl,
  GITHUB_REPO_URL,
  REMOTE_ZIP_URL,
} from "../utils/version";
import { MessageSheet } from "./MessageSheet";
import { SettingsConnection } from "./SettingsConnection";
import {
  BentoMetricTile,
  InlineFeedbackBar,
  MiniTaskCapsule,
  SettingsIconBadge,
  StatusPill,
  type ActiveTaskState,
} from "./ui_kit";

interface SettingsPageProps {
  pairing: PairingRecord | null;
  account: AppleAccount | null;
  activeTask?: ActiveTaskState | null;
  onTapActiveTask?: () => void;
  onTogglePauseTask?: () => void;
  onCancelTask?: () => void;
  onOpenPairing: () => void;
  onOpenAccount: () => void;
  onCloseScript?: () => void;
}

const TUNNEL_SOURCE_OPTIONS: ReadonlyArray<{
  id: TunnelMode;
  label: string;
  detail: string;
  systemImage: string;
}> = [
  {
    id: "auto",
    label: "自动识别（推荐）",
    detail: "优先探测代理工具回环是否已通——已通则绝不碰 VPN 开关；未通才回退内置隧道；本机没有原生开发者接口时自动改走「回环」借道。",
    systemImage: "sparkles",
  },
  {
    id: "loopback",
    label: "回环脚本借道",
    detail: "借用「回环」脚本已经配对好的隧道访问设备服务（一次性本机通道）。适合本机 Scripting 没有原生开发者接口的情况。",
    systemImage: "arrow.triangle.branch",
  },
  {
    id: "proxyApp",
    label: "代理工具提供",
    detail: "由 Loon / Surge / Egern 一类把对端地址配成回环地址，脚本不碰 VPN 开关。",
    systemImage: "app.connected.to.app.below.fill",
  },
  {
    id: "builtIn",
    label: "Scripting 自身",
    detail: "用 Scripting 的 VPN 建回环隧道。会顶掉正在运行的代理工具。",
    systemImage: "network.badge.shield.half.filled",
  },
];

export function SettingsPage({
  pairing,
  account,
  activeTask,
  onTapActiveTask,
  onTogglePauseTask,
  onCancelTask,
  onOpenPairing,
  onOpenAccount,
  onCloseScript,
}: SettingsPageProps) {
  const [settings, setSettings] = useState<StoreSettings>(() => loadStoreSettings());
  const [tunnelSourceOpen, setTunnelSourceOpen] = useState(false);
  const [breakdown, setBreakdown] = useState(() => getStorageBreakdown());
  const [diagMessage, setDiagMessage] = useState<string | null>(null);
  const [busyDiag, setBusyDiag] = useState(false);
  const [busyAutoTest, setBusyAutoTest] = useState(false);
  const [autoSnap, setAutoSnap] = useState(() => syncAutoRefreshSnapshot());
  const [busyUpdate, setBusyUpdate] = useState(false);
  const [latestRemoteVer, setLatestRemoteVer] = useState<string | null>(null);
  const [hasRemoteUpdate, setHasRemoteUpdate] = useState(false);
  const [tip, setTip] = useState("");
  const [tipErr, setTipErr] = useState(false);

  const currentVersion = getCurrentStoreVersion();
  const liveSettings = loadStoreSettings();
  const teamMembHint =
    account &&
    liveSettings.selectedTeamFree === false &&
    liveSettings.selectedTeamMembershipExpires &&
    liveSettings.selectedTeamMembershipExpires > 0
      ? ` · 会员${formatRemainingExpiry(liveSettings.selectedTeamMembershipExpires).label}`
      : "";
  const apiSupport = checkRuntimeApiSupport();

  async function handleCheckScriptUpdate() {
    if (busyUpdate) return;
    setBusyUpdate(true);
    try {
      const res = await checkRemoteScriptUpdate();
      setLatestRemoteVer(res.latestVersion);
      setHasRemoteUpdate(res.hasUpdate);
      if (!res.hasUpdate) {
        setTipErr(false);
        setTip(`当前已是最新版本 v${res.currentVersion}（已开启每小时自动更新）`);
        return;
      }

      const changelogBlock = res.info.changelog
        ? `\n\n更新内容：\n${res.info.changelog}`
        : "";
      const confirmUpdate = await Dialog.confirm({
        title: `发现新版本 v${res.latestVersion}`,
        message: `当前版本 v${res.currentVersion}${changelogBlock}`,
        confirmLabel: "立即更新",
        cancelLabel: "稍后",
      });

      if (confirmUpdate) {
        setTipErr(false);
        setTip(`正在下载并校验 v${res.latestVersion} 更新包…`);
        await applyRemoteHotUpdate(res.info);
        setHasRemoteUpdate(false);
        setTip(`已更新至 v${res.latestVersion}，重开脚本即生效`);
        const reopenNow = await Dialog.confirm({
          title: `已升级至 v${res.latestVersion}`,
          message: "新版本脚本文件已校验写入完成（账号、证书与配对数据完整保留）。是否立即关闭当前页面，重新打开以加载新版本？",
          confirmLabel: "关闭并重开",
          cancelLabel: "稍后",
        });
        if (reopenNow && onCloseScript) {
          onCloseScript();
        }
      }
    } catch (err) {
      setTipErr(true);
      setTip(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyUpdate(false);
    }
  }

  async function handleShareRemoteLink() {
    const idx = await Dialog.actionSheet({
      title: "远程获取与开源仓库",
      message: "源码与最新版本已同步托管于 GitHub，新设备可通过链接直接远程导入并自动保持最新。",
      cancelButton: true,
      actions: [
        { label: "复制 Scripting 一键导入链接 (scripting://)" },
        { label: "复制远程安装包直链 (https://)" },
        { label: "打开 GitHub 开源仓库" },
      ],
    });
    if (idx === 0) {
      Pasteboard.setString(getOneTapImportUrl());
      setTipErr(false);
      setTip("已复制 Scripting 一键导入链接到剪贴板");
    } else if (idx === 1) {
      Pasteboard.setString(REMOTE_ZIP_URL);
      setTipErr(false);
      setTip("已复制远程安装包直链（可在 Scripting 从 URL 导入）");
    } else if (idx === 2) {
      await Safari.openURL(GITHUB_REPO_URL);
    }
  }

  function updateSetting(patch: Partial<StoreSettings>) {
    const next = saveStoreSettings(patch);
    setSettings(next);
    setAutoSnap(loadAutoRefreshSnapshot());
  }

  async function handleInstallShortcutNow() {
    try {
      const targetApp = await presentSignedAutoRefreshShortcutImport();
      if (targetApp) {
        setTipErr(false);
        setTip(
          `已唤起导入「${AUTOREFRESH_SHORTCUT_NAME}」：添加后点一下指令内蓝色的「脚本」选中「本机侧载商店」，再去底部「自动化」绑定无线局域网即可`
        );
      }
    } catch (err) {
      setTipErr(true);
      setTip(`唤起快捷指令导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleOpenAutomationGuide() {
    const runSingleUrl = Script.createRunSingleURLScheme(Script.name || "本机侧载商店", {
      action: "auto_refresh",
    });
    const idx = await Dialog.actionSheet({
      title: "绑定自动化触发与测试",
      message:
        `导入「${AUTOREFRESH_SHORTCUT_NAME}」后（内置局域网 IPv4 检测 + Scripting 原生后台运行脚本动作），请完成以下两步：\n\n` +
        `1. 在快捷指令里点开「${AUTOREFRESH_SHORTCUT_NAME}」，点一下「运行脚本」里的蓝色「脚本」槽位，选中「本机侧载商店」\n` +
        `2. 切到底部「自动化」→ 右上角「+」→ 选「无线局域网」（任意网络 · 立即运行）或「特定时间」→ 选中「${AUTOREFRESH_SHORTCUT_NAME}」完成！`,
      cancelButton: true,
      actions: [
        { label: "打开「快捷指令」App 去选脚本与绑自动化" },
        { label: "立即模拟测试一次强制自动续期" },
        { label: "复制调用 URL Scheme（备用）" },
      ],
    });
    if (idx === 0) {
      await Safari.openURL("shortcuts://");
    } else if (idx === 1) {
      if (busyAutoTest) return;
      setBusyAutoTest(true);
      setTipErr(false);
      setTip("正在模拟快捷指令执行自动续期…");
      try {
        const res = await executeSilentAutoRefresh({ force: true, notifyOnSuccess: true });
        setAutoSnap(loadAutoRefreshSnapshot());
        setTipErr(!res.ok);
        setTip(res.message);
      } finally {
        setBusyAutoTest(false);
      }
    } else if (idx === 2) {
      Pasteboard.setString(runSingleUrl);
      setTipErr(false);
      setTip("已复制自动续期 URL Scheme 到剪贴板");
    }
  }

  async function handleRunDiagnostics() {
    setBusyDiag(true);
    try {
      const lines: string[] = ["本机环境与通道诊断报告"];
      const loopbackUsable =
        settings.tunnelMode === "loopback" ||
        (settings.tunnelMode === "auto" && !apiSupport.supported);
      lines.push(
        `1. 原生开发者接口：${
          apiSupport.supported
            ? "完整支持"
            : `缺少 ${apiSupport.missing.join(", ")}${
                loopbackUsable ? "（将自动改用「回环」借道）" : "（当前通道来源无法使用）"
              }`
        }`
      );

      // 回环脚本的状态：借道模式下配对与隧道都在回环手里。
      let loopbackText = "未响应（请确认「回环」脚本已安装并可运行）";
      try {
        const state = await loopbackStatus(8000);
        const engineText = state.engine ? ` · 引擎 ${state.engine}` : "";
        const tunnelText =
          state.status === "tunnel_open"
            ? " · 隧道已开"
            : state.status === "paired"
              ? " · 已配对（隧道未开，续签时会自动打开）"
              : "";
        loopbackText = `${state.status}${engineText}${tunnelText}`;
      } catch {
        // 回环不可达时保持默认文案
      }
      lines.push(`2. 回环脚本：${loopbackText}`);
      lines.push(
        `3. 本机配对记录：${
          pairing
            ? `已加载 (${pairing.identifier})`
            : loopbackUsable
              ? "未配对（借道模式下配对在「回环」脚本内，不影响续签）"
              : "未配对"
        }`
      );
      lines.push(`4. Apple ID 会话：${account ? `已登录 (${account.email})` : "未登录"}`);
      const sourceLabel =
        TUNNEL_SOURCE_OPTIONS.find((o) => o.id === settings.tunnelMode)?.label ?? settings.tunnelMode;
      lines.push(`5. 隧道来源：${sourceLabel}（对端地址 ${settings.reflectHost}）`);

      // 直接试一次真实通道：auto 模式会在缺原生接口时自动改走回环。
      const canProbe =
        settings.tunnelMode === "loopback" ||
        settings.tunnelMode === "auto" ||
        (apiSupport.supported && Boolean(pairing));
      if (canProbe) {
        const info = await withDefaultTunnel(async (tunnel) => {
          const services = await tunnel.listServices(false);
          const basic = await getDeviceBasicInfo(tunnel);
          return {
            source: tunnel.source,
            serviceCount: services.size,
            basic,
          };
        });
        lines.push(
          `6. 设备通道：已建立（来源 ${
            info.source === "loopback" ? "回环借道" : info.source
          }，共 ${info.serviceCount} 项设备服务）`
        );
        lines.push(
          `7. 设备机型版本：${info.basic.deviceName} · iOS ${info.basic.productVersion} (${info.basic.buildVersion})`
        );
        lines.push(
          `8. 开发者模式状态：${
            info.basic.developerMode === true
              ? "已开启"
              : info.basic.developerMode === false
                ? "未开启（请前往系统设置开启后再安装）"
                : "未知"
          }`
        );
      } else {
        lines.push("6. 设备通道：未检测（当前通道来源需要原生开发者接口与本机配对记录）");
      }
      setDiagMessage(lines.join("\n"));
    } catch (err) {
      setDiagMessage(
        `通道自检未通过\n${err instanceof Error ? err.message : String(err)}\n\n` +
          "排查建议：\n• 确认「回环」脚本已配对，并处于 rsd-sdk / WASM / Python 后端（原生 RSD 后端不外借通道）\n• 确认设备已连接 Wi‑Fi（蜂窝移动网络无法建立无线调试连接）\n• 确认已开启「设置 → 隐私与安全性 → 开发者模式」\n• 若使用外部代理软件反射，请确认已配置 10.7.0.1 回环映射"
      );
    } finally {
      setBusyDiag(false);
    }
  }

  return (
    <NavigationStack>
      <List
        navigationTitle="设置"
        listStyle="insetGroup"
        safeAreaInset={
          activeTask
            ? {
                bottom: {
                  content: (
                    <VStack padding={{ horizontal: 16, bottom: 8 }}>
                      <MiniTaskCapsule
                        task={activeTask}
                        onTap={onTapActiveTask}
                        onTogglePause={onTogglePauseTask}
                        onCancel={onCancelTask}
                      />
                    </VStack>
                  ),
                },
              }
            : undefined
        }
        toolbar={
          onCloseScript
            ? {
                cancellationAction: <Button title="关闭" action={onCloseScript} />,
              }
            : undefined
        }
        sheet={{
          isPresented: diagMessage !== null,
          onChanged: (open: boolean) => {
            if (!open) setDiagMessage(null);
          },
          content: diagMessage ? (
            <MessageSheet
              tone={diagMessage.startsWith("通道自检未通过") ? "warning" : "info"}
              message={diagMessage}
              onDismiss={() => setDiagMessage(null)}
            />
          ) : (
            <VStack />
          ),
        }}
      >
        {!apiSupport.supported ? (
          <Section header={<Text>运行环境提示</Text>}>
            <InlineFeedbackBar
              message={
                settings.tunnelMode === "loopback" ||
                settings.tunnelMode === "auto"
                  ? `当前 Scripting 缺少原生开发者接口（${apiSupport.missing.join(
                      "、"
                    )}），将自动借用「回环」脚本的通道访问设备。若续签失败，请确认「回环」已配对且处于 rsd-sdk / WASM / Python 后端。`
                  : `当前环境缺少开发者接口：${apiSupport.missing.join(
                      "、"
                    )}。当前通道来源需要原生接口，请改用「自动识别」或「回环脚本借道」。`
              }
              isError={settings.tunnelMode !== "loopback" && settings.tunnelMode !== "auto"}
            />
          </Section>
        ) : null}

        {tip ? (
          <Section>
            <InlineFeedbackBar message={tip} isError={tipErr} />
          </Section>
        ) : null}

        <Section header={<Text>连接与开发者身份</Text>}>
          <Button action={onOpenPairing}>
            <HStack spacing={12} padding={{ vertical: 3 }}>
              <SettingsIconBadge
                systemName="link"
                tint={pairing ? "systemGreen" : "systemOrange"}
                size={30}
              />
              <VStack alignment="leading" spacing={2}>
                <Text font="subheadline" fontWeight="medium" foregroundStyle="label">
                  本机配对管理
                </Text>
                <Text font="caption2" foregroundStyle="secondaryLabel">
                  {pairing ? pairing.deviceName || "RemotePairing 已配置" : "点击完成配对或复用已配对"}
                </Text>
              </VStack>
              <Spacer />
              <StatusPill
                label={pairing ? "已配对" : "未配对"}
                tone={pairing ? "success" : "warning"}
              />
              <Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" />
            </HStack>
          </Button>

          <Button action={onOpenAccount}>
            <HStack spacing={12} padding={{ vertical: 3 }}>
              <SettingsIconBadge
                systemName="person.fill"
                tint={account ? "systemBlue" : "systemOrange"}
                size={30}
              />
              <VStack alignment="leading" spacing={2}>
                <Text font="subheadline" fontWeight="medium" foregroundStyle="label">
                  Apple 账号与开发证书
                </Text>
                <Text font="caption2" foregroundStyle="secondaryLabel" lineLimit={1}>
                  {account
                    ? liveSettings.selectedTeamName
                      ? `${account.email} · ${liveSettings.selectedTeamName}${teamMembHint}`
                      : `${account.email}${teamMembHint}`
                    : "免费个人 Apple ID 即可登录签名"}
                </Text>
              </VStack>
              <Spacer />
              <StatusPill
                label={
                  !account
                    ? "未登录"
                    : settings.selectedTeamFree === false
                      ? "付费团队"
                      : "已登录"
                }
                tone={
                  !account
                    ? "warning"
                    : settings.selectedTeamFree === false
                      ? "success"
                      : "accent"
                }
              />
              <Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" />
            </HStack>
          </Button>
        </Section>

        <Section
          header={<Text>连接</Text>}
          footer={
            <Text font="caption2" foregroundStyle="tertiaryLabel">
              安装与续期需经过系统的本机开发者通道，该通道只听本机地址，因此需要一条把流量在设备内部闭合的回环隧道。iOS 同时只允许一条 VPN 生效：用 Scripting 自身会顶掉正在跑的代理工具；常驻代理可在「连接设置」复制现成回环模块。
            </Text>
          }
        >
          <DisclosureGroup
            label={
              <HStack frame={{ maxWidth: "infinity" }} spacing={10}>
                <SettingsIconBadge systemName="network" tint="systemBlue" size={28} />
                <Text foregroundStyle="label">隧道来源</Text>
                <Spacer />
                <Text font="caption" foregroundStyle="secondaryLabel">
                  {TUNNEL_SOURCE_OPTIONS.find((o) => o.id === settings.tunnelMode)?.label ?? ""}
                </Text>
              </HStack>
            }
            isExpanded={tunnelSourceOpen}
            onChanged={(value: boolean) => setTunnelSourceOpen(value)}
          >
            {TUNNEL_SOURCE_OPTIONS.map((opt) => (
              <Button
                key={opt.id}
                buttonStyle="borderless"
                action={() => updateSetting({ tunnelMode: opt.id })}
              >
                <HStack frame={{ maxWidth: "infinity" }} spacing={10} alignment="top" padding={{ vertical: 2 }}>
                  <Image
                    systemName={opt.systemImage}
                    foregroundStyle={settings.tunnelMode === opt.id ? "systemBlue" : "secondaryLabel"}
                    frame={{ width: 22 }}
                  />
                  <VStack alignment="leading" spacing={2}>
                    <Text foregroundStyle="label">{opt.label}</Text>
                    <Text font="caption2" foregroundStyle="secondaryLabel">
                      {opt.detail}
                    </Text>
                  </VStack>
                  <Spacer />
                  {settings.tunnelMode === opt.id ? (
                    <Image systemName="checkmark" foregroundStyle="systemBlue" font="body" />
                  ) : null}
                </HStack>
              </Button>
            ))}
          </DisclosureGroup>

          <NavigationLink
            destination={
              <SettingsConnection
                currentHost={settings.reflectHost}
                onUpdateHost={(host) => updateSetting({ reflectHost: host })}
              />
            }
          >
            <HStack frame={{ maxWidth: "infinity" }} spacing={10}>
              <SettingsIconBadge systemName="point.3.connected.trianglepath.dotted" tint="systemTeal" size={28} />
              <Text foregroundStyle="label">连接设置</Text>
              <Spacer />
              <Text font="caption" foregroundStyle="secondaryLabel">
                {settings.reflectHost}
              </Text>
            </HStack>
          </NavigationLink>
        </Section>

        <Section header={<Text>默认重签名偏好</Text>}>
          <HStack spacing={10}>
            <SettingsIconBadge systemName="puzzlepiece.extension.fill" tint="systemOrange" size={28} />
            <Toggle
              title={
                settings.selectedTeamFree === false
                  ? "默认移除应用扩展（精简包体）"
                  : "默认移除应用扩展（省 App ID）"
              }
              value={settings.defaultRemoveExtensions}
              onChanged={(v) => updateSetting({ defaultRemoveExtensions: v })}
            />
          </HStack>
          <HStack spacing={10}>
            <SettingsIconBadge systemName="memorychip.fill" tint="systemIndigo" size={28} />
            <Toggle
              title="默认开启扩展内存上限"
              value={settings.defaultIncreasedMemory}
              onChanged={(v) => updateSetting({ defaultIncreasedMemory: v })}
            />
          </HStack>
          <HStack spacing={10}>
            <SettingsIconBadge systemName="arrow.triangle.branch" tint="systemGreen" size={28} />
            <Toggle
              title="扩展优先复用空闲子 App ID"
              value={settings.reuseExtensionAppIds}
              onChanged={(v) => updateSetting({ reuseExtensionAppIds: v })}
            />
          </HStack>
        </Section>

        <Section
          header={<Text>自动续期与快捷指令自动化</Text>}
          footer={
            <Text font="caption2" foregroundStyle="tertiaryLabel">
              {autoSnap.lastResultSummary
                ? `最近自动续期记录：${autoSnap.lastResultSummary}`
                : "配合系统「快捷指令 → 自动化」（连接 Wi‑Fi 或每日定时触发），平时未到期后台 1ms 静默跳过，临近到期自动续满 7 天。"}
            </Text>
          }
        >
          <HStack spacing={10}>
            <SettingsIconBadge systemName="clock.arrow.2.circlepath" tint="systemGreen" size={28} />
            <Toggle
              title="允许快捷指令自动续期"
              value={settings.autoRefreshEnabled}
              onChanged={(v) => updateSetting({ autoRefreshEnabled: v })}
            />
          </HStack>

          <HStack spacing={10}>
            <SettingsIconBadge systemName="calendar.badge.clock" tint="systemOrange" size={28} />
            <Picker
              title="触发续期条件"
              value={String(settings.autoRefreshThresholdDays)}
              onChanged={(val: string) =>
                updateSetting({ autoRefreshThresholdDays: parseInt(val, 10) || 3 })
              }
            >
              <Text tag="2">剩余 ≤ 2 天时续期</Text>
              <Text tag="3">剩余 ≤ 3 天时续期（推荐）</Text>
              <Text tag="4">剩余 ≤ 4 天时续期</Text>
              <Text tag="5">剩余 ≤ 5 天时续期</Text>
            </Picker>
          </HStack>

          <Button action={() => void handleInstallShortcutNow()}>
            <HStack spacing={12} padding={{ vertical: 2 }}>
              <SettingsIconBadge systemName="plus.app.fill" tint="systemBlue" size={28} />
              <VStack alignment="leading" spacing={2}>
                <Text font="subheadline" fontWeight="semibold" foregroundStyle="systemBlue">
                  一键跳转添加「{AUTOREFRESH_SHORTCUT_NAME}」
                </Text>
                <Text font="caption2" foregroundStyle="secondaryLabel">
                  含局域网检测 + Scripting 原生后台运行动作（导入后选定本脚本即可）
                </Text>
              </VStack>
              <Spacer />
              <Image systemName="arrow.up.forward.app.fill" font="caption" foregroundStyle="systemBlue" />
            </HStack>
          </Button>

          <Button
            disabled={busyAutoTest}
            action={() => void handleOpenAutomationGuide()}
          >
            <HStack spacing={12}>
              <SettingsIconBadge systemName="bolt.badge.clock.fill" tint="systemIndigo" size={28} />
              <Text foregroundStyle="label">
                {busyAutoTest ? "正在执行自动续期测试…" : "绑定自动化步骤与立即测试"}
              </Text>
              <Spacer />
              <Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" />
            </HStack>
          </Button>
        </Section>

        <Section
          header={<Text>存储与缓存空间</Text>}
          footer={
            <Text font="caption2" foregroundStyle="tertiaryLabel">
              「清理临时缓存」仅释放图标缩略图、DDI 开发者镜像与残留临时包；「清理已缓存 IPA」会删除本地保留的原始安装包（不影响已装应用及秒级续期）。
            </Text>
          }
        >
          <HStack spacing={10} padding={{ vertical: 4 }}>
            <BentoMetricTile
              title="临时与镜像缓存"
              value={formatByteSize(breakdown.tempCacheBytes)}
              subtitle="安全释放"
              systemName="sparkles"
              tone="teal"
            />
            <BentoMetricTile
              title="已缓存原始 IPA"
              value={formatByteSize(breakdown.storedIpasBytes)}
              subtitle="重签免重下"
              systemName="doc.zipper"
              tone="indigo"
            />
          </HStack>

          <Button
            action={() => {
              const freed = clearTemporaryCache();
              setBreakdown(getStorageBreakdown());
              setTipErr(false);
              setTip(`已清理临时缓存 (${formatByteSize(freed)})`);
            }}
          >
            <HStack spacing={12}>
              <SettingsIconBadge systemName="paintbrush.fill" tint="systemTeal" size={28} />
              <Text foregroundStyle="label">清理临时与 DDI 镜像缓存</Text>
            </HStack>
          </Button>

          <Button
            role="destructive"
            action={() => {
              void (async () => {
                const ok = await Dialog.confirm({
                  title: "清理已缓存 IPA",
                  message: "确定删除本地保留的所有原始 IPA 安装包吗？",
                  confirmLabel: "删除",
                  cancelLabel: "取消",
                });
                if (!ok) return;
                const freed = clearStoredIpas();
                setBreakdown(getStorageBreakdown());
                setTipErr(false);
                setTip(`已清理原始 IPA (${formatByteSize(freed)})`);
              })();
            }}
          >
            <HStack spacing={12}>
              <SettingsIconBadge systemName="trash.fill" tint="systemRed" size={28} />
              <Text foregroundStyle="systemRed">清理已缓存的原始 IPA</Text>
            </HStack>
          </Button>
        </Section>

        <Section header={<Text>通道自检与日志</Text>}>
          <Button
            disabled={busyDiag}
            action={() => void handleRunDiagnostics()}
          >
            <HStack spacing={12}>
              <SettingsIconBadge systemName="stethoscope" tint="systemBlue" size={28} />
              <Text foregroundStyle="label">
                {busyDiag ? "正在检测本机通道…" : "一键连接与开发者模式自检"}
              </Text>
            </HStack>
          </Button>

          <Button
            action={() => {
              void exportRedactedDebugLog().then((msg) => {
                setTipErr(false);
                setTip(msg);
              });
            }}
          >
            <HStack spacing={12}>
              <SettingsIconBadge systemName="doc.text.magnifyingglass" tint="systemIndigo" size={28} />
              <Text foregroundStyle="label">导出脱敏运行日志</Text>
              <Spacer />
              <StatusPill label={`${debugLogCount()} 条`} tone="neutral" />
            </HStack>
          </Button>

          <Button
            action={() => {
              clearDebugLog();
              setTipErr(false);
              setTip("已清空内存日志");
            }}
          >
            <HStack spacing={12}>
              <SettingsIconBadge systemName="xmark.bin.fill" tint="systemGray" size={28} />
              <Text foregroundStyle="label">清空内存运行日志</Text>
            </HStack>
          </Button>
        </Section>

        <Section
          header={<Text>关于与版本更新</Text>}
          footer={
            <Text font="caption2" foregroundStyle="secondaryLabel">
              已绑定 GitHub 远程自动更新通道（每小时静默同步）；更新脚本不会影响已登录的 Apple ID、开发证书、配对文件与本地缓存 IPA。
            </Text>
          }
        >
          <Button
            action={() => {
              const infoLine = `本机侧载商店 v${currentVersion} · ${Device.systemName} ${Device.systemVersion} · ${Device.model}`;
              Pasteboard.setString(infoLine);
              setTipErr(false);
              setTip(`已复制版本信息：v${currentVersion}`);
            }}
          >
            <HStack spacing={12} padding={{ vertical: 2 }}>
              <SettingsIconBadge systemName="bag.fill" tint="systemBlue" size={28} />
              <VStack alignment="leading" spacing={2}>
                <Text font="subheadline" fontWeight="medium" foregroundStyle="label">
                  本机侧载商店
                </Text>
                <Text font="caption2" foregroundStyle="secondaryLabel">
                  {Device.systemName} {Device.systemVersion} · {Device.model}
                </Text>
              </VStack>
              <Spacer />
              <StatusPill label={`v${currentVersion}`} tone="accent" />
            </HStack>
          </Button>

          <Button
            disabled={busyUpdate}
            action={() => void handleCheckScriptUpdate()}
          >
            <HStack spacing={12}>
              <SettingsIconBadge
                systemName="arrow.triangle.2.circlepath"
                tint={hasRemoteUpdate ? "systemOrange" : "systemGreen"}
                size={28}
              />
              <Text foregroundStyle="label">
                {busyUpdate ? "正在检查 GitHub 远程版本…" : "检查脚本更新"}
              </Text>
              <Spacer />
              {hasRemoteUpdate && latestRemoteVer ? (
                <StatusPill label={`可升 v${latestRemoteVer}`} tone="warning" />
              ) : latestRemoteVer ? (
                <StatusPill label="最新" tone="success" />
              ) : null}
              <Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" />
            </HStack>
          </Button>

          <Button action={() => void handleShareRemoteLink()}>
            <HStack spacing={12}>
              <SettingsIconBadge systemName="link.badge.plus" tint="systemPurple" size={28} />
              <Text foregroundStyle="label">获取远程安装链接与仓库</Text>
              <Spacer />
              <Image systemName="square.and.arrow.up" font="caption" foregroundStyle="tertiaryLabel" />
            </HStack>
          </Button>
        </Section>
      </List>
    </NavigationStack>
  );
}
