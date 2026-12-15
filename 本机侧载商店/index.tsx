// 本机侧载商店主入口：
// - 四栏 TabView：精选商店 / 我的应用 / 软件源 / 设置
// - 监听 `AppEvents.scenePhase`：当用户从后台返回前台且存在未完成的安装断点 (`task-checkpoint.json`) 时，
//   自动与本机 `installation_proxy` 对账是否已在后台安装完成，未完成则在「我的应用」顶部提示一键免重签续装
// - 兼容直接从脚本列表运行 (`Script.env === "index"`) 与固定在 Scripting 首页 Tab (`home_screen_default_ui.tsx`)

import {
  AppEvents,
  Navigation,
  Script,
  Tab,
  TabView,
  useEffect,
  useObservable,
  useRef,
  useState,
  type ScenePhase,
} from "scripting";
import { loadAppleAccount, type AppleAccount } from "./apple/gsa";
import { debugLog } from "./core/debug";
import { loadPairing, type PairingRecord } from "./core/pairing";
import { AppleAccountPage } from "./pages/AppleAccountPage";
import { FeaturedPage } from "./pages/FeaturedPage";
import { MyAppsPage } from "./pages/MyAppsPage";
import { PairingPage } from "./pages/PairingPage";
import { SettingsPage } from "./pages/SettingsPage";
import { SourcesPage } from "./pages/SourcesPage";
import {
  computeNextTaskState,
  type ActiveTaskMeta,
  type ActiveTaskState,
} from "./pages/ui_kit";
import {
  loadCachedCatalog,
  loadSources,
  refreshStoreCatalog,
  type AltSourceEntry,
  type StoreApp,
} from "./store/catalog";
import type { DeviceInstalledApp } from "./device/services";
import {
  findAvailableUpdates,
  loadDiscoveredSideloadedApps,
  loadInstallCheckpoint,
  loadInstalledRecords,
  reconcileInstalledAppsWithDevice,
  syncAutoRefreshSnapshot,
  type InstallCheckpoint,
  type InstalledAppRecord,
} from "./store/installer";
import { executeSilentAutoRefresh } from "./utils/auto_refresh";
import { isTaskCancelledError, TaskController } from "./utils/task_control";

const IS_HOME_TAB = Script.env === "home_screen";

export function App() {
  const dismiss = Navigation.useDismiss();
  const activeTab = useObservable<number>(0);

  const [pairing, setPairing] = useState<PairingRecord | null>(() => loadPairing());
  const [account, setAccount] = useState<AppleAccount | null>(() => loadAppleAccount());
  const [catalog, setCatalog] = useState<StoreApp[]>(() => loadCachedCatalog());
  const [sources, setSources] = useState<AltSourceEntry[]>(() => loadSources());
  const [loadingCatalog, setLoadingCatalog] = useState(false);

  const [installed, setInstalled] = useState<InstalledAppRecord[]>(() => loadInstalledRecords());
  const [discoveredApps, setDiscoveredApps] = useState<DeviceInstalledApp[]>(() =>
    loadDiscoveredSideloadedApps()
  );
  const [checkpoint, setCheckpoint] = useState<InstallCheckpoint | null>(() =>
    loadInstallCheckpoint()
  );

  const [activeTask, setActiveTask] = useState<ActiveTaskState | null>(null);
  const taskRunningRef = useRef(false);
  const taskCtrlRef = useRef<TaskController | null>(null);
  const taskSourceTabRef = useRef<number>(0);
  const lastSilentSyncAtRef = useRef<number>(0);

  function triggerSilentReconcile(force = false) {
    if (taskRunningRef.current) return;
    if (!loadPairing()) return;
    const now = Date.now();
    if (!force && now - lastSilentSyncAtRef.current < 15_000) return;
    lastSilentSyncAtRef.current = now;
    void reconcileInstalledAppsWithDevice()
      .then(() => reloadLocalInstallState())
      .catch(() => reloadLocalInstallState());
  }

  function reloadLocalInstallState() {
    setInstalled(loadInstalledRecords());
    setDiscoveredApps(loadDiscoveredSideloadedApps());
    setCheckpoint(loadInstallCheckpoint());
  }

  async function doRefreshCatalog() {
    if (loadingCatalog) return;
    setLoadingCatalog(true);
    try {
      const res = await refreshStoreCatalog();
      setCatalog(res.catalog);
      setSources(res.sources);
    } catch (err) {
      debugLog("catalog", `refresh failed: ${String(err)}`);
    } finally {
      setLoadingCatalog(false);
    }
  }

  async function runExclusiveTask(
    work: (report: (stage: string, pct: number) => void, ctrl: TaskController) => Promise<void>,
    meta?: ActiveTaskMeta
  ): Promise<void> {
    if (taskRunningRef.current) {
      await Dialog.alert({
        title: "任务进行中",
        message: "当前已有正在执行的安装或续期任务，可在进度卡片中暂停或取消。",
      });
      return;
    }
    const resolvedMeta: ActiveTaskMeta = meta ?? {
      appName: "侧载任务",
      mode: "install",
    };
    const ctrl = new TaskController();
    taskCtrlRef.current = ctrl;
    taskRunningRef.current = true;
    taskSourceTabRef.current = activeTab.value === 1 ? 1 : 0;

    const unsubscribe = ctrl.subscribe((snap) => {
      setActiveTask((prev) =>
        prev
          ? {
              ...prev,
              paused: snap.paused,
              cancelling: snap.cancelled,
              canPause: snap.canPause,
            }
          : prev
      );
    });

    setActiveTask(computeNextTaskState(null, resolvedMeta, "正在准备…", 3));
    let succeeded = false;
    try {
      await work((stage, pct) => {
        if (ctrl.cancelled) return;
        setActiveTask((prev) => computeNextTaskState(prev, resolvedMeta, stage, pct));
      }, ctrl);
      succeeded = true;
      setActiveTask((prev) => computeNextTaskState(prev, resolvedMeta, "已完成", 100));
      await new Promise<void>((r) => setTimeout(r, 420));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!isTaskCancelledError(err) && !ctrl.cancelled && msg && !msg.includes("已取消") && !succeeded) {
        await Dialog.alert({ title: "操作未完成", message: msg });
      }
    } finally {
      unsubscribe();
      taskCtrlRef.current = null;
      taskRunningRef.current = false;
      setActiveTask(null);
      reloadLocalInstallState();
    }
  }

  function handleTogglePauseTask() {
    const ctrl = taskCtrlRef.current;
    if (!ctrl || ctrl.cancelled) return;
    void ctrl.togglePause();
  }

  async function handleCancelTask() {
    const ctrl = taskCtrlRef.current;
    if (!ctrl || ctrl.cancelled) return;
    const taskName = activeTask?.appName || "当前任务";
    const ok = await Dialog.confirm({
      title: "取消当前任务",
      message: `确定取消「${taskName}」吗？将立即中断下载或传输，并清理本次未完成的临时文件。`,
      confirmLabel: "取消任务",
      cancelLabel: "继续执行",
    });
    if (!ok) return;
    await ctrl.cancel();
  }

  useEffect(() => {
    try {
      syncAutoRefreshSnapshot();
    } catch {
      // ignore
    }
    void doRefreshCatalog();
    // 启动时若已有配对，静默与本机同步一次（清理桌面已删应用并识别本机侧载应用）
    triggerSilentReconcile(true);

    // 监听前后台切换：每次回到前台且无活跃任务时静默对账，确保在系统桌面删除应用后商店立刻同步
    let removeSceneListener: (() => void) | undefined;
    try {
      if (
        typeof AppEvents !== "undefined" &&
        AppEvents !== null &&
        typeof (AppEvents as any).scenePhase?.addListener === "function"
      ) {
        const listener = (phase: ScenePhase) => {
          if (phase === "active") {
            triggerSilentReconcile(false);
          }
        };
        (AppEvents as any).scenePhase.addListener(listener);
        removeSceneListener = () => {
          try {
            (AppEvents as any).scenePhase.removeListener(listener);
          } catch {
            // ignore
          }
        };
      }
    } catch {
      // ignore if AppEvents unavailable
    }

    return () => {
      removeSceneListener?.();
    };
  }, []);

  function openPairingSheet() {
    void Navigation.present({
      element: (
        <PairingPage
          onChanged={(rec) => {
            setPairing(rec);
          }}
        />
      ),
    });
  }

  function openAccountSheet() {
    void Navigation.present({
      element: (
        <AppleAccountPage
          onAccountChanged={(acc) => {
            setAccount(acc);
          }}
        />
      ),
    }).then(() => {
      reloadLocalInstallState();
    });
  }

  const myAppsBadgeCount =
    findAvailableUpdates(installed, catalog).length + (checkpoint ? 1 : 0);

  const jumpToTaskTab = () => {
    activeTab.setValue(taskSourceTabRef.current);
  };

  return (
    <TabView selection={activeTab} tint="systemBlue">
      <Tab title="探索" systemImage="bag.fill" value={0}>
        <FeaturedPage
          catalog={catalog}
          installed={installed}
          loadingCatalog={loadingCatalog}
          hasPairing={Boolean(pairing)}
          hasAccount={Boolean(account)}
          activeTask={activeTask}
          onTogglePauseTask={handleTogglePauseTask}
          onCancelTask={() => void handleCancelTask()}
          onOpenPairing={openPairingSheet}
          onOpenAccount={openAccountSheet}
          onRefreshCatalog={() => void doRefreshCatalog()}
          onRunTask={runExclusiveTask}
          onInstalledChanged={reloadLocalInstallState}
        />
      </Tab>

      <Tab
        title="我的应用"
        systemImage="square.stack.3d.up.fill"
        value={1}
        badge={myAppsBadgeCount > 0 ? myAppsBadgeCount : undefined}
      >
        <MyAppsPage
          installed={installed}
          discoveredApps={discoveredApps}
          checkpoint={checkpoint}
          catalog={catalog}
          activeTask={activeTask}
          onTogglePauseTask={handleTogglePauseTask}
          onCancelTask={() => void handleCancelTask()}
          onRunTask={runExclusiveTask}
          onInstalledChanged={reloadLocalInstallState}
        />
      </Tab>

      <Tab title="软件源" systemImage="globe" value={2}>
        <SourcesPage
          sources={sources}
          busy={loadingCatalog}
          activeTask={activeTask}
          onTapActiveTask={jumpToTaskTab}
          onTogglePauseTask={handleTogglePauseTask}
          onCancelTask={() => void handleCancelTask()}
          onSourcesChanged={setSources}
          onRefreshCatalog={() => void doRefreshCatalog()}
        />
      </Tab>

      <Tab title="设置" systemImage="gearshape.fill" value={3}>
        <SettingsPage
          pairing={pairing}
          account={account}
          activeTask={activeTask}
          onTapActiveTask={jumpToTaskTab}
          onTogglePauseTask={handleTogglePauseTask}
          onCancelTask={() => void handleCancelTask()}
          onOpenPairing={openPairingSheet}
          onOpenAccount={openAccountSheet}
          onCloseScript={IS_HOME_TAB ? undefined : () => dismiss()}
        />
      </Tab>
    </TabView>
  );
}

async function runFromScriptList() {
  const qpAction =
    typeof Script.queryParameters?.action === "string"
      ? Script.queryParameters.action.trim().toLowerCase()
      : "";
  if (qpAction === "auto_refresh" || qpAction === "force_refresh") {
    const outcome = await executeSilentAutoRefresh({
      force: qpAction === "force_refresh",
      notifyOnSuccess: true,
    });
    Script.exit(outcome.message);
    return;
  }

  await Navigation.present({
    element: <App />,
    modalPresentationStyle: "fullScreen",
  });
  Script.exit();
}

if (Script.env === "index") {
  void runFromScriptList();
}
