// 我的应用页（My Apps）：
// - 顶部三栏 Bento 概览磁贴（已侧载数 / 最短剩余有效期 / 可用更新）
// - 未完成断点一键免重签续装横幅
// - 单应用支持点击弹出完整菜单，同时支持原生左滑快捷操作（续期 / 开启 JIT / 卸载）
// - 团队 App ID 配额可视化进度条与释放时间明细

import {
  Button,
  ContentUnavailableView,
  HStack,
  Image,
  List,
  NavigationStack,
  ProgressView,
  Section,
  Spacer,
  Text,
  useState,
  VStack,
} from "scripting";
import { resumeAppleSession } from "../apple/gsa";
import {
  DeveloperPortal,
  FREE_APP_IDS_LIMIT,
  type DeveloperTeam,
  type PortalAppId,
} from "../apple/portal";
import { loadPairing } from "../core/pairing";
import { enableAppJit } from "../device/jit";
import {
  placePairingFileInAppContainer,
  uninstallAppFromDevice,
  type DeviceInstalledApp,
} from "../device/services";
import type { StoreApp } from "../store/catalog";
import {
  appReadsPairingFile,
  appTakesLiveContainerCert,
  clearInstallCheckpoint,
  detectEcosystemAppKind,
  findAvailableUpdates,
  formatRemainingExpiry,
  installStoreOrLocalApp,
  loadInstalledRecords,
  openInstalledAppOnDevice,
  reconcileInstalledAppsWithDevice,
  refreshAppsOnDevice,
  resumeInterruptedInstall,
  saveInstalledRecords,
  selectDeveloperTeam,
  sendCurrentCertificateToLiveContainer,
  withDefaultTunnel,
  type InstallCheckpoint,
  type InstalledAppRecord,
} from "../store/installer";
import type { TaskController } from "../utils/task_control";
import { askUserChoice } from "../utils/ui_dialogs";
import {
  AppIconView,
  BentoMetricTile,
  formatVersionTag,
  SettingsIconBadge,
  StatusPill,
  StoreGetPill,
  TaskProgressBanner,
  TONE_PALETTE,
  type ActiveTaskMeta,
  type ActiveTaskState,
  type SemanticTone,
} from "./ui_kit";

interface MyAppsPageProps {
  installed: InstalledAppRecord[];
  discoveredApps: DeviceInstalledApp[];
  checkpoint: InstallCheckpoint | null;
  catalog: StoreApp[];
  activeTask: ActiveTaskState | null;
  onTogglePauseTask?: () => void;
  onCancelTask?: () => void;
  onRunTask: (
    work: (report: (stage: string, pct: number) => void, ctrl: TaskController) => Promise<void>,
    meta?: ActiveTaskMeta
  ) => Promise<void>;
  onInstalledChanged: () => void;
}

function formatSignerBadge(signer: string): string {
  const isDist = /^(Apple|iPhone)\s+Distribution:/i.test(signer);
  const cleaned = signer
    .replace(/^(Apple|iPhone)\s+(Development|Developer|Distribution):\s*/i, "")
    .replace(/\s*\([A-Z0-9]{10}\)\s*$/, "")
    .trim();
  if (!cleaned) return isDist ? "企业/分发签名" : "开发者签名";
  const prefix = isDist ? "企业 · " : "";
  const full = `${prefix}${cleaned}`;
  return full.length > 20 ? `${full.slice(0, 19)}…` : full;
}

export function MyAppsPage({
  installed,
  discoveredApps,
  checkpoint,
  catalog,
  activeTask,
  onTogglePauseTask,
  onCancelTask,
  onRunTask,
  onInstalledChanged,
}: MyAppsPageProps) {
  const [appIds, setAppIds] = useState<PortalAppId[] | null>(null);
  const [teamInfo, setTeamInfo] = useState<DeveloperTeam | null>(null);
  const [loadingPortalIds, setLoadingPortalIds] = useState(false);

  const updates = findAvailableUpdates(installed, catalog);

  // 计算最短剩余到期时间与受限来源用于顶部概览磁贴
  const earliestInfo = (() => {
    const timed = installed.filter((r) => r.expires > 0);
    if (timed.length === 0) return null;
    const minRec = timed.reduce((acc, cur) => (cur.expires < acc.expires ? cur : acc), timed[0]);
    return {
      record: minRec,
      formatted: formatRemainingExpiry(minRec.expires),
    };
  })();
  const earliestExpiry = earliestInfo?.formatted ?? null;
  const earliestSubtitle = !earliestInfo
    ? "安装后显示"
    : earliestInfo.record.expiryLimitedBy === "membership"
      ? "随会员到期"
      : earliestInfo.record.expiryLimitedBy === "cert"
        ? "随证书到期"
        : "免重签续期";

  function handleRefreshAll() {
    void onRunTask(
      async (report, ctrl) => {
        const res = await refreshAppsOnDevice({
          askChoice: askUserChoice,
          onProgress: report,
          ctrl,
        });
        onInstalledChanged();
        const summary = [
          res.refreshedCount > 0 ? `秒级续期 ${res.refreshedCount} 个应用` : "",
          res.fullResignedCount > 0 ? `完整重签续期 ${res.fullResignedCount} 个应用` : "",
          ...res.warnings,
        ]
          .filter(Boolean)
          .join("\n");
        await Dialog.alert({
          title: "续期完成",
          message: summary || "所有应用均已是最新有效状态。",
        });
      },
      { appName: "全部侧载应用", mode: "refresh" }
    );
  }

  function handleSyncWithDevice() {
    void onRunTask(
      async (report) => {
        report("正在连接本机同步已装应用列表…", 30);
        const res = await reconcileInstalledAppsWithDevice();
        onInstalledChanged();
        if (res.autoCompletedApp) {
          await Dialog.alert({
            title: "已自动对账完成",
            message: `检测到「${res.autoCompletedApp}」已在本机安装成功，已更新记录。`,
          });
        }
      },
      { appName: "本机安装列表对账", mode: "utility" }
    );
  }

  function handleResumeCheckpoint() {
    void onRunTask(
      async (report, ctrl) => {
        const rec = await resumeInterruptedInstall(report, ctrl);
        onInstalledChanged();
        await Dialog.alert({
          title: "续装完成",
          message: `「${rec.name}」已从已签名断点直接完成安装！`,
        });
      },
      {
        appName: checkpoint?.appName || "断点续装",
        iconUrl: checkpoint?.pendingRecord.iconUrl,
        mode: "install",
      }
    );
  }

  function runSingleRefresh(rec: InstalledAppRecord) {
    void onRunTask(
      async (report, ctrl) => {
        const res = await refreshAppsOnDevice({
          targetBundleIds: [rec.bundleId],
          askChoice: askUserChoice,
          onProgress: report,
          ctrl,
        });
        onInstalledChanged();
        if (res.warnings.length > 0) {
          await Dialog.alert({ title: "续期提示", message: res.warnings.join("\n") });
        }
      },
      { appName: rec.name, iconUrl: rec.iconUrl, mode: "refresh" }
    );
  }

  function runSingleJit(rec: InstalledAppRecord) {
    void onRunTask(
      async (report) => {
        const msg = await withDefaultTunnel(
          async (tunnel) =>
            await enableAppJit(tunnel, rec.bundleId, rec.name, (m) => report(m, 50)),
          (m) => report(m, 20)
        );
        await Dialog.alert({ title: "JIT 已激活", message: msg });
      },
      { appName: rec.name, iconUrl: rec.iconUrl, mode: "utility" }
    );
  }

  async function confirmAndUninstall(rec: InstalledAppRecord) {
    const ok = await Dialog.confirm({
      title: `卸载 ${rec.name}`,
      message: `确定从本机彻底卸载「${rec.name}」及其沙盒数据吗？`,
      confirmLabel: "卸载",
      cancelLabel: "取消",
    });
    if (!ok) return;
    void onRunTask(
      async (report) => {
        report(`正在卸载 ${rec.name}…`, 50);
        try {
          await withDefaultTunnel(async (tunnel) => {
            await uninstallAppFromDevice(tunnel, rec.bundleId);
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // 若应用此前已在系统桌面被手动删除，直接放行并清理本地残留记录
          if (!/not\s+found|not\s+installed|does\s+not\s+exist|ApplicationNotInstalled/i.test(msg)) {
            throw err;
          }
        }
        const next = loadInstalledRecords().filter((r) => r.bundleId !== rec.bundleId);
        saveInstalledRecords(next);
        onInstalledChanged();
      },
      { appName: rec.name, iconUrl: rec.iconUrl, mode: "utility" }
    );
  }

  function resolveCatalogIcon(bundleId: string): string | undefined {
    const lower = bundleId.toLowerCase();
    const matched = catalog.find((c) => {
      const cb = c.bundleId.toLowerCase();
      return lower === cb || lower.startsWith(`${cb}.`);
    });
    return matched?.icon || undefined;
  }

  function runOpenApp(bundleId: string) {
    void openInstalledAppOnDevice(bundleId).catch((err) => {
      void Dialog.alert({
        title: "无法启动应用",
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async function handleAppMenu(rec: InstalledAppRecord) {
    const actions: Array<{ id: string; label: string; destructive?: boolean }> = [
      { id: "open", label: "直接打开应用" },
      { id: "refresh", label: "立即续期此应用" },
      { id: "jit", label: "开启 JIT 并启动应用" },
    ];
    if (appTakesLiveContainerCert(rec.kind)) {
      actions.push({ id: "lc_cert", label: "发送签名证书到 LiveContainer（免 JIT）" });
      if (rec.lcCertSerial !== rec.certSerial) {
        actions.push({ id: "lc_cert_mark_done", label: "我已在 LiveContainer 导入证书（关闭提醒）" });
      }
    }
    if (appReadsPairingFile(rec.kind)) {
      actions.push({ id: "pairing", label: "重新写入本机配对文件" });
    }
    actions.push({ id: "uninstall", label: "从本机卸载此应用", destructive: true });

    const idx = await Dialog.actionSheet({
      title: `${rec.name} (${rec.version})`,
      message: rec.bundleId,
      cancelButton: true,
      actions: actions.map((a) => ({ label: a.label, destructive: a.destructive })),
    });
    if (idx === null || idx < 0 || idx >= actions.length) return;
    const chosen = actions[idx].id;

    if (chosen === "open") {
      runOpenApp(rec.bundleId);
      return;
    }
    if (chosen === "refresh") {
      runSingleRefresh(rec);
      return;
    }
    if (chosen === "jit") {
      runSingleJit(rec);
      return;
    }
    if (chosen === "lc_cert_mark_done") {
      const next = loadInstalledRecords().map((r) =>
        r.bundleId === rec.bundleId
          ? { ...r, lcCertSerial: r.certSerial || "manual" }
          : r
      );
      saveInstalledRecords(next);
      onInstalledChanged();
      return;
    }
    if (chosen === "lc_cert") {
      void onRunTask(
        async (report) => {
          report("正在导出证书并唤起 LiveContainer…", 50);
          await sendCurrentCertificateToLiveContainer(askUserChoice);
          onInstalledChanged();
        },
        { appName: rec.name, iconUrl: rec.iconUrl, mode: "utility" }
      );
      return;
    }
    if (chosen === "pairing") {
      void onRunTask(
        async (report) => {
          const pairing = loadPairing();
          if (!pairing) throw new Error("尚未保存本机配对记录");
          report("正在向应用沙盒写入配对文件…", 50);
          await withDefaultTunnel(async (tunnel) => {
            await placePairingFileInAppContainer(tunnel, rec.bundleId, rec.kind, pairing);
          });
          await Dialog.alert({
            title: "写入成功",
            message: `已将本机配对文件写入「${rec.name}」容器。`,
          });
        },
        { appName: rec.name, iconUrl: rec.iconUrl, mode: "utility" }
      );
      return;
    }
    if (chosen === "uninstall") {
      await confirmAndUninstall(rec);
    }
  }

  async function handleDiscoveredAppMenu(devApp: DeviceInstalledApp) {
    const ecoKind = detectEcosystemAppKind(devApp.bundleId, false);
    const iconUrl = resolveCatalogIcon(devApp.bundleId);
    const canJit = devApp.getTaskAllow !== false;
    const actions: Array<{ id: string; label: string; destructive?: boolean }> = [
      { id: "open", label: "直接打开应用" },
    ];
    if (canJit) {
      actions.push({ id: "jit", label: "开启 JIT 并启动应用" });
    }
    if (appTakesLiveContainerCert(ecoKind)) {
      actions.push({ id: "lc_cert", label: "发送签名证书到 LiveContainer（免 JIT）" });
    }
    if (appReadsPairingFile(ecoKind)) {
      actions.push({ id: "pairing", label: "向容器写入本机配对文件" });
    }
    actions.push({ id: "uninstall", label: "从本机卸载此应用", destructive: true });

    const idx = await Dialog.actionSheet({
      title: `${devApp.displayName}${devApp.version ? ` (${devApp.version})` : ""}`,
      message: devApp.bundleId,
      cancelButton: true,
      actions: actions.map((a) => ({ label: a.label, destructive: a.destructive })),
    });
    if (idx === null || idx < 0 || idx >= actions.length) return;
    const chosen = actions[idx].id;

    if (chosen === "open") {
      runOpenApp(devApp.bundleId);
      return;
    }
    if (chosen === "jit") {
      void onRunTask(
        async (report) => {
          const msg = await withDefaultTunnel(
            async (tunnel) =>
              await enableAppJit(tunnel, devApp.bundleId, devApp.displayName, (m) => report(m, 50)),
            (m) => report(m, 20)
          );
          await Dialog.alert({ title: "JIT 已激活", message: msg });
        },
        { appName: devApp.displayName, iconUrl, mode: "utility" }
      );
      return;
    }
    if (chosen === "lc_cert") {
      void onRunTask(
        async (report) => {
          report("正在导出证书并唤起 LiveContainer…", 50);
          await sendCurrentCertificateToLiveContainer(askUserChoice);
          onInstalledChanged();
        },
        { appName: devApp.displayName, iconUrl, mode: "utility" }
      );
      return;
    }
    if (chosen === "pairing") {
      void onRunTask(
        async (report) => {
          const pairing = loadPairing();
          if (!pairing) throw new Error("尚未保存本机配对记录");
          report("正在向应用沙盒写入配对文件…", 50);
          await withDefaultTunnel(async (tunnel) => {
            await placePairingFileInAppContainer(tunnel, devApp.bundleId, ecoKind, pairing);
          });
          await Dialog.alert({
            title: "写入成功",
            message: `已将本机配对文件写入「${devApp.displayName}」容器。`,
          });
        },
        { appName: devApp.displayName, iconUrl, mode: "utility" }
      );
      return;
    }
    if (chosen === "uninstall") {
      const ok = await Dialog.confirm({
        title: `卸载 ${devApp.displayName}`,
        message: `确定从本机彻底卸载「${devApp.displayName}」及其沙盒数据吗？`,
        confirmLabel: "卸载",
        cancelLabel: "取消",
      });
      if (!ok) return;
      void onRunTask(
        async (report) => {
          report(`正在卸载 ${devApp.displayName}…`, 50);
          await withDefaultTunnel(async (tunnel) => {
            await uninstallAppFromDevice(tunnel, devApp.bundleId);
          });
          await reconcileInstalledAppsWithDevice();
          onInstalledChanged();
        },
        { appName: devApp.displayName, iconUrl, mode: "utility" }
      );
    }
  }

  async function handleLoadTeamAppIds() {
    setLoadingPortalIds(true);
    try {
      const { gs, account } = await resumeAppleSession();
      const portal = new DeveloperPortal(gs, account);
      const team = await selectDeveloperTeam(portal, askUserChoice);
      const ids = await portal.listAppIds(team.id);
      setTeamInfo(team);
      setAppIds(ids);
    } catch (err) {
      await Dialog.alert({
        title: "读取 App ID 失败",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setLoadingPortalIds(false);
    }
  }

  const expiryTone: SemanticTone = !earliestExpiry
    ? "neutral"
    : earliestExpiry.expired
      ? "danger"
      : earliestExpiry.urgent
        ? "warning"
        : "success";

  const totalSideloaded = installed.length + discoveredApps.length;
  const sideloadedSubtitle =
    installed.length > 0 && discoveredApps.length > 0
      ? `托管 ${installed.length} · 外部 ${discoveredApps.length}`
      : discoveredApps.length > 0
        ? `本机识别 ${discoveredApps.length} 个`
        : installed.length > 0
          ? "本机激活中"
          : "暂无记录";

  return (
    <NavigationStack>
      <List
        navigationTitle="我的应用"
        listStyle="insetGroup"
        refreshable={async () => {
          handleSyncWithDevice();
        }}
        toolbar={{
          primaryAction: (
            <HStack spacing={14}>
              <Button action={handleSyncWithDevice} accessibilityLabel="与本机应用列表对账">
                <Image systemName="arrow.triangle.2.circlepath" />
              </Button>
              <Button
                title="全部续期"
                disabled={installed.length === 0 || Boolean(activeTask)}
                action={handleRefreshAll}
              />
            </HStack>
          ),
        }}
      >
        {activeTask ? (
          <Section
            listRowInsets={{ top: 4, bottom: 8, leading: 0, trailing: 0 }}
            listRowBackground={<VStack />}
          >
            <TaskProgressBanner
              task={activeTask}
              onTogglePause={onTogglePauseTask}
              onCancel={onCancelTask}
            />
          </Section>
        ) : null}

        <Section
          listRowInsets={{ top: 4, bottom: 4, leading: 0, trailing: 0 }}
          listRowBackground={<VStack />}
        >
          <HStack spacing={10}>
            <BentoMetricTile
              title="已侧载"
              value={`${totalSideloaded}`}
              subtitle={sideloadedSubtitle}
              systemName="app.badge.checkmark.fill"
              tone="accent"
            />
            <BentoMetricTile
              title="最快到期"
              value={earliestExpiry ? earliestExpiry.label.replace(/^剩余\s*/, "") : "—"}
              subtitle={earliestSubtitle}
              systemName="clock.badge.checkmark.fill"
              tone={expiryTone}
            />
            <BentoMetricTile
              title="可用更新"
              value={`${updates.length}`}
              subtitle={updates.length > 0 ? "可一键升级" : "均为最新"}
              systemName="arrow.up.circle.fill"
              tone={updates.length > 0 ? "indigo" : "neutral"}
            />
          </HStack>
        </Section>

        {checkpoint ? (
          <Section header={<Text>中断任务恢复</Text>}>
            <VStack alignment="leading" spacing={10} padding={{ vertical: 4 }}>
              <HStack spacing={10}>
                <SettingsIconBadge systemName="bolt.horizontal.fill" tint="systemOrange" size={32} />
                <VStack alignment="leading" spacing={2}>
                  <Text font="subheadline" fontWeight="bold">
                    {checkpoint.appName} ({checkpoint.pendingRecord.version})
                  </Text>
                  <Text font="caption" foregroundStyle="secondaryLabel">
                    重签名已完成，可直接继续上传安装，无需重下或重签
                  </Text>
                </VStack>
              </HStack>
              <HStack spacing={10}>
                <Button
                  action={handleResumeCheckpoint}
                  buttonStyle="plain"
                  frame={{ maxWidth: "infinity" }}
                >
                  <Text
                    font="caption"
                    fontWeight="bold"
                    foregroundStyle="white"
                    padding={{ vertical: 9 }}
                    frame={{ maxWidth: "infinity" }}
                    multilineTextAlignment="center"
                    background={{
                      style: "systemBlue",
                      shape: { type: "rect", cornerRadius: 10, style: "continuous" },
                    }}
                  >
                    继续上传安装
                  </Text>
                </Button>
                <Button
                  action={() => {
                    clearInstallCheckpoint();
                    onInstalledChanged();
                  }}
                  buttonStyle="plain"
                >
                  <Text
                    font="caption"
                    fontWeight="semibold"
                    foregroundStyle="systemRed"
                    padding={{ horizontal: 16, vertical: 9 }}
                    background={{
                      style: TONE_PALETTE.danger.softBg,
                      shape: { type: "rect", cornerRadius: 10, style: "continuous" },
                    }}
                  >
                    忽略
                  </Text>
                </Button>
              </HStack>
            </VStack>
          </Section>
        ) : null}

        {updates.length > 0 ? (
          <Section header={<Text>可用版本更新 ({updates.length})</Text>}>
            {updates.map(({ record, app, latestVersion }) => (
              <HStack key={record.bundleId} spacing={12} padding={{ vertical: 4 }}>
                <AppIconView iconUrl={record.iconUrl || app.icon} name={record.name} size={46} />
                <VStack alignment="leading" spacing={3}>
                  <Text font="subheadline" fontWeight="semibold">
                    {record.name}
                  </Text>
                  <HStack spacing={6}>
                    <StatusPill label={`${record.version} → ${latestVersion.version}`} tone="indigo" />
                  </HStack>
                </VStack>
                <Spacer />
                <Button
                  buttonStyle="plain"
                  action={() => {
                    void onRunTask(
                      async (report, ctrl) => {
                        await installStoreOrLocalApp({
                          app,
                          version: latestVersion,
                          options: {
                            ...record.options,
                            increasedMemory:
                              record.options.increasedMemory || record.increasedMemory,
                            customIconFile: record.customIconFile || record.options.customIconFile,
                          },
                          existingRecord: record,
                          askChoice: askUserChoice,
                          onProgress: report,
                          ctrl,
                        });
                        onInstalledChanged();
                      },
                      {
                        appName: record.name,
                        iconUrl: record.iconUrl || app.icon,
                        mode: "install",
                      }
                    );
                  }}
                >
                  <StoreGetPill label="更新" prominent tone="accent" />
                </Button>
              </HStack>
            ))}
          </Section>
        ) : null}

        <Section
          header={<Text>本商店托管应用 ({installed.length})</Text>}
          footer={
            installed.length > 0 ? (
              <Text font="caption2" foregroundStyle="tertiaryLabel">
                点击应用打开完整操作菜单，右滑可直接启动，左滑快捷执行续期、开启 JIT 与卸载。
              </Text>
            ) : undefined
          }
        >
          {installed.length === 0 ? (
            discoveredApps.length > 0 ? (
              <HStack spacing={12} padding={{ vertical: 6 }}>
                <SettingsIconBadge systemName="sparkles.rectangle.stack.fill" tint="systemBlue" size={32} />
                <VStack alignment="leading" spacing={3}>
                  <Text font="subheadline" fontWeight="semibold" foregroundStyle="label">
                    暂无由本商店直接签装的记录
                  </Text>
                  <Text font="caption2" foregroundStyle="secondaryLabel">
                    下方已自动识别本机其他开发者证书签名的侧载应用，支持直接启动、开启 JIT、注入配对与卸载；通过本商店签装的应用还将额外支持秒级续期与版本检查。
                  </Text>
                </VStack>
              </HStack>
            ) : (
              <ContentUnavailableView
                title="暂无已侧载应用"
                systemImage="square.stack.3d.up.slash"
                description="前往「探索商店」即可挑选精选应用或导入本地 IPA 签名安装"
              />
            )
          ) : (
            installed.map((rec) => {
              const exp = formatRemainingExpiry(rec.expires);
              const expTone: SemanticTone = exp.expired
                ? "danger"
                : exp.urgent
                  ? "warning"
                  : "success";
              const expIcon = exp.expired
                ? "exclamationmark.triangle.fill"
                : exp.urgent
                  ? "clock.badge.exclamationmark.fill"
                  : "checkmark.seal.fill";

              return (
                <Button
                  key={rec.bundleId}
                  buttonStyle="plain"
                  action={() => void handleAppMenu(rec)}
                  leadingSwipeActions={{
                    allowsFullSwipe: true,
                    actions: [
                      <Button
                        key="open"
                        title="打开"
                        systemImage="arrow.up.forward.app.fill"
                        tint="systemTeal"
                        action={() => runOpenApp(rec.bundleId)}
                      />,
                    ],
                  }}
                  trailingSwipeActions={{
                    allowsFullSwipe: false,
                    actions: [
                      <Button
                        key="del"
                        title="卸载"
                        systemImage="trash"
                        role="destructive"
                        action={() => void confirmAndUninstall(rec)}
                      />,
                      <Button
                        key="jit"
                        title="JIT"
                        systemImage="bolt.fill"
                        action={() => runSingleJit(rec)}
                      />,
                      <Button
                        key="ref"
                        title="续期"
                        systemImage="arrow.clockwise"
                        action={() => runSingleRefresh(rec)}
                      />,
                    ],
                  }}
                >
                  <HStack spacing={12} padding={{ vertical: 5 }}>
                    <AppIconView iconUrl={rec.iconUrl} name={rec.name} size={48} />
                    <VStack alignment="leading" spacing={4}>
                      <HStack spacing={6}>
                        <Text font="subheadline" fontWeight="semibold" foregroundStyle="label" lineLimit={1}>
                          {rec.name}
                        </Text>
                        {rec.increasedMemory ? (
                          <StatusPill label="扩展内存" systemImage="memorychip" tone="indigo" />
                        ) : null}
                      </HStack>
                      <Text
                        font="caption2"
                        fontDesign="monospaced"
                        foregroundStyle="secondaryLabel"
                        lineLimit={1}
                      >
                        {formatVersionTag(rec.version)} · {rec.bundleId}
                      </Text>
                      <HStack spacing={6}>
                        <StatusPill label={exp.label} systemImage={expIcon} tone={expTone} />
                        {!rec.teamFree && rec.expiryLimitedBy === "membership" ? (
                          <StatusPill label="随会员到期" systemImage="calendar.badge.clock" tone="teal" />
                        ) : rec.expiryLimitedBy === "cert" ? (
                          <StatusPill label="随证书到期" systemImage="checkmark.seal" tone="warning" />
                        ) : null}
                        {appTakesLiveContainerCert(rec.kind) && rec.lcCertSerial !== rec.certSerial ? (
                          <StatusPill label="待导入免JIT证书" systemImage="key.fill" tone="warning" />
                        ) : null}
                        {rec.channel ? (
                          <StatusPill label={rec.channel} tone="neutral" />
                        ) : null}
                      </HStack>
                    </VStack>
                    <Spacer />
                    <Image
                      systemName="ellipsis.circle.fill"
                      foregroundStyle="tertiaryLabel"
                      font="title3"
                    />
                  </HStack>
                </Button>
              );
            })
          )}
        </Section>

        {discoveredApps.length > 0 ? (
          <Section
            header={
              <HStack>
                <Text>本机检测到的侧载应用 ({discoveredApps.length})</Text>
                <Spacer />
                <Button title="刷新" disabled={Boolean(activeTask)} action={handleSyncWithDevice} />
              </HStack>
            }
            footer={
              <Text font="caption2" foregroundStyle="tertiaryLabel">
                自动识别本机所有开发者签名应用（不含 App Store 与系统应用）。点击可一键打开、开启 JIT、向容器注入本机配对文件或卸载。
              </Text>
            }
          >
            {discoveredApps.map((devApp) => {
              const matchedIcon = resolveCatalogIcon(devApp.bundleId);
              const ecoKind = detectEcosystemAppKind(devApp.bundleId, false);
              return (
                <Button
                  key={devApp.bundleId}
                  buttonStyle="plain"
                  action={() => void handleDiscoveredAppMenu(devApp)}
                  leadingSwipeActions={{
                    allowsFullSwipe: true,
                    actions: [
                      <Button
                        key="open"
                        title="打开"
                        systemImage="arrow.up.forward.app.fill"
                        tint="systemTeal"
                        action={() => runOpenApp(devApp.bundleId)}
                      />,
                    ],
                  }}
                  trailingSwipeActions={{
                    allowsFullSwipe: false,
                    actions: [
                      <Button
                        key="jit"
                        title="JIT"
                        systemImage="bolt.fill"
                        tint="systemIndigo"
                        action={() => {
                          void onRunTask(
                            async (report) => {
                              const msg = await withDefaultTunnel(
                                async (tunnel) =>
                                  await enableAppJit(
                                    tunnel,
                                    devApp.bundleId,
                                    devApp.displayName,
                                    (m) => report(m, 50)
                                  ),
                                (m) => report(m, 20)
                              );
                              await Dialog.alert({ title: "JIT 已激活", message: msg });
                            },
                            { appName: devApp.displayName, iconUrl: matchedIcon, mode: "utility" }
                          );
                        }}
                      />,
                    ],
                  }}
                >
                  <HStack spacing={12} padding={{ vertical: 5 }}>
                    <AppIconView iconUrl={matchedIcon} name={devApp.displayName} size={46} />
                    <VStack alignment="leading" spacing={4}>
                      <HStack spacing={6}>
                        <Text font="subheadline" fontWeight="semibold" foregroundStyle="label" lineLimit={1}>
                          {devApp.displayName}
                        </Text>
                        {ecoKind ? (
                          <StatusPill label="生态联动" systemImage="link" tone="teal" />
                        ) : null}
                      </HStack>
                      <Text
                        font="caption2"
                        fontDesign="monospaced"
                        foregroundStyle="secondaryLabel"
                        lineLimit={1}
                      >
                        {devApp.version ? `${formatVersionTag(devApp.version)} · ` : ""}
                        {devApp.bundleId}
                      </Text>
                      <HStack spacing={6}>
                        <StatusPill
                          label={formatSignerBadge(devApp.signerIdentity)}
                          systemImage="signature"
                          tone="neutral"
                        />
                        {devApp.getTaskAllow ? (
                          <StatusPill label="可开 JIT" systemImage="bolt.fill" tone="indigo" />
                        ) : null}
                      </HStack>
                    </VStack>
                    <Spacer />
                    <Image
                      systemName="ellipsis.circle.fill"
                      foregroundStyle="tertiaryLabel"
                      font="title3"
                    />
                  </HStack>
                </Button>
              );
            })}
          </Section>
        ) : null}

        <Section
          header={<Text>开发者团队 App ID 配额</Text>}
          footer={
            <Text font="caption2" foregroundStyle="tertiaryLabel">
              免费个人团队每 7 天滚动窗口最多注册 10 个 App ID，单条记录创建满 7 天后自动释放；付费开发者团队不受此限制。
            </Text>
          }
        >
          <Button
            disabled={loadingPortalIds}
            action={() => void handleLoadTeamAppIds()}
          >
            <HStack spacing={10}>
              <SettingsIconBadge systemName="person.text.rectangle.fill" tint="systemTeal" size={28} />
              <Text foregroundStyle="label">
                {loadingPortalIds ? "正在查询 Apple 开发者门户…" : "查询当前团队 App ID 占用明细"}
              </Text>
              <Spacer />
              <Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" />
            </HStack>
          </Button>

          {teamInfo && appIds ? (
            <VStack alignment="leading" spacing={8} padding={{ vertical: 4 }}>
              <HStack>
                <Text font="subheadline" fontWeight="semibold">
                  {teamInfo.name}
                </Text>
                <Spacer />
                <StatusPill
                  label={
                    teamInfo.free
                      ? `已用 ${appIds.length} / ${FREE_APP_IDS_LIMIT}`
                      : `付费团队 · 共 ${appIds.length} 个`
                  }
                  tone={
                    !teamInfo.free
                      ? "success"
                      : appIds.length >= FREE_APP_IDS_LIMIT
                        ? "danger"
                        : appIds.length >= 8
                          ? "warning"
                          : "accent"
                  }
                />
              </HStack>
              {teamInfo.free ? (
                <ProgressView
                  value={Math.min(1, appIds.length / FREE_APP_IDS_LIMIT)}
                  total={1}
                  tint={appIds.length >= FREE_APP_IDS_LIMIT ? "systemRed" : "systemBlue"}
                />
              ) : null}
            </VStack>
          ) : null}

          {appIds
            ? appIds.map((a) => (
                <HStack key={a.id} spacing={10} padding={{ vertical: 2 }}>
                  <VStack alignment="leading" spacing={2}>
                    <Text font="caption" fontWeight="semibold" foregroundStyle="label">
                      {a.name}
                    </Text>
                    <Text
                      font="caption2"
                      fontDesign="monospaced"
                      foregroundStyle="secondaryLabel"
                      lineLimit={1}
                    >
                      {a.identifier}
                    </Text>
                  </VStack>
                  <Spacer />
                  {a.expires > 0 ? (
                    <StatusPill
                      label={`${new Date(a.expires * 1000).toISOString().slice(5, 10)} 释放`}
                      tone="neutral"
                    />
                  ) : (
                    <StatusPill label="长期有效" tone="success" />
                  )}
                </HStack>
              ))
            : null}
        </Section>
      </List>
    </NavigationStack>
  );
}
