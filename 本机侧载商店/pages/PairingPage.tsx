// 本机配对管理页：
// 1. 支持通过系统授权直接复用本机已保存的配对记录，免重新配对
// 2. 支持本机 PIN/SRP 自配对（Bonjour `_remotepairing-pairable-host._tcp` + 灵动岛与本地通知提示 PIN）
// 3. 支持从 `.mobiledevicepairing` / `.plist` / JSON 文件或剪贴板导入导出，写入前跑通 `verifyDevicePairing` 校验

import {
  Button,
  DisclosureGroup,
  HStack,
  Image,
  List,
  Navigation,
  NavigationStack,
  Section,
  Spacer,
  Text,
  TextField,
  useObservable,
  useState,
  VStack,
} from "scripting";
import { toHex, utf8 } from "../core/bytes";
import { debugLog, describeError } from "../core/debug";
import { createHostIdentity, createPIN, pairThisDevice } from "../core/pair_setup";
import {
  deletePairing,
  exportPairingAsBinary,
  exportPairingAsJson,
  exportPairingAsXml,
  loadPairing,
  PAIRING_EXPORT_FORMATS,
  parsePairingFile,
  pickPairingFromKeychain,
  savePairing,
  type PairingExportFormat,
  type PairingRecord,
} from "../core/pairing";
import { checkRuntimeApiSupport, verifyDevicePairing } from "../core/tunnel_session";
import { LocalStoreLiveActivity } from "../live_activity";
import { loadStoreSettings } from "../store/installer";
import { releaseKeepAlive, retainKeepAlive } from "../utils/keepalive";
import { sendLocalPinNotification } from "../utils/ui_dialogs";
import { MessageSheet } from "./MessageSheet";
import {
  InlineFeedbackBar,
  PinCodeBoxes,
  SettingsIconBadge,
  StatusPill,
  StoreGetPill,
} from "./ui_kit";

interface PairingPageProps {
  onChanged?: (record: PairingRecord | null) => void;
}

export function PairingPage({ onChanged }: PairingPageProps) {
  const dismiss = Navigation.useDismiss();
  const [pairing, setPairing] = useState<PairingRecord | null>(() => loadPairing());
  const [status, setStatus] = useState("");
  const [isError, setIsError] = useState(false);
  const [pin, setPin] = useState("");
  const [pairingInProgress, setPairingInProgress] = useState(false);
  const [keepAliveWarn, setKeepAliveWarn] = useState("");
  const [showIntro, setShowIntro] = useState(false);
  const [showPaste, setShowPaste] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [exportOpen, setExportOpen] = useState(false);

  const pinActivity = useObservable(() => LocalStoreLiveActivity());

  function updateRecord(rec: PairingRecord | null) {
    setPairing(rec);
    onChanged?.(rec);
  }

  /**
   * 本机 Scripting 可能是「无原生开发者接口」构建：这时本页无法自己配对，
   * 应当引导用户去「回环」脚本配对，再回到商店用「回环脚本借道」通道。
   */
  function nativeApiUnavailableHint(): string | null {
    const support = checkRuntimeApiSupport();
    if (support.supported) return null;
    return (
      `本机 Scripting 缺少原生开发者接口（${support.missing.join("、")}），无法在本页完成配对。` +
      "请改用「回环」脚本完成配对（回环需切到 rsd-sdk / WASM / Python 后端），" +
      "然后在商店「设置 → 隧道来源」选择「回环脚本借道」或「自动识别」。"
    );
  }

  async function runSelfPairing() {
    setShowIntro(false);
    setPairingInProgress(true);
    setIsError(false);
    setKeepAliveWarn("");
    let lease = false;

    const unsupported = nativeApiUnavailableHint();
    if (unsupported) {
      setStatus(unsupported);
      setIsError(true);
      setPairingInProgress(false);
      return;
    }

    try {
      const host = await createHostIdentity();
      const code = createPIN();
      setPin(code);
      setStatus("正在启动本机配对广播…");

      try {
        pinActivity.setValue(LocalStoreLiveActivity());
        await pinActivity.value.start({ pin: code });
      } catch (err) {
        debugLog("liveactivity", "PIN 灵动岛启动失败", describeError(err));
      }

      try {
        const started = await retainKeepAlive("pairing");
        lease = true;
        if (!started || !(await BackgroundKeeper.isActive)) {
          setKeepAliveWarn("后台保活未能激活（可能被音频占用），切到系统设置后请尽快完成输码。");
        }
      } catch {
        setKeepAliveWarn("当前入口无法申请后台保活，建议从主界面打开本脚本后再配对。");
      }

      const record = await pairThisDevice(host, code, setStatus, () => {
        void sendLocalPinNotification(code);
      });

      setStatus("正在验证新配对记录与反射隧道…");
      const settings = loadStoreSettings();
      await verifyDevicePairing(
        record,
        { host: settings.reflectHost, mode: settings.tunnelMode },
        setStatus
      );

      savePairing(record);
      updateRecord(record);
      setStatus("本机配对并验证成功");
    } catch (err) {
      setStatus(`配对失败：${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    } finally {
      if (lease) await releaseKeepAlive("pairing").catch(() => undefined);
      await pinActivity.value.end({ pin: "" }, { dismissTimeInterval: 0 }).catch(() => undefined);
      setPin("");
      setPairingInProgress(false);
    }
  }

  async function handleReusePairedRecord() {
    setIsError(false);
    setStatus("正在读取可复用的已配对记录…");
    try {
      const record = await pickPairingFromKeychain();
      if (!record) {
        setStatus("已取消选择");
        return;
      }
      savePairing(record);
      updateRecord(record);
      setStatus(`已复用配对记录 (${record.deviceName || record.identifier})`);
    } catch (err) {
      setStatus(`复用配对失败：${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    }
  }

  function applyImportedBytes(bytes: Uint8Array) {
    try {
      const record = parsePairingFile(bytes);
      savePairing(record);
      updateRecord(record);
      setStatus(`已导入配对记录：${record.deviceName || record.identifier}`);
      setIsError(false);
      setShowPaste(false);
      setPasteText("");
    } catch (err) {
      setStatus(`解析配对文件失败：${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    }
  }

  async function handleImportFromFile() {
    try {
      const files = await DocumentPicker.pickFiles({ types: ["public.data", "public.item"] });
      if (!files || files.length === 0) return;
      applyImportedBytes(FileManager.readAsBytesSync(files[0]));
    } catch (err) {
      setStatus(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    }
  }

  async function handleImportFromClipboard() {
    const text = await Pasteboard.getString();
    if (!text) {
      setStatus("剪贴板为空");
      setIsError(true);
      return;
    }
    applyImportedBytes(utf8(text));
  }

  async function handleVerifySaved() {
    if (!pairing) return;
    setIsError(false);
    const unsupported = nativeApiUnavailableHint();
    if (unsupported) {
      setStatus(unsupported);
      setIsError(true);
      return;
    }
    setStatus("正在通过反射通路测试 pair-verify…");
    try {
      const settings = loadStoreSettings();
      await verifyDevicePairing(
        pairing,
        { host: settings.reflectHost, mode: settings.tunnelMode },
        setStatus
      );
      setStatus("当前配对记录与反射隧道正常可用");
    } catch (err) {
      setStatus(`验证未通过：${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    }
  }

  async function handleExport(format: PairingExportFormat, toClipboard: boolean) {
    if (!pairing) return;
    const spec = PAIRING_EXPORT_FORMATS.find((item) => item.id === format);
    if (!spec) return;
    setIsError(false);
    try {
      if (toClipboard) {
        const text = format === "json" ? exportPairingAsJson(pairing) : exportPairingAsXml(pairing);
        await Pasteboard.setString(text);
        setStatus(`已复制 ${spec.label} 文本到剪贴板`);
        return;
      }
      const name = `${pairing.identifier || "localstore"}.${spec.extension}`;
      const data =
        format === "binary"
          ? Data.fromUint8Array(exportPairingAsBinary(pairing))
          : Data.fromRawString(
                format === "json" ? exportPairingAsJson(pairing) : exportPairingAsXml(pairing)
              );
      if (!data) throw new Error("无法构造导出数据");
      const saved = await DocumentPicker.exportFiles({ files: [{ data, name }] });
      setStatus(saved.length > 0 ? `已导出 ${name}` : "已取消导出");
    } catch (err) {
      setStatus(`导出失败：${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    }
  }

  async function handleRemove() {
    const ok = await Dialog.confirm({
      title: "移除配对记录",
      message: "确定从本脚本存储中移除当前配对记录吗？",
      confirmLabel: "移除",
      cancelLabel: "取消",
    });
    if (!ok) return;
    deletePairing();
    updateRecord(null);
    setStatus("已移除配对记录");
    setIsError(false);
  }

  return (
    <NavigationStack>
      <List
        navigationTitle="本机配对管理"
        navigationBarTitleDisplayMode="inline"
        listStyle="insetGroup"
        toolbar={{
          cancellationAction: <Button title="完成" action={() => dismiss()} />,
        }}
        sheet={{
          content: (
            <MessageSheet
              tone="info"
              message={
                "配对这台设备\n" +
                "接下来会生成一个 6 位数字 PIN，并把本机广播成一台可配对主机（Scripting LocalStore）。\n\n" +
                "请保持 Wi‑Fi 连接，然后前往系统：\n" +
                "设置 → 隐私与安全性 → 开发者 → 配对（或无线调试）\n\n" +
                "点击列表中的「Scripting LocalStore」，先输入手机锁屏密码，再输入灵动岛或通知显示的 6 位 PIN 码即可完成。"
              }
              confirm={{ label: "开始广播配对", onConfirm: () => void runSelfPairing() }}
              onDismiss={() => setShowIntro(false)}
            />
          ),
          isPresented: showIntro,
          onChanged: setShowIntro,
        }}
      >
        <Section header={<Text>配对连接状态</Text>}>
          {pairing ? (
            <VStack alignment="leading" spacing={10} padding={{ vertical: 4 }}>
              <HStack spacing={12}>
                <SettingsIconBadge systemName="checkmark.shield.fill" tint="systemGreen" size={38} />
                <VStack alignment="leading" spacing={3}>
                  <HStack spacing={6}>
                    <Text font="subheadline" fontWeight="bold">
                      {pairing.deviceName || "已配对本机"}
                    </Text>
                    <StatusPill label="已就绪" systemImage="checkmark" tone="success" />
                  </HStack>
                  <Text font="caption2" fontDesign="monospaced" foregroundStyle="secondaryLabel" lineLimit={1}>
                    {pairing.identifier}
                  </Text>
                </VStack>
                <Spacer />
                <Button buttonStyle="plain" action={() => void handleVerifySaved()}>
                  <StoreGetPill label="验证" tone="accent" />
                </Button>
              </HStack>

              {pairing.publicKey.length > 0 ? (
                <Text font="caption2" fontDesign="monospaced" foregroundStyle="tertiaryLabel">
                  公钥指纹：{toHex(pairing.publicKey).slice(0, 24)}…
                </Text>
              ) : null}

              <Button
                title="移除当前配对记录"
                role="destructive"
                action={() => void handleRemove()}
              />
            </VStack>
          ) : (
            <HStack spacing={12} padding={{ vertical: 4 }}>
              <SettingsIconBadge systemName="exclamationmark.shield.fill" tint="systemOrange" size={38} />
              <VStack alignment="leading" spacing={3}>
                <HStack spacing={6}>
                  <Text font="subheadline" fontWeight="bold">
                    尚未配置本机配对
                  </Text>
                  <StatusPill label="待配置" tone="warning" />
                </HStack>
                <Text font="caption" foregroundStyle="secondaryLabel">
                  若之前已在其他脚本中配对过本机，点击下方「复用已配对记录」即可直接使用，无需重新配对。
                </Text>
              </VStack>
            </HStack>
          )}

          {status ? <InlineFeedbackBar message={status} isError={isError} /> : null}
        </Section>

        <Section
          header={<Text>复用已配对（推荐）</Text>}
          footer={
            <Text font="caption2" foregroundStyle="tertiaryLabel">
              各脚本存储默认相互隔离；授权选择本机已保存的配对记录即可直接复用，无需重复配对。
            </Text>
          }
        >
          <Button action={() => void handleReusePairedRecord()}>
            <HStack spacing={12}>
              <SettingsIconBadge systemName="key.horizontal.fill" tint="systemBlue" size={29} />
              <VStack alignment="leading" spacing={1}>
                <Text font="subheadline" fontWeight="medium" foregroundStyle="label">
                  复用已配对记录
                </Text>
                <Text font="caption2" foregroundStyle="secondaryLabel">
                  直接选用本机其他脚本已保存的配对凭证
                </Text>
              </VStack>
              <Spacer />
              <Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" />
            </HStack>
          </Button>

          <Button action={() => void handleImportFromFile()}>
            <HStack spacing={12}>
              <SettingsIconBadge systemName="doc.badge.plus" tint="systemIndigo" size={29} />
              <Text foregroundStyle="label">从文件导入 (.mobiledevicepairing / plist)</Text>
              <Spacer />
              <Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" />
            </HStack>
          </Button>

          <Button action={() => void handleImportFromClipboard()}>
            <HStack spacing={12}>
              <SettingsIconBadge systemName="doc.on.clipboard" tint="systemTeal" size={29} />
              <Text foregroundStyle="label">从剪贴板导入</Text>
              <Spacer />
              <Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" />
            </HStack>
          </Button>

          <Button action={() => setShowPaste(!showPaste)}>
            <HStack spacing={12}>
              <SettingsIconBadge systemName="square.and.pencil" tint="systemGray" size={29} />
              <Text foregroundStyle="label">
                {showPaste ? "收起手动粘贴面板" : "手动粘贴配对文本"}
              </Text>
            </HStack>
          </Button>

          {showPaste ? (
            <VStack alignment="leading" spacing={8} padding={{ vertical: 4 }}>
              <TextField
                title="粘贴 XML plist 或 JSON 内容"
                value={pasteText}
                onChanged={setPasteText}
              />
              <Button
                title="解析并保存配对记录"
                action={() => applyImportedBytes(utf8(pasteText))}
              />
            </VStack>
          ) : null}
        </Section>

        <Section
          header={<Text>本机直接自配对</Text>}
          footer={
            <Text font="caption2" foregroundStyle="tertiaryLabel">
              无需电脑或其他辅助应用，连接任意 Wi‑Fi 即可通过 Bonjour 广播与 6 位 PIN 完成首次配对。
            </Text>
          }
        >
          {pairingInProgress ? (
            <VStack alignment="leading" spacing={10} padding={{ vertical: 6 }}>
              <HStack spacing={8}>
                <Image systemName="dot.radiowaves.left.and.right" foregroundStyle="systemBlue" />
                <Text font="caption" fontWeight="semibold" foregroundStyle="systemBlue">
                  配对广播中 · 请前往系统设置输入下方 6 位数字：
                </Text>
              </HStack>

              <PinCodeBoxes pin={pin} />

              <Text font="caption2" foregroundStyle="secondaryLabel">
                路径：设置 → 隐私与安全性 → 开发者 → 配对 → Scripting LocalStore
              </Text>

              {keepAliveWarn ? <InlineFeedbackBar message={keepAliveWarn} isError={false} /> : null}
            </VStack>
          ) : (
            <Button action={() => setShowIntro(true)}>
              <HStack spacing={12}>
                <SettingsIconBadge systemName="personalhotspot" tint="systemGreen" size={29} />
                <VStack alignment="leading" spacing={1}>
                  <Text font="subheadline" fontWeight="medium" foregroundStyle="label">
                    开始本机 PIN 自配对
                  </Text>
                  <Text font="caption2" foregroundStyle="secondaryLabel">
                    首次配对也能顺带唤出系统「开发者模式」开关
                  </Text>
                </VStack>
                <Spacer />
                <Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" />
              </HStack>
            </Button>
          )}
        </Section>

        {pairing ? (
          <Section header={<Text>导出备份与跨工具共享</Text>}>
            <DisclosureGroup
              title="导出配对记录文件"
              isExpanded={exportOpen}
              onChanged={setExportOpen}
            >
              {PAIRING_EXPORT_FORMATS.map((fmt) => (
                <VStack key={fmt.id} alignment="leading" spacing={6} padding={{ vertical: 5 }}>
                  <HStack>
                    <Text font="subheadline" fontWeight="semibold">
                      {fmt.label}
                    </Text>
                    <StatusPill label={`.${fmt.extension}`} tone="neutral" />
                  </HStack>
                  <Text font="caption2" foregroundStyle="secondaryLabel">
                    {fmt.detail}
                  </Text>
                  <HStack spacing={14}>
                    <Button
                      title="导出文件"
                      action={() => void handleExport(fmt.id, false)}
                    />
                    {fmt.id !== "binary" ? (
                      <Button
                        title="复制文本"
                        action={() => void handleExport(fmt.id, true)}
                      />
                    ) : null}
                  </HStack>
                </VStack>
              ))}
            </DisclosureGroup>
          </Section>
        ) : null}
      </List>
    </NavigationStack>
  );
}
