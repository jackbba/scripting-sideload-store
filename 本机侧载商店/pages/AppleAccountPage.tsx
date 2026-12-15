// Apple ID 登录、开发者团队选择、开发证书（.p12 导出/导入与受控吊销）及 Anisette v3 服务器设置页。
// 安全红线：
// 1) Apple ID 密码仅用于单次 SRP 派生，登录返回后立即从内存状态清空，绝不落盘或记日志；
// 2) Anisette 仅生成匿名设备头，绝不接触 Apple ID；
// 3) 吊销任何开发证书前必须弹出明确二次确认框，绝不静默撤销。

import {
  Button,
  HStack,
  Image,
  List,
  Navigation,
  NavigationStack,
  Picker,
  Section,
  SecureField,
  Spacer,
  Text,
  TextField,
  useEffect,
  useState,
  VStack,
} from "scripting";
import {
  addCustomAnisetteServer,
  DEFAULT_ANISETTE_SERVERS,
  getAddedAnisetteServers,
  getChosenAnisetteServer,
  removeCustomAnisetteServer,
  setChosenAnisetteServer,
} from "../apple/anisette";
import {
  clearAppleAccount,
  loadAppleAccount,
  loginAppleAccount,
  probeAnisetteRoute,
  resumeAppleSession,
  type AppleAccount,
  type GrandSlamClient,
} from "../apple/gsa";
import {
  DeveloperPortal,
  type CertSummary,
  type DeveloperTeam,
} from "../apple/portal";
import { buildP12, generateP12Password, openP12 } from "../sign/p12";
import { loadSigningKey } from "../sign/rsa";
import {
  formatRemainingExpiry,
  loadStoreSettings,
  saveStoreSettings,
  syncInstalledRecordsWithTeamAndCerts,
} from "../store/installer";
import { askTwoFactorCode } from "../utils/ui_dialogs";
import {
  InlineFeedbackBar,
  SettingsIconBadge,
  StatusPill,
  type SemanticTone,
} from "./ui_kit";

function formatCertOrMembershipStatus(expiresUnixSec: number): {
  dateStr: string;
  pillLabel: string;
  tone: SemanticTone;
} {
  if (!expiresUnixSec || expiresUnixSec <= 0) {
    return { dateStr: "长期有效", pillLabel: "有效", tone: "success" };
  }
  const dateStr = new Date(expiresUnixSec * 1000).toISOString().slice(0, 10);
  const rem = formatRemainingExpiry(expiresUnixSec);
  if (rem.expired) {
    return { dateStr, pillLabel: "已到期", tone: "danger" };
  }
  const diffDays = Math.floor((expiresUnixSec - Math.floor(Date.now() / 1000)) / 86400);
  return {
    dateStr,
    pillLabel: rem.label,
    tone: diffDays < 30 ? "warning" : "success",
  };
}

interface AppleAccountPageProps {
  onAccountChanged?: (account: AppleAccount | null) => void;
}

export function AppleAccountPage({ onAccountChanged }: AppleAccountPageProps) {
  const dismiss = Navigation.useDismiss();
  const [account, setAccount] = useState<AppleAccount | null>(() => loadAppleAccount());
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [isError, setIsError] = useState(false);

  const [teams, setTeams] = useState<DeveloperTeam[]>([]);
  const [selectedTeamId, setSelectedTeamId] = useState(() => loadStoreSettings().selectedTeamId);
  const [certs, setCerts] = useState<CertSummary[]>([]);

  const [chosenAnisette, setChosenAnisette] = useState<string>(() => getChosenAnisetteServer() ?? "auto");
  const [customServers, setCustomServers] = useState<string[]>(() => getAddedAnisetteServers());
  const [newServerUrl, setNewServerUrl] = useState("");

  async function refreshTeamAndCerts(
    targetTeamId?: string,
    liveSession?: { gs: GrandSlamClient; account: AppleAccount }
  ) {
    if (!liveSession && !loadAppleAccount()) return;
    setBusy(true);
    setIsError(false);
    setStatus("正在读取开发者团队与签名证书…");
    try {
      const { gs, account: freshAcc } = liveSession ?? (await resumeAppleSession());
      setAccount(freshAcc);
      const portal = new DeveloperPortal(gs, freshAcc);
      const teamList = await portal.listTeams();
      setTeams(teamList);

      const activeTeam =
        teamList.find((t) => t.id === (targetTeamId ?? selectedTeamId)) ??
        teamList.find((t) => !t.free) ??
        teamList[0];
      if (activeTeam) {
        setSelectedTeamId(activeTeam.id);
        const certList = await portal.certificateList(activeTeam.id);
        setCerts(certList);
        syncInstalledRecordsWithTeamAndCerts(activeTeam, certList);
        const currentSettings = loadStoreSettings();
        saveStoreSettings({
          selectedTeamId: activeTeam.id,
          selectedTeamFree: activeTeam.free,
          selectedTeamName: activeTeam.name,
          selectedTeamMembershipExpires:
            activeTeam.membershipExpires ||
            (!activeTeam.free ? currentSettings.selectedTeamMembershipExpires : undefined),
        });
      }
      setStatus("");
    } catch (err) {
      setStatus(`读取团队信息失败：${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (account) {
      void refreshTeamAndCerts();
    }
  }, []);

  async function handleLogin() {
    if (!email.trim() || !password) {
      setStatus("请输入 Apple ID 邮箱与密码");
      setIsError(true);
      return;
    }
    setBusy(true);
    setIsError(false);
    const pwCopy = password;
    // 立即清空密码输入框状态，防止残留在 UI 状态中
    setPassword("");

    try {
      const session = await loginAppleAccount(
        email,
        pwCopy,
        askTwoFactorCode,
        setStatus
      );
      setAccount(session.account);
      onAccountChanged?.(session.account);
      setStatus(`登录成功：${session.account.email}`);
      await refreshTeamAndCerts(undefined, session);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
      setIsError(true);
    } finally {
      setBusy(false);
    }
  }

  async function handleSignOut() {
    const ok = await Dialog.confirm({
      title: "退出 Apple 账号",
      message: "将从钥匙串清除登录会话令牌（不会卸载已装应用，也不会吊销证书）。确定退出吗？",
      confirmLabel: "退出登录",
      cancelLabel: "取消",
    });
    if (!ok) return;
    clearAppleAccount();
    setAccount(null);
    setTeams([]);
    setCerts([]);
    onAccountChanged?.(null);
    setStatus("已退出 Apple 账号");
  }

  async function handleRevokeCert(cert: CertSummary) {
    const ok = await Dialog.confirm({
      title: "确认吊销开发证书",
      message:
        `确定要向 Apple 吊销证书「${cert.name} (${cert.serial.slice(-6)})」吗？\n\n` +
        "注意：使用该证书签名的旧侧载应用（包括其他设备上的应用）将无法打开，需重新签名安装。",
      confirmLabel: "确认吊销",
      cancelLabel: "取消",
    });
    if (!ok) return;

    setBusy(true);
    setIsError(false);
    setStatus(`正在吊销证书 ${cert.serial}…`);
    try {
      const { gs, account: acc } = await resumeAppleSession();
      const portal = new DeveloperPortal(gs, acc);
      await portal.revokeCertificate(selectedTeamId, cert.serial);
      setStatus(`已吊销证书 ${cert.name}`);
      await refreshTeamAndCerts(selectedTeamId);
    } catch (err) {
      setStatus(`吊销失败：${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    } finally {
      setBusy(false);
    }
  }

  async function handleExportCurrentP12() {
    setBusy(true);
    setIsError(false);
    try {
      const localKey = loadSigningKey();
      if (!localKey) {
        throw new Error("本机尚未生成或导入签名私钥，请先安装一次应用或等待自动签发。");
      }
      const { gs, account: acc } = await resumeAppleSession();
      const portal = new DeveloperPortal(gs, acc);
      const devCert = await portal.ensureDevelopmentCert(selectedTeamId);
      const pw = generateP12Password();
      const p12Bytes = buildP12(devCert.der, devCert.key, pw, "LocalStore");
      const data = Data.fromUint8Array(p12Bytes);
      if (!data) throw new Error("无法构建 .p12 数据");

      await Pasteboard.setString(pw);
      const saved = await DocumentPicker.exportFiles({
        files: [{ data, name: `LocalStore-${devCert.serial.slice(-6)}.p12` }],
      });
      if (saved.length > 0) {
        await Dialog.alert({
          title: "证书导出成功",
          message: `导出密码已自动复制到剪贴板：\n\n${pw}\n\n在另一台设备上选择「导入 .p12」并粘贴此密码即可共用同一张证书，无需互相吊销。`,
          buttonLabel: "记下了",
        });
        setStatus(`已导出 .p12（密码 ${pw} 已复制）`);
      } else {
        setStatus("已取消导出");
      }
    } catch (err) {
      setStatus(`导出 .p12 失败：${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    } finally {
      setBusy(false);
    }
  }

  async function handleImportP12() {
    try {
      const picked = await DocumentPicker.pickFiles({ types: ["public.data", "public.item"] });
      if (!picked || picked.length === 0) return;
      const p12Bytes = FileManager.readAsBytesSync(picked[0]);
      const pw = await Dialog.prompt({
        title: "输入 .p12 证书密码",
        message: "请输入导出该 .p12 文件时生成的密码：",
        obscureText: true,
        confirmLabel: "导入",
        cancelLabel: "取消",
      });
      if (pw === null) return;

      setBusy(true);
      setIsError(false);
      setStatus("正在解密校验 .p12 并与 Apple 团队证书比对…");
      const [certDer, rsaKey] = openP12(p12Bytes, pw);
      const { gs, account: acc } = await resumeAppleSession();
      const portal = new DeveloperPortal(gs, acc);
      const serial = await portal.adoptCertificate(selectedTeamId, certDer, rsaKey);
      setStatus(`已导入并启用开发证书 (${serial})`);
      await refreshTeamAndCerts(selectedTeamId);
    } catch (err) {
      setStatus(`导入 .p12 失败：${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    } finally {
      setBusy(false);
    }
  }

  async function handleProbeAnisette() {
    const target =
      chosenAnisette === "auto" ? DEFAULT_ANISETTE_SERVERS[0] : chosenAnisette;
    setBusy(true);
    setIsError(false);
    setStatus(`正在测试 ${target}…`);
    try {
      const res = await probeAnisetteRoute(target, "current-mac");
      setStatus(`Anisette 探测 (${target.replace(/^https?:\/\//, "")})：${res}`);
    } catch (err) {
      setStatus(`探测失败：${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    } finally {
      setBusy(false);
    }
  }

  const allServers = [
    ...DEFAULT_ANISETTE_SERVERS,
    ...customServers.filter((s) => !DEFAULT_ANISETTE_SERVERS.includes(s)),
  ];

  const activeTeam = teams.find((t) => t.id === selectedTeamId);

  return (
    <NavigationStack>
      <List
        navigationTitle="Apple 账号与证书"
        navigationBarTitleDisplayMode="inline"
        listStyle="insetGroup"
        toolbar={{
          cancellationAction: <Button title="完成" action={() => dismiss()} />,
          primaryAction: account ? (
            <Button
              disabled={busy}
              action={() => void refreshTeamAndCerts()}
              accessibilityLabel="刷新团队与证书"
            >
              <Image systemName="arrow.clockwise" />
            </Button>
          ) : undefined,
        }}
      >
        {status ? (
          <Section>
            <InlineFeedbackBar message={status} isError={isError} />
          </Section>
        ) : null}

        {account ? (
          <Section
            header={<Text>已登录 Apple ID</Text>}
            footer={
              <Text font="caption2" foregroundStyle="tertiaryLabel">
                钥匙串仅保存免密会话令牌，绝不保存或记录 Apple ID 密码。
              </Text>
            }
          >
            <HStack spacing={12} padding={{ vertical: 4 }}>
              <SettingsIconBadge systemName="person.crop.circle.fill" tint="systemBlue" size={40} />
              <VStack alignment="leading" spacing={3}>
                <HStack spacing={6}>
                  <Text font="subheadline" fontWeight="bold">
                    {[account.firstName, account.lastName].filter(Boolean).join(" ") || account.email}
                  </Text>
                  <StatusPill label="在线" systemImage="checkmark.circle.fill" tone="success" />
                </HStack>
                <Text font="caption" foregroundStyle="secondaryLabel">
                  {account.email}
                </Text>
              </VStack>
            </HStack>

            <Button
              disabled={busy}
              action={() => void refreshTeamAndCerts()}
            >
              <HStack spacing={12}>
                <SettingsIconBadge systemName="arrow.triangle.2.circlepath" tint="systemTeal" size={28} />
                <Text foregroundStyle="label">同步团队与证书列表</Text>
              </HStack>
            </Button>

            <Button
              role="destructive"
              disabled={busy}
              action={() => void handleSignOut()}
            >
              <HStack spacing={12}>
                <SettingsIconBadge systemName="rectangle.portrait.and.arrow.right" tint="systemRed" size={28} />
                <Text foregroundStyle="systemRed">退出此 Apple 账号</Text>
              </HStack>
            </Button>
          </Section>
        ) : (
          <Section
            header={<Text>登录 Apple ID</Text>}
            footer={
              <Text font="caption2" foregroundStyle="tertiaryLabel">
                采用 Apple 官方 GrandSlam SRP 零知识协议直连 gsa.apple.com；密码仅在内存派生单次证明，绝不落盘或接触第三方。免费个人 Apple ID 即可签名安装。
              </Text>
            }
          >
            <HStack spacing={10}>
              <SettingsIconBadge systemName="envelope.fill" tint="systemBlue" size={28} />
              <TextField
                title="Apple ID 邮箱"
                value={email}
                onChanged={setEmail}
                keyboardType="emailAddress"
                autocorrectionDisabled
                textInputAutocapitalization="never"
              />
            </HStack>

            <HStack spacing={10}>
              <SettingsIconBadge systemName="lock.fill" tint="systemIndigo" size={28} />
              <SecureField title="密码（仅单次零知识验证）" value={password} onChanged={setPassword} />
            </HStack>

            <Button
              disabled={busy}
              action={() => void handleLogin()}
              buttonStyle="plain"
              frame={{ maxWidth: "infinity" }}
            >
              <HStack
                spacing={8}
                padding={{ vertical: 11 }}
                frame={{ maxWidth: "infinity" }}
                background={{
                  style: busy ? "systemGray3" : "systemBlue",
                  shape: { type: "rect", cornerRadius: 11, style: "continuous" },
                }}
              >
                <Image
                  systemName="lock.shield.fill"
                  foregroundStyle="white"
                  font="subheadline"
                  fontWeight="semibold"
                />
                <Text font="subheadline" fontWeight="bold" foregroundStyle="white">
                  {busy ? "正在验证身份…" : "安全登录 Apple ID"}
                </Text>
              </HStack>
            </Button>
          </Section>
        )}

        {account && teams.length > 0 ? (
          <Section
            header={<Text>签名开发者团队</Text>}
            footer={
              <Text font="caption2" foregroundStyle="tertiaryLabel">
                {activeTeam?.free
                  ? "免费个人团队受 Apple 官方限制：单设备同时激活 3 个侧载应用、描述文件 7 天续期、每 7 天最多注册 10 个 App ID。"
                  : "付费开发者团队不受 3 个应用、7 天过期与每周 10 个 App ID 限制。"}
              </Text>
            }
          >
            <Picker
              title="当前团队"
              value={selectedTeamId}
              onChanged={(val: string) => {
                setSelectedTeamId(val);
                const chosen = teams.find((t) => t.id === val);
                saveStoreSettings({
                  selectedTeamId: val,
                  selectedTeamFree: chosen?.free,
                  selectedTeamName: chosen?.name,
                  selectedTeamMembershipExpires: chosen?.membershipExpires || undefined,
                });
                void refreshTeamAndCerts(val);
              }}
            >
              {teams.map((t) => (
                <Text key={t.id} tag={t.id}>
                  {`${t.name} · ${t.free ? "免费个人" : "付费开发者"}`}
                </Text>
              ))}
            </Picker>

            {activeTeam && !activeTeam.free ? (
              (() => {
                const effMembExp =
                  activeTeam.membershipExpires ||
                  loadStoreSettings().selectedTeamMembershipExpires ||
                  0;
                const membStatus = formatCertOrMembershipStatus(effMembExp);
                return (
                  <HStack spacing={12} padding={{ vertical: 3 }}>
                    <SettingsIconBadge
                      systemName="person.text.rectangle.fill"
                      tint={
                        membStatus.tone === "danger"
                          ? "systemRed"
                          : membStatus.tone === "warning"
                            ? "systemOrange"
                            : "systemTeal"
                      }
                      size={28}
                    />
                    <VStack alignment="leading" spacing={2}>
                      <Text font="subheadline" fontWeight="medium" foregroundStyle="label">
                        {activeTeam.membershipName || "开发者会员有效期"}
                      </Text>
                      <Text font="caption2" foregroundStyle="secondaryLabel">
                        {effMembExp > 0
                          ? `到期日 ${membStatus.dateStr} · 应用续期上限同步受此日期约束`
                          : "按签名证书与描述文件最短有效期自动校准"}
                      </Text>
                    </VStack>
                    <Spacer />
                    <StatusPill label={membStatus.pillLabel} tone={membStatus.tone} />
                  </HStack>
                );
              })()
            ) : null}
          </Section>
        ) : null}

        {account && selectedTeamId ? (
          <Section
            header={<Text>开发证书管理 ({certs.length})</Text>}
            footer={
              <Text font="caption2" foregroundStyle="tertiaryLabel">
                多台设备使用同一免费 Apple ID 时，导出 .p12 并在另一台设备导入即可共用同一张签名证书，避免触发满额吊销。
              </Text>
            }
          >
            <Button
              disabled={busy}
              action={() => void handleExportCurrentP12()}
            >
              <HStack spacing={12}>
                <SettingsIconBadge systemName="square.and.arrow.up.fill" tint="systemBlue" size={28} />
                <Text foregroundStyle="label">导出本机签名证书 (.p12)</Text>
              </HStack>
            </Button>

            <Button
              disabled={busy}
              action={() => void handleImportP12()}
            >
              <HStack spacing={12}>
                <SettingsIconBadge systemName="square.and.arrow.down.fill" tint="systemIndigo" size={28} />
                <Text foregroundStyle="label">导入已有签名证书 (.p12)</Text>
              </HStack>
            </Button>

            {certs.map((c) => {
              const certStat = formatCertOrMembershipStatus(c.expires);
              return (
                <HStack key={c.serial} spacing={10} padding={{ vertical: 3 }}>
                  <SettingsIconBadge
                    systemName="checkmark.seal.fill"
                    tint={c.current ? "systemGreen" : "systemGray"}
                    size={32}
                  />
                  <VStack alignment="leading" spacing={3}>
                    <HStack spacing={6}>
                      <Text font="subheadline" fontWeight="semibold">
                        {c.name}
                      </Text>
                      {c.current ? (
                        <StatusPill label="本机使用中" tone="success" />
                      ) : null}
                    </HStack>
                    <Text
                      font="caption2"
                      fontDesign="monospaced"
                      foregroundStyle="secondaryLabel"
                      lineLimit={1}
                    >
                      #{c.serial.slice(-8)} · 到期 {c.expires > 0 ? `${certStat.dateStr} (${certStat.pillLabel})` : "未知"}
                    </Text>
                  </VStack>
                  <Spacer />
                  <Button
                    title="吊销"
                    role="destructive"
                    disabled={busy}
                    action={() => void handleRevokeCert(c)}
                  />
                </HStack>
              );
            })}
          </Section>
        ) : null}

        <Section
          header={<Text>Anisette v3 设备身份服务</Text>}
          footer={
            <Text font="caption2" foregroundStyle="tertiaryLabel">
              Anisette 仅提供匿名机器标识数据，绝不接触你的 Apple ID。自动优选模式会自动跳过不兼容节点。
            </Text>
          }
        >
          <Picker
            title="节点策略"
            value={chosenAnisette}
            onChanged={(val: string) => {
              setChosenAnisette(val);
              setChosenAnisetteServer(val === "auto" ? null : val);
            }}
          >
            <Text tag="auto">自动优选轮换（推荐）</Text>
            {allServers.map((s) => (
              <Text key={s} tag={s}>
                {s.replace(/^https?:\/\//, "")}
              </Text>
            ))}
          </Picker>

          <Button
            disabled={busy}
            action={() => void handleProbeAnisette()}
          >
            <HStack spacing={12}>
              <SettingsIconBadge systemName="antenna.radiowaves.left.and.right" tint="systemTeal" size={28} />
              <Text foregroundStyle="label">探测当前节点连通性</Text>
            </HStack>
          </Button>

          <HStack spacing={8}>
            <TextField
              title="添加自建节点 (https://...)"
              value={newServerUrl}
              onChanged={setNewServerUrl}
              keyboardType="URL"
              autocorrectionDisabled
              textInputAutocapitalization="never"
            />
            <Button
              title="添加"
              action={() => {
                try {
                  const added = addCustomAnisetteServer(newServerUrl);
                  setCustomServers(getAddedAnisetteServers());
                  setChosenAnisette(added);
                  setChosenAnisetteServer(added);
                  setNewServerUrl("");
                  setStatus(`已添加节点 ${added}`);
                  setIsError(false);
                } catch (e) {
                  setStatus(e instanceof Error ? e.message : String(e));
                  setIsError(true);
                }
              }}
            />
          </HStack>

          {customServers.map((u) => (
            <HStack
              key={u}
              trailingSwipeActions={{
                allowsFullSwipe: true,
                actions: [
                  <Button
                    key="rm"
                    title="移除"
                    systemImage="trash"
                    role="destructive"
                    action={() => {
                      removeCustomAnisetteServer(u);
                      setCustomServers(getAddedAnisetteServers());
                      setChosenAnisette(getChosenAnisetteServer() ?? "auto");
                    }}
                  />,
                ],
              }}
            >
              <Text font="caption" fontDesign="monospaced" lineLimit={1}>
                {u}
              </Text>
              <Spacer />
              <Button
                title="移除"
                role="destructive"
                action={() => {
                  removeCustomAnisetteServer(u);
                  setCustomServers(getAddedAnisetteServers());
                  setChosenAnisette(getChosenAnisetteServer() ?? "auto");
                }}
              />
            </HStack>
          ))}
        </Section>
      </List>
    </NavigationStack>
  );
}
