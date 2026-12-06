import { imBotSettings } from './ImBotSection.settings-search';
/**
 * HookConnectionsSection —— 「IM 机器人」页「官方」栏(Cindy 渠道)。
 * i18n key 刻意留在 settings.remoteControl.hook.* 命名空间(50+ 条 × 4 语言的
 * 纯搬家徒增 diff 与漏改风险)。
 * ---------------------------------------------------------------------------
 * 中心 slack-hook-server 的接入面(内置连接, 零凭证配置)。结构与「个人」栏
 * 对齐: 每个渠道一张 ImChannelSettingsCard 手风琴卡, 同刻最多展开一张 ——
 *
 *   - Slack 卡: 收起行 = 状态徽章 + 绑定摘要 + 总开关。开关即绑定: 开 = 连接,
 *     main 自动发起 Sign in with Slack(OIDC)弹系统浏览器; 关 = 解除绑定并
 *     断开(再开需重新授权)。展开区承载授权进度与「复制链接」兜底(远程控制
 *     时浏览器落被控机, 复制到本机完成授权, 规则 26)、未安装 App 引导、
 *     失败原因, 以及 multi-team 的 workspace 绑定列表(每绑定一行: team +
 *     用户 + 解绑; displaced 行给「重新绑定」; 「添加」入口仅 server 宣告
 *     multi-team 时显示);
 *   - toggle 视觉开态 = 绑定 confirmed(不是 enabled 意图): 连接中 / 授权中 /
 *     待安装等在途态一律显示为关, 进度由徽章与摘要承载 —— 开着但没绑定的
 *     样子会被误读为"已可用"。在途态再点 toggle = 取消本轮流程(关回)。
 *     打开渠道开关时自动展开对应卡, 让授权进度与兜底动作立即可见;
 *   - workspace 未装 App(failed + not-installed): 弹确认框问要不要安装,
 *     确认开安装授权页、等 server 装完自动补完绑定(免二次授权), 取消关回
 *     开关; 等待期显示引导行(安装/复制链接 + 等待提示);
 *   - Telegram 卡: 同构 —— 开关 + 状态徽章 + 关联动作(打开 bot / 加群 /
 *     解绑);
 *   - X 卡: 与 Telegram 卡同构(provider-neutral 状态机), 绑定走 X OAuth2
 *     授权页(open connect url / 复制链接), 无加群概念(动作按 binding.actions
 *     数据驱动, X 的 actions 里没有 add_to_group 自然不渲染);
 *   - 飞书 / Lark 卡: 同构, 绑定走应用的网页授权页, pending 时另显示一次性
 *     关联码(网页授权不可用的外部用户把它发给机器人); 服务端未宣告
 *     provider:feishu(组织还没配置飞书机器人)时给专门提示; 伙伴页不显示;
 *   - Discord 卡(官方, 与「个人」栏的 Discord bot 无关): 同构, 关联只靠一次性
 *     关联码 —— pending 时关联码放在动作行之前醒目显示, 用户私信给机器人或在
 *     Discord 里执行 /bind; 「添加到 Discord」只是添加应用。伙伴页不显示;
 *   - 工作目录映射内嵌在每张渠道卡的展开区: 目录清单**设备共享**(所有渠道
 *     同一份, 刻意设计, 任一卡里增删都作用于全部渠道), 运行偏好按渠道隔离,
 *     由所在卡决定读写哪个渠道的那份(Slack 多绑定时再叠 workspace 归属
 *     chip); 系统目录选择器添加, 别名可改, 变更即保存;
 *   - 状态经 onStatusChanged 推送实时刷新; 数据先取后渲染, 无 loading 态,
 *     状态迁移不增删提示行避免布局跳动(规则 7)。
 *
 * 颜色全部走主题 token; 状态徽章沿用「个人」栏的 --settings-badge-* 语义色。
 */

import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { SETTINGS_HINT, SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { Select } from '@/components/ui/select';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Check, ChevronDown, Plus, Trash2 } from 'lucide-react';

import { Switch } from '@/components/ui/switch';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { acknowledgeXUsage, isXUsageAcknowledged } from '@/state/xUsageNotice';
import { XUsageGuide } from './XUsageGuide';
import { CompanionXAssignment } from './CompanionXAssignment';
import {
  HOOK_BIND_REASON_ALREADY_BOUND,
  HOOK_BIND_REASON_APP_CHANGED,
  HOOK_BIND_REASON_NOT_INSTALLED,
  HOOK_CHAT_WORKSPACE_ALIAS,
  slackHookInstallUrl,
  type HookTeamBindingView,
  type ProviderHookView,
  type ProviderBindingView,
  type FeishuAppView,
  type SlackHookView,
} from '../../../shared/hookControlIpc';

/** provider-neutral 渠道卡覆盖的 provider(Slack 走 legacy 专属卡)。 */
type NeutralCardProvider = 'telegram' | 'x' | 'feishu' | 'discord';
import { useHookWorkspacePrefs, WorkspacePrefsEditor } from './HookWorkspacePrefsEditor';
import { HOOK_DEFAULT_PERMISSION_MODE } from './hookWorkspacePrefsLogic';
import { ImChannelSettingsCard } from './ImChannelSettingsCard';
import { ImProjectModelLinkRow } from './ImBotPageParts';
import { useImEntrancePlugins } from './ImPluginEntrances';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../../shared/pluginEngines';
import { ImReplyTargetField, type ImReplyTarget } from './ImReplyTargetField';
import { useBotProfiles } from '@/features/bots/botStore';
import { useSettingsSearchNavigation } from './SettingsSearchNavigation';
import { useSettingsTarget } from './settingsTarget';
import {
  TelegramBehaviorSettings,
} from './TelegramBehaviorSettings';

/** 「官方」栏的渠道手风琴卡(同刻最多展开一张, 交互对齐「个人」栏)。 */
export type CindyImCard = 'slack' | 'telegram' | 'x' | 'feishu' | 'discord';

/** 主页列表要的每个官方渠道的一行状态(可见性、是否已开、徽章文案)。 */
export type OfficialImSummary = Partial<Record<CindyImCard, {
  visible: boolean;
  enabled: boolean;
  linked: boolean;
  tone: ChannelBadgeTone;
  label: string;
  /** 交给的伙伴; null = 普通任务。 */
  companionBotId: string | null;
}>>;

/**
 * 「IM 机器人」新结构下的显示范围: list = 只算状态不显示(主页), 某个渠道 = 只显示那一张(聊天软件子页),
 * projects = 只显示「项目与模型」。不传 = 旧的整组显示(伙伴页的 X 等)。
 */
export type HookConnectionsShow = 'list' | CindyImCard | 'projects';

/** 渠道卡状态徽章的色调档(映射到「个人」栏同款 --settings-badge-* token)。 */
export type ChannelBadgeTone = 'ok' | 'progress' | 'attention' | 'error';

function badgeToneColor(tone: ChannelBadgeTone): string {
  switch (tone) {
    case 'ok':
      return 'var(--settings-badge-connected)';
    case 'progress':
      return 'var(--settings-badge-saved)';
    case 'error':
      return 'var(--settings-badge-error)';
    default:
      return 'var(--settings-badge-needs-config)';
  }
}

/** 传输状态 → 徽章色调(Slack 与 Telegram 的 status 同一枚举语义)。 */
function transportBadgeTone(status: SlackHookView['status']): ChannelBadgeTone {
  switch (status) {
    case 'connected':
      return 'ok';
    case 'connecting':
    case 'standby':
      return 'progress';
    case 'error':
      return 'error';
    default:
      return 'attention';
  }
}

/** 收起行状态徽章(结构与 FeishuBotSection 的状态 pill 逐字对齐)。 */
/** 收起行状态徽章(结构与 FeishuBotSection 的状态 pill 逐字对齐)。云实例设置的官方卡复用。 */
export function ChannelStatusBadge({ tone, label }: { tone: ChannelBadgeTone; label: string }) {
  const color = badgeToneColor(tone);
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full border border-[var(--settings-badge-border)] bg-[var(--settings-badge-bg)] px-2.5 py-1 text-11 font-medium"
      style={{
        letterSpacing: '0.12px',
        color: tone === 'ok' ? 'var(--settings-badge-connected-text)' : color,
      }}
      role="status"
      aria-live="polite"
    >
      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: color }} aria-hidden />
      {label}
    </span>
  );
}

/**
 * 单选组的方向键导航(WAI-ARIA radio group: 方向键同时移动焦点与选中项)。
 *
 * roving tabIndex 只解决"Tab 一次进组"; 组内换项必须靠方向键 —— 只给 tabIndex 的话
 * 键盘用户进组后就再也切不出去(review 指出)。禁用项(未落盘的新目录行)跳过。
 * 复用各项自己的 onClick 完成写入, 不在这里重复一条写路径。
 */
function handleRadioGroupKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
  // 单选组容器同时包着别名输入框与「换目录」按钮 —— 事件不是从 radio 冒上来的就一律
  // 放行。漏这一步会让在别名输入框里按 ←/→ 移动光标变成"焦点跳到相邻 radio 并点击它",
  // 于是用户改个名字就把默认工作目录换成了另一个(review 指出)。
  if ((e.target as HTMLElement).closest('[role="radio"]') === null) return;
  const forward = e.key === 'ArrowDown' || e.key === 'ArrowRight';
  const backward = e.key === 'ArrowUp' || e.key === 'ArrowLeft';
  if (!forward && !backward) return;
  const options = [
    ...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])'),
  ];
  if (options.length === 0) return;
  const current = options.indexOf(document.activeElement as HTMLButtonElement);
  // 焦点还不在任何一项上(例如刚点进容器): 从选中项开始, 没有选中项就从头。
  const from =
    current >= 0
      ? current
      : Math.max(
          0,
          options.findIndex((o) => o.getAttribute('aria-checked') === 'true'),
        );
  const next = options[(from + (forward ? 1 : -1) + options.length) % options.length];
  e.preventDefault();
  next.focus();
  next.click();
}

/**
 * 目录行头部的「设为默认工作目录」单选(row 形态; Telegram 用)。
 *
 * 视觉沿用 LanguageSection 的选中态范式与 --settings-menu-* 语义 token —— 双模式
 * 由 token 自动覆盖, 不写任何硬编码色; 选中用对勾, 与 DESIGN.md §16.3 协议 radio
 * 的仓内口径一致。模块级组件而非内联: 内联组件每次渲染都会重建类型导致子树
 * remount, 别名输入框会在输入中途失焦(同 renderProjectsSection 的理由)。
 */
function DefaultWorkspaceRadio({
  selected,
  label,
  onSelect,
  disabled = false,
}: {
  selected: boolean;
  label: string;
  onSelect: () => void;
  /** true = 这一行还没落盘, 不能当默认目录(别名尚未进 workspaces)。 */
  disabled?: boolean;
}) {
  return (
    <button data-setting-id={imBotSettings.cindy.id}
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={label}
      aria-disabled={disabled || undefined}
      disabled={disabled}
      title={label}
      tabIndex={selected ? 0 : -1}
      onClick={onSelect}
      className={cn(
        'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-colors',
        selected
          ? 'border-[var(--settings-menu-border-selected)] bg-[var(--settings-menu-bg-selected)] text-[var(--settings-menu-text-selected)]'
          : 'border-[var(--border-default)] text-transparent hover:border-[var(--settings-menu-border-selected)]',
        disabled && 'cursor-not-allowed opacity-40 hover:border-[var(--border-default)]',
      )}
    >
      <Check size={12} aria-hidden />
    </button>
  );
}

export function HookConnectionsSection({ companion, projectsOnly = false, show, onSummary }: {
  companion?: { id: string; name: string };
  /** Only the shared 「项目与模型」 block, for IM plugins where the Cindy group is not shown. */
  projectsOnly?: boolean;
  /** 只显示一部分(见 HookConnectionsShow); 同一页始终只挂一份, 状态与自动弹出的确认框不重复。 */
  show?: HookConnectionsShow;
  /** 每次各渠道状态变化时回报(主页列表用)。 */
  onSummary?: (summary: OfficialImSummary) => void;
} = {}) {
  const { t } = useTranslation();
  const imPlugins = useImEntrancePlugins();
  const { api } = useSettingsTarget();
  const hookControl = api.hookControl;
  const bots = useBotProfiles();
  const { entry, activation } = useSettingsSearchNavigation();
  /** 飞书不可用时的去向因身份而异: 组织成员找管理员, 个人账号没有管理员可找。 */
  const personalAccount = useOptionalAuthUser()?.membershipKind === 'personal';
  const [hook, setHook] = useState<SlackHookView | null>(null);
  /**
   * 渠道卡同刻最多展开一张(交互对齐「个人」栏 PersonalGroupContent), 默认
   * 全收起 —— 收起行自带状态徽章与绑定摘要。打开渠道开关时自动展开对应卡,
   * 让授权进度与兜底动作(复制链接 / 安装引导)立即可见。
   */
  const targetCard = (['slack', 'telegram', 'x', 'feishu', 'discord'] as const).find(
    (card) => entry?.targetId === 'cindy-im-' + card || entry?.fallbackTargetId === 'cindy-im-' + card,
  ) ?? null;
  const [expandedCard, setExpandedCard] = useState<CindyImCard | null>(companion ? 'x' : targetCard);
  const projectsSectionRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (targetCard) setExpandedCard(targetCard);
  }, [targetCard, activation]);
  const [companionPending, setCompanionPending] = useState(false);
  const [slackAuthActionPending, setSlackAuthActionPending] = useState(false);
  const slackAuthActionInFlightRef = useRef(false);
  const toggleCard = (card: CindyImCard) =>
    setExpandedCard((current) => (current === card ? null : card));
  /** Older IPC replies and server pushes must never overwrite a newer view transition. */
  const viewRevisionRef = useRef(0);
  /**
   * Confirmation dialogs outlive the render that opened them. Keep the latest
   * authoritative snapshot so a delayed confirmation cannot mutate a binding
   * that has since been replaced.
   */
  const hookRef = useRef<SlackHookView | null>(hook);
  hookRef.current = hook;

  const applyView = useCallback((view: SlackHookView) => {
    setHook(view);
  }, []);
  const applyPushedView = useCallback(
    (view: SlackHookView) => {
      viewRevisionRef.current += 1;
      applyView(view);
    },
    [applyView],
  );

  useEffect(() => {
    const requestedAtRevision = ++viewRevisionRef.current;
    void hookControl
      .get()
      .then((res) => {
        if (viewRevisionRef.current === requestedAtRevision) applyView(res.hook);
      })
      .catch(() => {});
    const unsubscribe = hookControl.onStatusChanged(applyPushedView);
    return () => {
      viewRevisionRef.current += 1;
      unsubscribe();
    };
  }, [applyPushedView, applyView]);

  /** Slack 授权相关动作共用一个门，避免开关/添加/重绑交叉点击创建多轮 OAuth。 */
  const runSlackAuthAction = useCallback(
    (
      action: () => Promise<{ hook: SlackHookView }>,
      errorKey:
        | 'settings.remoteControl.hook.toast.toggleFailed'
        | 'settings.remoteControl.hook.toast.actionFailed',
      expand = false,
    ) => {
      if (slackAuthActionInFlightRef.current) return;
      slackAuthActionInFlightRef.current = true;
      setSlackAuthActionPending(true);
      if (expand) setExpandedCard('slack');
      const requestedAtRevision = ++viewRevisionRef.current;
      void action()
        .then((res) => {
          if (viewRevisionRef.current === requestedAtRevision) applyView(res.hook);
        })
        .catch(() => toast.error(t(errorKey)))
        .finally(() => {
          slackAuthActionInFlightRef.current = false;
          setSlackAuthActionPending(false);
        });
    },
    [applyView, t],
  );

  /**
   * 开关即绑定(即时生效): 开 = 连接, main 连上后自动拉起浏览器 Slack 授权;
   * 关 = 解除绑定并断开(main 发 bind.revoke), 再开需重新授权。
   */
  const handleToggle = useCallback(
    (enabled: boolean) => {
      runSlackAuthAction(
        () => hookControl.setEnabled(enabled),
        'settings.remoteControl.hook.toast.toggleFailed',
        enabled,
      );
    },
    [runSlackAuthAction],
  );

  // ── (multi-team)派生视图 ────────────────────────────────────────────────
  // multiUi: 走多 workspace 列表 UI。serverMultiTeam 是权威信号; bindings 非空
  // 兜冷启动(serverFeatures 要 welcome 后才有, 缓存行先撑起列表, 避免连上一
  // 瞬间 UI 从单绑定样式跳成列表样式, 规则 7)。老 server 会在 welcome 时清掉
  // 缓存行, multiUi 自然回落。
  const multiUi = hook !== null && (hook.serverMultiTeam || hook.bindings.length > 0);
  const activeTeams = hook?.bindings.filter((b) => !b.displaced) ?? [];
  const communicationTeams = hook?.serverSlackCommunications ? hook.bindings.filter((b) => b.communicationsEnabled !== undefined) : [];
  const displacedCount = hook?.bindings.filter((b) => b.displaced && b.communicationsEnabled === undefined).length ?? 0;
  /** 状态行「(M 个待处理)」= 在途/终止态授权 + displaced 行。 */
  const pendingIssueCount = (hook !== null && hook.pendingBind !== null ? 1 : 0) + displacedCount;

  /** (multi-team)绑定动作 IPC 的统一收口(应用快照 + 失败 toast)。 */
  const [selectingWorkingDevice, setSelectingWorkingDevice] = useState(false);
  const workingSelectionSequence = useRef(0);
  const selectingWorkingBindingId = useRef<string | null>(null);
  const selectWorkingDevice = async (bindingId?: string) => {
    const sequence = ++workingSelectionSequence.current;
    selectingWorkingBindingId.current = bindingId ?? hookRef.current?.feishu.binding?.bindingId ?? null;
    setSelectingWorkingDevice(true);
    try {
      if (bindingId === undefined) await hookControl.providerBindSelect('feishu');
      else await hookControl.providerBindSelect('feishu', bindingId);
      if (mountedRef.current && workingSelectionSequence.current === sequence) {
        toast.success(t('settings.remoteControl.hook.feishu.workingDeviceSet'));
      }
    } catch {
      if (mountedRef.current && workingSelectionSequence.current === sequence) {
        toast.error(t('settings.remoteControl.hook.toast.actionFailed'));
      }
    } finally {
      if (mountedRef.current && workingSelectionSequence.current === sequence) {
        selectingWorkingBindingId.current = null;
        setSelectingWorkingDevice(false);
      }
    }
  };

  const runHookAction = useCallback(
    (
      action: () => Promise<{ hook: SlackHookView }>,
      options?: { localizedErrorOnly?: boolean },
    ) => {
      const requestedAtRevision = ++viewRevisionRef.current;
      void action()
        .then((res) => {
          if (viewRevisionRef.current === requestedAtRevision) applyView(res.hook);
        })
        .catch((err: unknown) => {
          const localizedFallback = t('settings.remoteControl.hook.toast.actionFailed');
          toast.error(
            options?.localizedErrorOnly
              ? localizedFallback
              : (extractIpcError(err)?.message ?? localizedFallback),
          );
        });
    },
    [applyView, t],
  );

  /** Terminal Slack authorization states restart through the matching main-process flow. */
  const handleReauthorize = useCallback(
    (mode: 'enable' | 'add' | 'rebind' | 'communications', teamId?: string) => {
      const action =
        mode === 'communications' && teamId
          ? () => hookControl.setSlackCommunications(teamId, true)
          : mode === 'enable'
          ? () => hookControl.setEnabled(true)
          : mode === 'rebind' && teamId
            ? () => hookControl.rebindTeam(teamId)
            : () => hookControl.addBinding();
      runSlackAuthAction(action, 'settings.remoteControl.hook.toast.actionFailed', true);
    },
    [runSlackAuthAction],
  );

  /**
   * 默认工作目录写入(Telegram / X / 飞书)。
   *
   * 生效顺序恒为 **会话显式映射 > 这里的默认值 > 「对话」**, 判定在 hook server。
   * X 一次交互只允许回一条公开推文, 没有承载目录选择面板的位置; Telegram 虽有
   * inline keyboard 可以当场 /workspace, 但那是**每会话各自**设的 —— 用户在设置页
   * 绑好目录后进一个新群, agent 仍在无仓库模式跑, 与他的预期不符。
   */
  const setProviderDefaultWorkspace = useCallback(
    async (provider: NeutralCardProvider, alias: string | null) => {
      try {
        const requestedAtRevision = ++viewRevisionRef.current;
        const res = await hookControl.setProviderDefaultWorkspace(
          provider,
          alias,
        );
        if (viewRevisionRef.current === requestedAtRevision) applyView(res.hook);
      } catch (err) {
        toast.error(
          extractIpcError(err)?.message ?? t('settings.remoteControl.hook.toast.saveFailed'),
        );
      }
    },
    [applyView, t],
  );

  const handleLifecycleAnnouncementToggle = useCallback(
    (enabled: boolean) => {
      runHookAction(() => hookControl.setLifecycleAnnouncement(enabled), {
        localizedErrorOnly: true,
      });
    },
    [runHookAction],
  );

  // "等安装"确认框: binding 转入 failed + not-installed(且开关开着)时弹一次 ——
  // 确认则打开安装授权页(装完 server 自动补完绑定、推 confirmed, 免二次授权);
  // 取消则关回开关(无事发生; main 的关分支会发 bind.revoke, 作废 server 侧
  // 等安装登记, 之后即使有人装了 App 也不会偷偷绑上)。multi-team 下取消只作废
  // 这次"添加 workspace"尝试(cancelPendingBind), 不动总开关与既有绑定。
  // ref 记录已弹, 只在 false→true 转变沿弹一次, 状态广播的重渲染不重复弹。
  const { confirm } = useConfirmDialog();
  const installPromptShownRef = useRef(false);
  const awaitingInstall =
    hook !== null &&
    hook.enabled &&
    hook.binding?.state === 'failed' &&
    hook.binding?.reason === HOOK_BIND_REASON_NOT_INSTALLED;
  /**
   * 确认框是异步的, 弹着期间状态可能已翻页(典型: 用户已在浏览器里装完 App,
   * server 推回 confirmed): 确认/取消回调只能对"仍在等安装"的现状生效 ——
   * 陈旧弹窗上点「取消」不得误杀刚建立的绑定, 点「安装」也不再重复开安装页。
   * 用 ref 存最新值, 避免回调闭包捕获弹窗时刻的旧快照。
   */
  const awaitingInstallRef = useRef(false);
  awaitingInstallRef.current = awaitingInstall;
  // 安装链接: 优先 server 按 workspace 定制的(带 team 参数, 安装页预选到刚
  // 授权的工作区), 老 server 不下发时回退通用 /slack/install
  const installUrl =
    hook?.binding?.installUrl ?? (hook !== null ? slackHookInstallUrl(hook.url) : null);
  /**
   * The confirmation can remain open while a push changes the binding mode or
   * custom install URL. Read those values at decision time instead of acting
   * on the render that originally opened the dialog.
   */
  const installTargetKey = JSON.stringify({
    multiUi,
    pendingTeamId: hook?.pendingBind?.teamId ?? null,
    slackUserId: hook?.binding?.slackUserId ?? null,
  });
  const installDecisionRef = useRef({ installUrl, multiUi, targetKey: installTargetKey });
  installDecisionRef.current = { installUrl, multiUi, targetKey: installTargetKey };
  /** Invalidates a dialog when its failed bind attempt ends, even if a later attempt targets the same team. */
  const installPromptGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (!awaitingInstall) {
      installPromptGenerationRef.current += 1;
      installPromptShownRef.current = false;
      return;
    }
    if (installPromptShownRef.current) return;
    installPromptShownRef.current = true;
    void (async () => {
      const promptGeneration = ++installPromptGenerationRef.current;
      const targetKey = installDecisionRef.current.targetKey;
      const ok = await confirm({
        title: t('settings.remoteControl.hook.notInstalled.confirmTitle'),
        description: t('settings.remoteControl.hook.notInstalled.confirmDescription'),
        confirmText: t('settings.remoteControl.hook.notInstalled.confirmInstall'),
        cancelText: t('settings.remoteControl.hook.notInstalled.confirmCancel'),
      });
      // 弹窗期间状态已翻页(装完自动 confirmed / 超时弹回)则本次选择作废:
      // 取消不关刚绑好的开关, 确认不重复开安装页
      if (
        !mountedRef.current ||
        !awaitingInstallRef.current ||
        installPromptGenerationRef.current !== promptGeneration
      ) {
        return;
      }
      const decision = installDecisionRef.current;
      // A single attempt may receive a more specific install URL after the
      // dialog opens, so consume the latest URL. A different target identity,
      // however, belongs to another authorization attempt and must not inherit
      // this stale confirmation.
      if (decision.targetKey !== targetKey) return;
      if (ok) {
        if (decision.installUrl) void window.electronAPI.openExternal(decision.installUrl);
      } else if (decision.multiUi) {
        // multi-team: 取消只作废这次"添加 workspace"尝试, 既有绑定不受影响
        runSlackAuthAction(
          () => hookControl.cancelPendingBind(),
          'settings.remoteControl.hook.toast.actionFailed',
        );
      } else {
        handleToggle(false);
      }
    })();
  }, [awaitingInstall, confirm, handleToggle, runSlackAuthAction, t]);

  /**
   * X 的「用法与公开风险」确认门:绑定成功那一刻拦一次, 让用户明确点过「我明白」。
   *
   * 为什么不只靠卡内那一节:X 的回复是**公开推文**, 而且所有 X 任务都落在用户设的默认
   * 工作目录里(agent 能读写其中文件, 结论会公开回帖)—— 这两条后果只写在展开区里,
   * 不展开的人就永远看不到, 而它们恰恰是开启前就该知道的。
   *
   * 只在「未确认 → confirmed」那一沿弹一次:
   *   - promptedPrincipalRef 记住正在弹或已弹过的 principalId, 状态广播导致的重渲染
   *     不重复弹(同上方"等安装"确认框的 ref 用法);
   *   - 记账落在 principalId 上, 所以换绑到另一个 X 账号会再确认一次(新账号 = 新的
   *     公开面), 同账号解绑重绑则不打扰;
   *   - **只有真的点了「我明白」才记账**。confirm-dialog 在 Esc / 点遮罩时 resolve 成
   *     cancel(即 ok=false), 那种情况下用户并没有读到告知, 下次仍该弹。
   */
  const xBinding = hook?.x?.binding ?? null;
  const xConfirmedPrincipalId =
    xBinding !== null && xBinding.state === 'confirmed' ? xBinding.principalId : null;
  const promptedXPrincipalRef = useRef<string | null>(null);
  useEffect(() => {
    if (xConfirmedPrincipalId === null) {
      // 解绑 / 转入非 confirmed: 清掉本沿的记录, 下次绑定成功可以重新判定
      promptedXPrincipalRef.current = null;
      return;
    }
    if (promptedXPrincipalRef.current === xConfirmedPrincipalId) return;
    if (isXUsageAcknowledged(xConfirmedPrincipalId)) return;
    promptedXPrincipalRef.current = xConfirmedPrincipalId;
    void (async () => {
      const ok = await confirm({
        title: t('settings.remoteControl.hook.x.guide.ackTitle'),
        content: <XUsageGuide companion={!!hookRef.current?.x.companionBotId} />,
        confirmText: t('settings.remoteControl.hook.x.guide.ackConfirm'),
        showCancel: false,
        // 主操作非破坏性(只是"我明白"), 焦点直接落在它上面
        autoFocusConfirm: true,
        maxWidth: 520,
      });
      if (!ok) {
        // Esc / 遮罩关掉 = 没读到, 允许下次再弹
        if (promptedXPrincipalRef.current === xConfirmedPrincipalId) {
          promptedXPrincipalRef.current = null;
        }
        return;
      }
      // 卸载后也照常落盘: 用户确实点过了, 少记一次会让他下次再被拦一遍
      acknowledgeXUsage(xConfirmedPrincipalId);
    })();
  }, [xConfirmedPrincipalId, confirm, t]);

  /**
   * 添加项目: 选一个本机文件夹, 登记进项目列表。机器人可选的项目就是侧栏的本机项目,
   * 所以它同时出现在侧栏里; 改名、移除在侧栏做, 这里跟着变。
   */
  const handleAddProject = async () => {
    const res = await api.showOpenDirectoryDialog();
    if (res.canceled || !res.path) return;
    try {
      const requestedAtRevision = ++viewRevisionRef.current;
      const added = await hookControl.addProject(res.path as string);
      if (viewRevisionRef.current === requestedAtRevision) applyView(added.hook);
    } catch {
      toast.error(t('settings.remoteControl.hook.toast.addProjectFailed'));
    }
  };

  // 项目清单与侧栏共用; 每个项目的模型与权限所有官方机器人共用一份。
  const projectPrefsState = useHookWorkspacePrefs();

  /** 复制授权链接(远程控制兜底: 到本机浏览器打开, 规则 26)。 */
  const handleCopyLink = async () => {
    const url = hook?.binding?.authorizeUrl;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast.success(t('settings.remoteControl.hook.binding.copied'));
    } catch {
      /* 剪贴板不可用时静默(极少见); 本机场景浏览器已自动弹出, 不阻断 */
    }
  };

  /** 复制 App 安装链接(未安装引导行的远程控制兜底, 规则 26)。 */
  const handleCopyInstallLink = async () => {
    if (installUrl === null) return;
    try {
      await navigator.clipboard.writeText(installUrl);
      toast.success(t('settings.remoteControl.hook.binding.copied'));
    } catch {
      /* 剪贴板不可用时静默; 本机场景「安装 Slack App」按钮即可直达 */
    }
  };

  const handleProviderToggle = (provider: NeutralCardProvider, enabled: boolean) => {
    if (enabled) setExpandedCard(provider);
    runHookAction(() => hookControl.setProviderEnabled(provider, enabled));
  };

  const handleProviderOpen = (
    provider: NeutralCardProvider,
    action: 'connect' | 'provider' | 'add-to-group',
    scopeId?: string,
  ) => {
    void (scopeId
      ? hookControl.openProviderAction(provider, action, scopeId)
      : hookControl.openProviderAction(provider, action))
      .catch((err: unknown) => {
        toast.error(
          extractIpcError(err)?.message ?? t('settings.remoteControl.hook.toast.actionFailed'),
        );
      });
  };

  const handleCopyProviderLink = async (provider: NeutralCardProvider) => {
    const url = hook?.[provider].binding?.connectUrl;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast.success(t('settings.remoteControl.hook.binding.copied'));
    } catch {
      toast.error(t('settings.remoteControl.hook.toast.actionFailed'));
    }
  };

  /** 复制关联码(飞书: 网页授权不可用时的兜底; Discord: 唯一的关联方式)。 */
  const handleCopyBindCode = async (provider: 'feishu' | 'discord') => {
    const code = hook?.[provider].binding?.bindCode;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      toast.success(t(`settings.remoteControl.hook.${provider}.bindCode.copied`));
    } catch {
      toast.error(t('settings.remoteControl.hook.toast.actionFailed'));
    }
  };

  const handleProviderUnlink = async (provider: NeutralCardProvider, selectedBindingId?: string) => {
    const targetBindingId = selectedBindingId ?? (
      hook?.[provider].binding?.state === 'confirmed' ? hook[provider].binding.bindingId : null);
    if (targetBindingId === null) return;
    const ok = await confirm({
      title: t(`settings.remoteControl.hook.${provider}.unlinkConfirmTitle`),
      description: t(`settings.remoteControl.hook.${provider}.unlinkConfirmDescription`),
      confirmText: t(`settings.remoteControl.hook.${provider}.unlink`),
      cancelText: t('settings.remoteControl.hook.notInstalled.confirmCancel'),
    });
    const currentView = hookRef.current?.[provider];
    const currentBinding = selectedBindingId === undefined ? currentView?.binding
      : currentView?.bindings?.find((row) => row.bindingId === selectedBindingId);
    if (
      !ok ||
      !mountedRef.current ||
      currentBinding?.state !== 'confirmed' ||
      currentBinding.bindingId !== targetBindingId
    ) {
      return;
    }
    if (provider === 'feishu' && selectingWorkingBindingId.current === targetBindingId) {
      selectingWorkingBindingId.current = null;
      ++workingSelectionSequence.current;
      setSelectingWorkingDevice(false);
    }
    runHookAction(() => selectedBindingId === undefined
      ? hookControl.providerBindRevoke(provider)
      : hookControl.providerBindRevoke(provider, selectedBindingId));
  };

  /**
   * (multi-team)解绑某 workspace: 走确认弹窗(危险操作文案)。displaced 行的
   * "删除"同一入口 —— main 区分 Bot 解绑、通讯专用授权撤销与旧 server 缓存。
   * 确认文案按行状态和服务端能力取。
   */
  const handleRemoveBinding = async (b: HookTeamBindingView) => {
    const target = {
      teamId: b.teamId,
      slackUserId: b.slackUserId,
      displaced: b.displaced,
      communicationsEnabled: b.communicationsEnabled,
      serverSlackCommunications: hook?.serverSlackCommunications,
    };
    const teamLabel = b.teamName ?? b.teamId;
    const ok = await confirm({
      title: t('settings.remoteControl.hook.multi.removeConfirmTitle', { team: teamLabel }),
      description: b.displaced
        ? t(hook?.serverSlackCommunications
            ? 'settings.remoteControl.hook.multi.removeCommunicationsConfirmDescription'
            : 'settings.remoteControl.hook.multi.removeDisplacedConfirmDescription')
        : t('settings.remoteControl.hook.multi.removeConfirmDescription', { team: teamLabel }),
      confirmText: t('settings.remoteControl.hook.multi.removeConfirm'),
      cancelText: t('settings.remoteControl.hook.notInstalled.confirmCancel'),
    });
    // 确认授权撤销后不能因重连旧节点而降级为仅删除本地缓存。
    const currentHook = hookRef.current;
    const stillSameBinding =
      currentHook?.serverSlackCommunications === target.serverSlackCommunications &&
      currentHook?.bindings.some(
        (current) =>
          current.teamId === target.teamId &&
          current.slackUserId === target.slackUserId &&
          current.displaced === target.displaced &&
          current.communicationsEnabled === target.communicationsEnabled,
      );
    if (!ok || !mountedRef.current || !stillSameBinding) return;
    runHookAction(() => hookControl.revokeTeam(target.teamId));
  };

  const pendingSummaryRef = useRef<OfficialImSummary | null>(null);
  const reportedSummaryRef = useRef('');
  useEffect(() => {
    const summary = pendingSummaryRef.current;
    if (!summary || !onSummary) return;
    const key = JSON.stringify(summary);
    if (key === reportedSummaryRef.current) return;
    reportedSummaryRef.current = key;
    onSummary(summary);
  });

  // 数据未就绪不渲染任何内容(规则 7: 无 loading 态、不闪空状态)
  if (hook === null) return null;

  const bindingState = hook.binding?.state ?? 'none';
  /**
   * toggle 视觉开态:
   *   - 单绑定(老 server): 绑定已确认(连接 + 绑定齐备才算"开") —— enabled 只是
   *     持久化的意图, 连接中 / 授权中 / 待安装期间开关显示为关;
   *   - multi-team: 有 Bot 绑定或通讯授权（含显式关闭）即算"开"；仅有展示缓存
   *     不算稳定连接，首次授权中仍显示关+「授权中…」。
   * 两种模式都用绑定快照而非连接态承载开态 —— 断线重连的瞬时抖动不弹开关
   * (连接状态由左侧状态点与状态行表达, 规则 7 不跳变)。
   */
  const toggleChecked = multiUi
    ? hook.enabled && (activeTeams.length > 0 || communicationTeams.length > 0)
    : hook.enabled && hook.binding?.state === 'confirmed';
  /** 在途态(意图已开但尚无可用绑定): 此时再点 toggle = 取消本轮流程(关回)。 */
  const toggleInProgress = hook.enabled && !toggleChecked;
  /** 授权检出 workspace 未安装 App: 走专属安装引导行(结构化 reason, 规则 9)。
   *  multi-team 下 hook.binding 是 pendingBind 的 legacy 映射, 判据通用。 */
  const isNotInstalled =
    bindingState === 'failed' && hook.binding?.reason === HOOK_BIND_REASON_NOT_INSTALLED;
  /** 失败/被顶态: 用一行错误说明呈现(而非并进顶部状态行)。 */
  const isBindingFailure =
    bindingState === 'denied' ||
    bindingState === 'expired' ||
    bindingState === 'failed' ||
    bindingState === 'revoked';
  // 顶部状态行的绑定态独立于 transport: 已绑定账号在重连/错误/待机时仍是已绑定。
  // 失败态走下方错误行; "等安装"单独给「待安装 App」。multi-team 分支:
  // 单个绑定沿用「已绑定 {team} @{user}」; 多个绑定/有待处理项给数量摘要。
  const bindingLabel = multiUi
    ? activeTeams.length === 1 && pendingIssueCount === 0
      ? t('settings.remoteControl.hook.statusBoundTeam', {
          name: activeTeams[0].slackUserName ?? activeTeams[0].slackUserId,
          team: activeTeams[0].teamName ?? activeTeams[0].teamId,
        })
      : activeTeams.length > 0
        ? `${t('settings.remoteControl.hook.multi.statusWorkspaces', { count: activeTeams.length })}${
            pendingIssueCount > 0
              ? t('settings.remoteControl.hook.multi.statusPendingSuffix', {
                  count: pendingIssueCount,
                })
              : ''
          }`
        : hook.pendingBind?.state === 'pending'
          ? t('settings.remoteControl.hook.authorizing')
          : isNotInstalled
            ? t('settings.remoteControl.hook.notInstalled.status')
            : communicationTeams.length > 0
              ? t(communicationTeams.some((b) => b.communicationsEnabled)
                  ? 'settings.remoteControl.hook.multi.communicationsActive'
                  : 'settings.remoteControl.hook.multi.communicationsInactive')
              : t('settings.remoteControl.hook.statusUnbound')
    : bindingState === 'confirmed'
      ? hook.binding?.teamName
        ? t('settings.remoteControl.hook.statusBoundTeam', {
            name: hook.binding?.slackUserName ?? hook.binding?.slackUserId ?? '',
            team: hook.binding.teamName,
          })
        : t('settings.remoteControl.hook.statusBound', {
            name: hook.binding?.slackUserName ?? hook.binding?.slackUserId ?? '',
          })
      : bindingState === 'pending'
        ? t('settings.remoteControl.hook.authorizing')
        : isNotInstalled
          ? t('settings.remoteControl.hook.notInstalled.status')
          : t('settings.remoteControl.hook.statusUnbound');
  /**
   * Slack 卡收起行摘要: 关闭态且本地还留有绑定(multi-team 关开关不清绑定)
   * 时给「已关闭 · N 个 workspace 绑定已保留」, 其余用绑定摘要(连接状态由
   * 徽章单独承载, 不再拼接)。
   */
  const slackBindingSummary =
    !hook.enabled && multiUi && hook.bindings.length > 0
      ? t('settings.remoteControl.hook.multi.statusOffKept', { count: hook.bindings.length })
      : bindingLabel;
  const slackSummary = t('settings.remoteControl.hook.accountStatus', {
    status: slackBindingSummary ?? t('settings.remoteControl.hook.statusUnbound'),
  });
  // transport 的稳定错误标识换成人话；其它瞬时网络错误保留原文供诊断。
  const errorText =
    hook.lastError === 'not logged in'
      ? t('settings.remoteControl.hook.loginRequired')
      : hook.lastError;
  /** A connected server socket is usable only after the account is linked. */
  const connectionBadge = (
    status: SlackHookView['status'],
    linked: boolean,
    linking: boolean,
    unboundLabel: string,
  ): { tone: ChannelBadgeTone; label: string } => {
    if (status === 'connected' && !linked) {
      return linking
        ? { tone: 'progress', label: t('settings.remoteControl.hook.authorizing') }
        : { tone: 'attention', label: unboundLabel };
    }
    return {
      tone: transportBadgeTone(status),
      label: t(`settings.remoteControl.hook.status.${status}`),
    };
  };
  const slackBadge = connectionBadge(
    hook.enabled ? hook.status : 'disabled',
    toggleChecked,
    hook.enabled && (bindingState === 'pending' || hook.pendingBind?.state === 'pending'),
    t(isNotInstalled
      ? 'settings.remoteControl.hook.notInstalled.status'
      : 'settings.remoteControl.hook.statusUnbound'),
  );
  /**
   * provider-neutral 渠道卡(Telegram / X)的派生展示状态。i18n 前缀按
   * provider 取 settings.remoteControl.hook.<provider>.*, 两块 key 结构平行。
   */
  const providerCardState = (provider: NeutralCardProvider, view: ProviderHookView) => {
    const binding = view.binding;
    const actions = binding?.actions ?? [];
    const state = binding?.state ?? 'none';
    // A configured endpoint is the rollout gate. Capability negotiation starts
    // only after the user enables the provider, so the disabled card cannot
    // depend on an already-received welcome to become discoverable.
    const visible = view.url.length > 0 || view.capabilityPending || view.available || view.enabled;
    const confirmed = state === 'confirmed';
    const inProgress = view.enabled && (state === 'pending' || state === 'awaiting_confirmation');
    const canStartLink =
      (view.multiBindAvailable === true && state === 'confirmed') ||
      state === 'none' ||
      ((state === 'failed' ||
        state === 'denied' ||
        state === 'expired' ||
        state === 'revoked' ||
        state === 'superseded') &&
        actions.includes('retry'));
    // The switch represents provider ingress, not only the final bind state.
    // Keep it on while the provider is waiting for confirmation so clicking it
    // is an unsurprising cancel/disable action.
    const toggleChecked = view.enabled;
    /** Show connection/capability failures first; a live socket alone is not linked. */
    const badge: { tone: ChannelBadgeTone; label: string } = !view.enabled
      ? { tone: 'attention', label: t(`settings.remoteControl.hook.${provider}.status.disabled`) }
      : view.status === 'error'
        ? { tone: 'error', label: t('settings.remoteControl.hook.status.error') }
        : view.capabilityPending
          ? {
              tone: 'progress',
              label: t(`settings.remoteControl.hook.${provider}.status.checking`),
            }
          : !view.available
            ? {
                tone: 'attention',
                label: t(
                  provider === 'feishu' && personalAccount
                    ? 'settings.remoteControl.hook.feishu.status.unavailablePersonal'
                    : `settings.remoteControl.hook.${provider}.status.unavailable`,
                ),
              }
            : connectionBadge(
                view.status, confirmed || (view.multiBindAvailable === true && (view.bindings?.length ?? 0) > 0), inProgress,
                t(`settings.remoteControl.hook.${provider}.status.none`),
              );
    /** 绑定态一行(收起行摘要与展开区共用文案)。 */
    const linkedAccounts = provider === 'feishu' && view.applications?.length ? view.bindings ?? [] : [];
    const linkedBots = new Set(linkedAccounts.map((account) => account.scopeId)).size;
    const bindingLine = view.enabled && view.available && linkedBots > 0
      ? t('settings.remoteControl.hook.feishu.linkedBotsSummary', { bots: linkedBots, accounts: linkedAccounts.length })
      : view.enabled && view.multiBindAvailable && (view.bindings?.length ?? 0) > 0 && state === 'confirmed'
      ? t('settings.remoteControl.hook.feishu.linkedAccounts', { count: view.bindings!.length })
      : view.enabled && view.available && !view.capabilityPending && view.status === 'connected' &&
      state !== 'none' && state !== 'revoked'
        ? confirmed
          ? t(`settings.remoteControl.hook.${provider}.status.confirmed`, {
              user: binding?.principalName ?? binding?.principalId ?? '',
              bot: binding?.scopeName ?? '',
            })
          : provider === 'feishu' &&
              state === 'superseded' &&
              binding?.reason === HOOK_BIND_REASON_APP_CHANGED
            ? // 换的是飞书应用, 不是电脑: 通用的「已关联到另一台设备」会让人去找另一台电脑。
              t('settings.remoteControl.hook.feishu.status.appChanged')
            : t(`settings.remoteControl.hook.${provider}.status.${state}`)
        : null;
    const errorText =
      view.lastError === 'not logged in'
        ? t('settings.remoteControl.hook.loginRequired')
        : view.lastError;
    return {
      binding,
      actions,
      state,
      visible,
      confirmed,
      inProgress,
      canStartLink,
      toggleChecked,
      badge,
      bindingLine,
      errorText,
    };
  };
  const workdirCount = Object.keys(hook.workspaces).length;
  const hasActiveSlackBinding = multiUi
    ? activeTeams.length > 0
    : hook.binding?.state === 'confirmed';

  // 旧 main 快照尚无 discord 字段时按未开启处理(同 renderProviderCard 的兜底)。
  const discordView = hook.discord as ProviderHookView | undefined;
  // 默认项目只对没有「先选项目」这一步的渠道有意义(Slack 在每个频道里各自选)。
  const projectsDefaultApplies =
    hook.telegram.enabled || hook.feishu.enabled || discordView?.enabled === true ||
    (hook.x.enabled && !hook.x.companionBotId);
  // IM 插件(声明 imEntrance)读的也是这一份: 只装了插件、没开官方机器人时也要能改。
  const pluginsShareProjects = !companion && imPlugins.length > 0;
  const projectsSectionVisible = hook.enabled || projectsDefaultApplies || pluginsShareProjects;
  // 新结构里默认项目在各官方机器人子页的「项目」下拉里选, 「项目与模型」页只管每个项目的模型与权限
  // (2026-11-24 用户: 内页只要能选项目); 旧的整页视图(无 show)仍在表里用单选选默认。
  const tablePicksDefault = projectsDefaultApplies && show !== 'projects';
  // 默认项目所有官方机器人共用一个(main 侧读写时已对齐), 任取一处的值即可。
  const sharedDefaultWorkspace =
    hook.feishu.defaultWorkspace ?? hook.telegram.defaultWorkspace ?? hook.x.defaultWorkspace ??
    discordView?.defaultWorkspace ?? null;
  const setSharedDefaultWorkspace = (alias: string | null) =>
    void setProviderDefaultWorkspace('feishu', alias);

  /**
   * 官方机器人子页的「项目」下拉 + 「模型与权限」直达行: 只选新任务放进哪个项目, 模型与权限一键进「项目与模型」改。
   * 默认项目所有官方机器人共用一个(Slack 在频道里各自选, 不显示这一行)。
   */
  const renderOfficialProjectRow = () => {
    const label = t('settings.imBot.rows.project');
    const current = sharedDefaultWorkspace ?? HOOK_CHAT_WORKSPACE_ALIAS;
    const options = [
      { value: HOOK_CHAT_WORKSPACE_ALIAS, label: t('settings.imBot.rows.projectDialogue') },
      ...Object.keys(hook.workspaces).map((name) => ({ value: name, label: name })),
    ];
    const effectiveModel = projectPrefsState.prefsFor(current).model;
    const displayName = sharedDefaultWorkspace ?? t('settings.tina.chat.title');
    const modelSummary = effectiveModel
      ? (effectiveModel === PLUGIN_ENGINE_DEFAULT_MODEL ? t('newChat.pluginEngines.defaultModel') : effectiveModel)
      : t('settings.imBot.rows.projectModelFollow', { name: displayName });
    return (
      <>
        <SettingsRow
          wrap
          title={label}
          hint={t(sharedDefaultWorkspace ? 'settings.imBot.rows.officialProjectHint' : 'settings.imBot.rows.officialProjectDialogueHint')}
          trailing={<Select data-setting-id={imBotSettings.cindy.id} label={label} value={current} options={options} width="sm"
            onValueChange={(value) => setSharedDefaultWorkspace(value === HOOK_CHAT_WORKSPACE_ALIAS ? null : value)} />}
        />
        <ImProjectModelLinkRow summary={modelSummary} settingId={imBotSettings.cindy.id} />
      </>
    );
  };
  /** 默认项目的权限是完全访问(从没设过也是)时把后果说出来: 群里任何人 @ 机器人都会落到它里面。 */
  const officialDefaultFullAccess = () =>
    projectPrefsState.editable &&
    (projectPrefsState.prefsFor(sharedDefaultWorkspace ?? HOOK_CHAT_WORKSPACE_ALIAS).permissionMode ?? HOOK_DEFAULT_PERMISSION_MODE) ===
      HOOK_DEFAULT_PERMISSION_MODE;

  /** 渠道卡里指向「项目与模型」的那一行: 以前这块在每张卡里, 现在整页只有一处。 */
  const sharedSettingsPointer = (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-[var(--border-default)] pt-3 text-12 leading-[1.45] text-[var(--text-secondary)]">
      <span>{t('settings.remoteControl.hook.form.sharedSettingsPointer')}</span>
      <Button
        data-settings-search-action="Scroll to the shared projects and models settings"
        variant="secondary"
        size="xs"
        compact
        type="button"
        onClick={() => projectsSectionRef.current?.scrollIntoView({ block: 'start' })}
      >
        {t('settings.remoteControl.hook.form.sharedSettingsPointerAction')}
      </Button>
    </div>
  );

  /** 「项目与模型」里的一行: 左边项目名与目录, 右边模型与权限; 窄的时候控件掉到名称下面。 */
  const renderProjectRow = (alias: string, title: string, hint: string, selected: boolean, onSelect: () => void) => (
    <SettingsRow
      key={alias}
      wrap
      lead={
        tablePicksDefault ? (
          <DefaultWorkspaceRadio
            selected={selected}
            label={t('settings.remoteControl.hook.form.defaultWorkspaceRadioAria', { name: title })}
            onSelect={onSelect}
          />
        ) : undefined
      }
      title={
        <span data-setting-id={imBotSettings.cindy.id} title={title}>
          {title}
        </span>
      }
      tag={
        tablePicksDefault && selected
          ? t('settings.remoteControl.hook.form.defaultProjectTag')
          : undefined
      }
      hint={
        <span className="line-clamp-2 [overflow-wrap:anywhere]" title={hint}>
          {hint}
        </span>
      }
      trailing={
        // 模型面板与选择框同宽: 选择框太窄会把面板里的模型名截断, 所以这一侧给足宽度。
        <div className="min-w-0 max-w-[560px] flex-[2_1_440px]">
          <WorkspacePrefsEditor alias={alias} state={projectPrefsState} />
        </div>
      }
    />
  );

  /**
   * 「项目与模型」区块(整页只有一处, 在各渠道卡之后): 列的就是侧栏的本机项目, 每个项目的
   * 模型与权限、以及默认项目, 所有官方机器人共用一份 —— 不再按渠道各配一遍。
   * 放在渠道卡之后: 第一次打开某个机器人的开关时它才出现, 出现在下方不会把正在操作的卡顶走;
   * 项目再多也不会把「连接机器人」压到屏幕外。
   * 用普通函数而非内联子组件渲染: 内联组件每次渲染都会重建类型导致子树 remount。
   */
  const renderProjectsSection = () => {
    const defaultAlias = sharedDefaultWorkspace ?? HOOK_CHAT_WORKSPACE_ALIAS;
    // 默认项目的权限是完全访问(从没设过也是)时把后果说出来: 群里任何人 @ 机器人都会落到它里面。
    const defaultFullAccess =
      tablePicksDefault &&
      projectPrefsState.editable &&
      (projectPrefsState.prefsFor(defaultAlias).permissionMode ?? HOOK_DEFAULT_PERMISSION_MODE) ===
        HOOK_DEFAULT_PERMISSION_MODE;
    return (
      <section
        ref={projectsSectionRef}
        data-im-projects=""
        aria-labelledby={show === 'projects' ? undefined : 'cindy-im-projects-heading'}
        aria-label={show === 'projects' ? t('settings.imBot.list.projects') : undefined}
        className="mt-3 flex scroll-mt-4 flex-col gap-3.5"
      >
        {/* 单独成页时页头已是「项目与模型」与说明, 不再重复组名。 */}
        {show === 'projects' ? null : <div className="flex flex-col gap-1">
          <h4
            id="cindy-im-projects-heading"
            className="text-13 font-medium leading-[1.5] text-[var(--settings-section-title)]"
          >
            {t('settings.remoteControl.hook.form.workspacesCardTitle')}
            <span className="ml-1.5 font-normal text-[var(--text-tertiary)]">
              {t('settings.remoteControl.hook.form.workspacesBoundCount', { count: workdirCount })}
            </span>
          </h4>
          <p className="text-12 leading-[1.45] text-[var(--settings-section-desc)]">
            {t(pluginsShareProjects
              ? 'settings.remoteControl.hook.form.workspacesCardDescriptionWithPlugins'
              : 'settings.remoteControl.hook.form.workspacesCardDescription')}
          </p>
        </div>}
        {projectPrefsState.hint !== null && (
          <div className={cn('flex items-center gap-2', SETTINGS_HINT)}>
            <span>{projectPrefsState.hint}</span>
            {projectPrefsState.retry !== null && (
              <Button data-settings-search-action="Retry loading channel preferences" variant="secondary" size="xs" compact type="button" onClick={projectPrefsState.retry}>
                {t('settings.tina.prefs.retry')}
              </Button>
            )}
          </div>
        )}
        <SettingsCard
          {...(tablePicksDefault
            ? {
                role: 'radiogroup',
                'aria-label': t('settings.remoteControl.hook.form.defaultWorkspaceAria'),
                onKeyDown: handleRadioGroupKeyDown,
              }
            : {})}
        >
          {/* 内置「对话」: 与真实项目同级, 常驻第一位; IM 那头对应保留名 chat, 偏好与 /model 选 chat 同一份 */}
          {renderProjectRow(
            HOOK_CHAT_WORKSPACE_ALIAS,
            t('settings.tina.chat.title'),
            t('settings.tina.chat.description'),
            sharedDefaultWorkspace === null,
            () => setSharedDefaultWorkspace(null),
          )}
          {Object.entries(hook.workspaces).map(([name, dir]) =>
            renderProjectRow(name, name, dir, sharedDefaultWorkspace === name, () =>
              setSharedDefaultWorkspace(name),
            ),
          )}
        </SettingsCard>
        {tablePicksDefault ? (
          <p className={SETTINGS_HINT}>{t('settings.remoteControl.hook.form.defaultWorkspaceRowHint')}</p>
        ) : null}
        {defaultFullAccess ? (
          <p className="flex gap-1.5 text-12 leading-[1.4] text-[var(--text-secondary)]">
            <AlertTriangle size={14} aria-hidden className="mt-px shrink-0 text-[var(--warning-fg)]" />
            <span>
              {t('settings.remoteControl.hook.form.defaultProjectFullAccessWarning', {
                name: sharedDefaultWorkspace ?? t('settings.tina.chat.title'),
              })}
            </span>
          </p>
        ) : null}
        <Button data-setting-id={imBotSettings.cindy.id}
          variant="secondary"
          size="sm"
          compact
          type="button"
          onClick={() => void handleAddProject()}
          className="w-fit"
        >
          <Plus size={12} />
          {t('settings.remoteControl.hook.form.addProject')}
        </Button>
      </section>
    );
  };

  /**
   * provider-neutral 渠道卡(Telegram / X 同构)。用普通函数而非内联子组件
   * 渲染(同 renderProjectsSection 的理由: 内联组件类型每次渲染重建会导致
   * 子树 remount)。动作按钮完全由 binding.actions 数据驱动 —— X 的 actions
   * 里没有 add_to_group, 加群按钮自然不渲染。
   */
  const setXCompanion = async (botId: string | null, expectedBotId: string | null) => {
    const requestedAtRevision = ++viewRevisionRef.current;
    const result = await hookControl.setXCompanion(botId, expectedBotId);
    if (viewRevisionRef.current === requestedAtRevision) applyView(result.hook);
  };
  /** Settings → IM bots: releases the account from the teammate it is assigned to. */
  const removeXCompanion = async () => {
    if (companionPending) return;
    const previous = hookRef.current?.x.companionBotId ?? null;
    if (!previous) return;
    setCompanionPending(true);
    try {
      const ok = await confirm({
        title: t('bots.channels.officialX.removeTitle', { name: undefined }),
        description: t('bots.channels.officialX.removeBody', { name: undefined }),
        confirmText: t('bots.channels.officialX.remove'),
      });
      if (!ok) return;
      await setXCompanion(null, previous);
    } catch {
      toast.error(t('settings.remoteControl.hook.toast.actionFailed'));
    } finally {
      setCompanionPending(false);
    }
  };

  const workingDeviceHint = (account: ProviderBindingView) => <span className="block break-words text-12 leading-[1.4] text-[var(--text-secondary)]">
    {account.workingDevice
      ? t('settings.remoteControl.hook.feishu.workingDeviceLabel', { name: account.workingDevice.name ?? t('settings.remoteControl.hook.feishu.workingDeviceUnnamed') })
      : t('settings.remoteControl.hook.feishu.workingDeviceUnknown')}
    {account.workingDevice?.isCurrent ? <span className="ml-1.5 text-[var(--text-tertiary)]">· {t('settings.remoteControl.hook.feishu.workingDeviceThisComputer')}</span> : null}
  </span>;

  const renderFeishuAccount = (account: ProviderBindingView, view: ProviderHookView, showTenantName = true) => <SettingsRow key={account.bindingId} wrap
    data-setting-id={imBotSettings.cindyFeishuWorkingDevice.id}
    title={account.principalName ?? account.principalId}
    hint={<>
      {showTenantName && account.tenantName ? <span className="block break-words">{t('settings.remoteControl.hook.feishu.connectionTenant', { tenant: account.tenantName })}</span> : null}
      {workingDeviceHint(account)}
    </>}
    trailing={<div className="flex flex-wrap items-center gap-2">
      {account.actions.includes('select_device') && account.workingDevice?.isCurrent !== true ? <Button variant="secondary" size="xs" compact type="button"
        data-setting-id={imBotSettings.cindyFeishuWorkingDevice.id}
        disabled={selectingWorkingDevice || !view.enabled || !view.available || view.status !== 'connected'}
        onClick={() => void selectWorkingDevice(account.bindingId!)}>{t('settings.remoteControl.hook.feishu.setWorkingDevice')}</Button> : null}
      {account.actions.includes('revoke') ? <Button variant="secondary" tone="quiet" size="xs" compact type="button"
        data-settings-search-action="Unlink this bot account"
        disabled={!view.enabled || !view.available || view.status !== 'connected'}
        onClick={() => void handleProviderUnlink('feishu', account.bindingId!)}>{t('settings.remoteControl.hook.feishu.unlink')}</Button> : null}
    </div>} />;

  const renderFeishuApplications = (view: ProviderHookView) => {
    const busy = view.binding?.state === 'pending' || view.binding?.state === 'awaiting_confirmation';
    return <div id={imBotSettings.cindyFeishuWorkingDevice.targetId} className="flex flex-col gap-3">
      {/* 机器人只是消息入口: 先说清它不持有目录与模型, 那两样在卡片后半段单独成区。 */}
      {view.applications!.length > 0 ? <div className="flex flex-col gap-1.5">
        <span className="text-12 font-medium text-[var(--text-secondary)]">{t('settings.remoteControl.hook.feishu.bridgeTitle')}</span>
        <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">{t('settings.remoteControl.hook.feishu.bridgeDescription')}</span>
      </div> : null}
      {!view.enabled || view.applications!.length === 0 ? <p className="text-11 leading-relaxed text-[var(--text-tertiary)]">{t(!view.enabled ? 'settings.remoteControl.hook.feishu.disabledHint' : personalAccount ? 'settings.remoteControl.hook.feishu.unavailableHintPersonal' : 'settings.remoteControl.hook.feishu.unavailableHint')}</p> : null}
      {view.applications!.length > 0 && view.enabled && view.available && view.status === 'connected' && !busy && (view.bindings?.length ?? 0) === 0
        ? <p className="text-11 leading-relaxed text-[var(--text-secondary)]">{t('settings.remoteControl.hook.feishu.chooseBot')}</p> : null}
      {view.applications!.map((app: FeishuAppView) => {
        const tenantName = app.appType === 'self_built' ? app.tenantName?.trim() : null;
        const accounts = (view.bindings ?? []).filter((row) => row.scopeId === app.appId);
        const own = view.binding?.scopeId === app.appId ? view.binding : accounts[0] ?? null;
        const state = providerCardState('feishu', { ...view, binding: own, bindings: accounts, multiBindAvailable: app.appType === 'store' && view.multiBindAvailable === true });
        const active = busy && view.binding?.scopeId === app.appId;
        const failed = own && ['failed', 'denied', 'expired', 'superseded'].includes(own.state);
        const badge = !view.enabled || !view.available || view.status !== 'connected' || view.capabilityPending
          ? state.badge
          : active ? { tone: 'progress' as const, label: t('settings.remoteControl.hook.authorizing') }
          : failed ? { tone: 'error' as const, label: t(`settings.remoteControl.hook.feishu.status.${own.state}`) }
          : accounts.length > 0 ? { tone: 'ok' as const, label: t('settings.remoteControl.hook.feishu.linkedAccounts', { count: accounts.length }) }
          : { tone: 'attention' as const, label: t('settings.remoteControl.hook.feishu.status.none') };
        return <SettingsCard key={app.appId} role="group" aria-label={app.botName ?? t('settings.remoteControl.hook.feishu.botFallback')}>
          <SettingsRow wrap title={app.botName ?? t('settings.remoteControl.hook.feishu.botFallback')}
            trailing={<ChannelStatusBadge tone={badge.tone} label={badge.label} />}
            hint={<>
              <span>{t(`settings.remoteControl.hook.feishu.appType.${app.appType}`)}{tenantName ? ` · ${tenantName}` : ''}</span>
            </>} />
          {active && own?.bindCode ? <SettingsRow wrap
            title={<span className="font-mono tracking-wider">{own.bindCode}</span>}
            hint={t('settings.remoteControl.hook.feishu.bindCode.hint')}
            trailing={<Button variant="secondary" size="xs" compact type="button" data-settings-search-action="Copy the Feishu bind code"
              onClick={() => void handleCopyBindCode('feishu')}>{t('settings.remoteControl.hook.feishu.bindCode.copy')}</Button>} /> : null}
          <div className="flex flex-wrap items-center gap-2 px-4 pb-4">
              <Button variant={accounts.length > 0 ? "primary" : "secondary"} size="xs" compact type="button" data-settings-search-action="Open the channel connection or group setup link"
                disabled={!view.enabled || !view.available || view.status !== 'connected'}
                onClick={() => handleProviderOpen('feishu', 'provider', app.appId)}>{t('settings.remoteControl.hook.feishu.openBot')}</Button>
            {active ? <>
              {own?.actions.includes('open_connect_url') ? <Button variant="secondary" size="xs" compact type="button"
                data-settings-search-action="Open the channel connection or group setup link"
                onClick={() => handleProviderOpen('feishu', 'connect', app.appId)}>{t('settings.remoteControl.hook.feishu.openApp')}</Button> : null}
              {own?.actions.includes('copy_connect_url') ? <Button variant="secondary" size="xs" compact type="button"
                data-settings-search-action="Copy the channel connection link"
                onClick={() => void handleCopyProviderLink('feishu')}>{t('settings.remoteControl.hook.binding.copyLink')}</Button> : null}
              {own?.actions.includes('cancel') ? <Button variant="secondary" size="xs" compact type="button"
                data-settings-search-action="Start or cancel linking this bot account"
                onClick={() => runHookAction(() => hookControl.providerBindCancel('feishu'))}>{t('settings.remoteControl.hook.feishu.cancel')}</Button> : null}
            </> : <>
              {(app.appType === 'store' && view.multiBindAvailable) || accounts.length === 0 ? <Button variant={accounts.length === 0 ? 'primary' : 'secondary'} size="xs" compact type="button"
                data-settings-search-action="Start or cancel linking this bot account"
                disabled={busy || !view.enabled || !view.available || view.status !== 'connected'}
                onClick={() => runHookAction(() => hookControl.providerBindStart('feishu', app.appId))}>{t(`settings.remoteControl.hook.feishu.${accounts.length > 0 ? 'linkAnotherAccount' : 'connectBot'}`)}</Button> : null}
            </>}

          </div>
          {accounts.map((account) => renderFeishuAccount(account, view, app.appType === 'store'))}
        </SettingsCard>;
      })}
    </div>;
  };

  /**
   * 一次性关联码。飞书: 网页授权是主路径(已自动打开), 授权页进不去的外部用户把这串码私聊
   * 发给机器人; Discord: 关联只靠它, 私信给机器人或在 Discord 里执行 /bind。码只在 pending
   * 时存在, 过期 / 完成后随快照消失。
   */
  const renderBindCode = (provider: 'feishu' | 'discord', binding: ProviderBindingView, actions: string[]) => (
    <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-default)] p-2.5">
      <span className="text-11 text-[var(--text-tertiary)]">
        {t(`settings.remoteControl.hook.${provider}.bindCode.label`)}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <span className="select-text font-mono text-16 font-medium tracking-wider text-[var(--text-primary)]">
          {binding.bindCode}
        </span>
        {actions.includes('copy_bind_code') ? (
          <Button
            data-settings-search-action="Copy the bot link code"
            variant="secondary"
            size="xs"
            compact
            type="button"
            onClick={() => void handleCopyBindCode(provider)}
          >
            {t(`settings.remoteControl.hook.${provider}.bindCode.copy`)}
          </Button>
        ) : null}
      </div>
      <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
        {t(`settings.remoteControl.hook.${provider}.bindCode.hint`)}
      </span>
    </div>
  );

  /** Slack 渠道卡(整组显示与单渠道子页共用)。 */
  const renderSlackCard = () => (
    <ImChannelSettingsCard
        id={imBotSettings.cindySlack.targetId}
        title={show ? t('settings.imBot.ways.official') : t('settings.tina.prefs.providerSlack')}
        description={t('settings.remoteControl.hook.slackDescription')}
        routeSummary={slackSummary}
        status={
          <ChannelStatusBadge
            tone={slackBadge.tone}
            label={slackBadge.label}
          />
        }
        headerAction={
          <Switch data-setting-id={imBotSettings.cindySlack.id}
            checked={toggleChecked}
            disabled={slackAuthActionPending}
            onCheckedChange={(next) => {
              // 在途态(视觉关、意图开)点击会回传 next=true, 语义是"取消本轮
              // 授权/等待"而非重复开启 —— 统一关回; 其余情况按点击意图直传
              handleToggle(toggleInProgress ? false : next);
            }}
            aria-label={t('settings.remoteControl.hook.toggleAria')}
          />
        }
        expanded={expandedCard === 'slack' || show === 'slack'}
        staticOpen={show === 'slack'}
        onToggle={() => toggleCard('slack')}
      >
        <div className="flex flex-col gap-2">
          {/* 传输层错误 / 待机说明(收起态由徽章给概要, 详情在展开区) */}
          {hook.status === 'error' && errorText ? (
            <span className="text-11 leading-relaxed text-[var(--error-fg)]">{errorText}</span>
          ) : hook.status === 'standby' ? (
            <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
              {t('settings.remoteControl.hook.standbyHint')}
            </span>
          ) : null}

          {/* 关闭态引导(失败/未安装的原因行会一并跟在下方) */}
          {!hook.enabled ? (
            <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
              {t('settings.remoteControl.hook.slackDisabledHint')}
            </span>
          ) : null}

          {hook.enabled && !multiUi && bindingState === 'pending' && hook.binding?.authorizeUrl ? (
            <div className="flex items-center gap-2 rounded-xl border border-dashed border-[var(--border-default)] px-2.5 py-2">
              <span className="min-w-0 flex-1 truncate text-12 text-[var(--text-tertiary)]">
                {t('settings.remoteControl.hook.authorizing')}
              </span>
              <Button data-setting-id={imBotSettings.cindySlack.id} variant="secondary" size="xs" compact type="button" onClick={() => void handleCopyLink()}>
                {t('settings.remoteControl.hook.binding.copyLink')}
              </Button>
            </div>
          ) : null}

          {isNotInstalled && (!multiUi || !hook.enabled) ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 text-11 leading-relaxed text-[var(--error-fg)]">
                  {t('settings.remoteControl.hook.notInstalled.title')}
                </span>
                <Button data-setting-id={imBotSettings.cindySlack.id}
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => {
                    if (installUrl) void window.electronAPI.openExternal(installUrl);
                  }}
                >
                  {t('settings.remoteControl.hook.installApp')}
                </Button>
                <Button data-setting-id={imBotSettings.cindySlack.id}
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => void handleCopyInstallLink()}
                >
                  {t('settings.remoteControl.hook.binding.copyLink')}
                </Button>
              </div>
              <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
                {hook.enabled
                  ? t('settings.remoteControl.hook.notInstalled.waitingHint')
                  : t('settings.remoteControl.hook.notInstalled.hint')}
              </span>
            </div>
          ) : null}

          {/* 取消授权 / 授权失败 / 超时 / 被新设备顶掉: 开关已自动弹回, 显示原因;
              绑定记录保留, 显式重新授权入口复用开关的启用与浏览器授权流程 */}
          {!multiUi && isBindingFailure && !isNotInstalled ? (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 text-11 leading-relaxed text-[var(--error-fg)]">
                  {bindingState === 'denied'
                    ? t('settings.remoteControl.hook.binding.state.denied')
                    : (hook.binding?.message ??
                      t(`settings.remoteControl.hook.binding.state.${bindingState}`))}
                </span>
                <Button data-setting-id={imBotSettings.cindySlack.id}
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => handleReauthorize('enable')}
                  disabled={slackAuthActionPending}
                  aria-busy={slackAuthActionPending}
                >
                  {t(
                    slackAuthActionPending
                      ? 'settings.remoteControl.hook.binding.reauthorizing'
                      : 'settings.remoteControl.hook.binding.reauthorize',
                  )}
                </Button>
              </div>
              <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
                {t('settings.remoteControl.hook.binding.retryHint')}
              </span>
            </div>
          ) : null}

          {/* (multi-team)首绑终止态兜底(取消授权/超时/失败, 非未安装): 首绑
              失败时列表区块随 enabled 消失, 原因行必须独立渲染, 否则用户只
              看到开关静默弹回。已有绑定时终止态行由列表内对应行承载 */}
          {multiUi &&
          !hook.enabled &&
          !isNotInstalled &&
          hook.pendingBind !== null &&
          hook.pendingBind.state !== 'pending' ? (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 text-11 leading-relaxed text-[var(--error-fg)]">
                  {hook.pendingBind.state === 'denied'
                    ? t('settings.remoteControl.hook.binding.state.denied')
                    : (hook.pendingBind.message ??
                      t(`settings.remoteControl.hook.binding.state.${hook.pendingBind.state}`))}
                </span>
                <Button data-setting-id={imBotSettings.cindySlack.id}
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => handleReauthorize('enable')}
                  disabled={slackAuthActionPending}
                  aria-busy={slackAuthActionPending}
                >
                  {t(
                    slackAuthActionPending
                      ? 'settings.remoteControl.hook.binding.reauthorizing'
                      : 'settings.remoteControl.hook.binding.reauthorize',
                  )}
                </Button>
              </div>
              <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
                {t('settings.remoteControl.hook.binding.retryHint')}
              </span>
            </div>
          ) : null}

          {/* (multi-team)workspace 绑定列表: 每绑定一行(team + 用户 + 状态
              标注 + 解绑), displaced 行给「重新绑定」; 在途授权挂列表尾部
              (授权中 + 复制链接 + 取消), 未安装引导行挂 pending 行下;
              「添加」入口仅 server 宣告 multi-team 时显示 */}
          {hook.enabled && multiUi ? (
            <div className="flex flex-col gap-1.5">
              {hook.bindings.map((b) => (
                <div
                  key={b.teamId}
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-default)] px-2.5 py-2"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-13 font-medium text-[var(--text-primary)]">
                      {b.teamName ?? b.teamId}
                    </span>
                    <span className="truncate text-12 text-[var(--text-tertiary)]">
                      @{b.slackUserName ?? b.slackUserId}
                    </span>
                  </div>
                  {b.displaced ? (
                    <>
                      {/* 被另一台设备顶掉: 标注 + 重新绑定(pin 到该 team 的授权页) */}
                      <span className={`shrink-0 text-11 ${b.communicationsEnabled !== undefined ? 'text-[var(--text-tertiary)]' : 'text-[var(--error-fg)]'}`}>
                        {t(b.communicationsEnabled !== undefined ? 'settings.remoteControl.hook.multi.botNotReceiving' : 'settings.remoteControl.hook.multi.displaced')}
                      </span>
                      <Button data-settings-search-action="Reauthorize this Slack workspace"
                        variant="secondary"
                        size="xs"
                        compact
                        type="button"
                        onClick={() =>
                          runSlackAuthAction(
                            () => hookControl.rebindTeam(b.teamId),
                            'settings.remoteControl.hook.toast.actionFailed',
                            true,
                          )
                        }
                        disabled={slackAuthActionPending}
                      >
                        {t(
                          b.communicationsEnabled !== undefined
                            ? 'settings.remoteControl.hook.multi.receiveBot'
                            : 'settings.remoteControl.hook.multi.rebind',
                        )}
                      </Button>
                    </>
                  ) : null}
                  <button data-settings-search-action="Remove this Slack workspace binding"
                    type="button"
                    onClick={() => void handleRemoveBinding(b)}
                    aria-label={t('settings.remoteControl.hook.multi.removeAria')}
                    className="shrink-0 rounded-lg p-1.5 text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)]"
                  >
                    <Trash2 size={13} />
                  </button>
                  {hook.serverSlackCommunications ? (
                    <label className="flex basis-full items-center justify-between gap-2 text-12 text-[var(--text-secondary)]">
                      {t('settings.remoteControl.hook.multi.localCommunications')}
                      <Switch data-setting-id={imBotSettings.cindySlack.id}
                        checked={b.communicationsEnabled === true}
                        disabled={hook.status !== 'connected' || slackAuthActionPending || hook.pendingBind?.state === 'pending'}
                        onCheckedChange={(enabled) => runSlackAuthAction(
                          () => hookControl.setSlackCommunications(b.teamId, enabled),
                          'settings.remoteControl.hook.toast.actionFailed',
                          true,
                        )}
                        aria-label={t('settings.remoteControl.hook.multi.localCommunications')}
                      />
                    </label>
                  ) : null}
                </div>
              ))}
              {hook.pendingBind?.state === 'pending' ? (
                <div className="flex items-center gap-2 rounded-xl border border-dashed border-[var(--border-default)] px-2.5 py-2">
                  <span className="min-w-0 flex-1 truncate text-12 text-[var(--text-tertiary)]">
                    {t('settings.remoteControl.hook.authorizing')}
                  </span>
                  {hook.pendingBind.authorizeUrl ? (
                    <Button data-setting-id={imBotSettings.cindySlack.id} variant="secondary" size="xs" compact type="button" onClick={() => void handleCopyLink()}>
                      {t('settings.remoteControl.hook.binding.copyLink')}
                    </Button>
                  ) : null}
                  <Button data-setting-id={imBotSettings.cindySlack.id}
                    variant="secondary"
                    size="xs"
                    compact
                    type="button"
                    onClick={() =>
                      runSlackAuthAction(
                        () => hookControl.cancelPendingBind(),
                        'settings.remoteControl.hook.toast.actionFailed',
                      )
                    }
                    disabled={slackAuthActionPending}
                  >
                    {t('settings.remoteControl.hook.multi.cancelPending')}
                  </Button>
                </div>
              ) : null}
              {/* 未安装引导行(添加的 workspace 没装 App; 确认框逻辑与单绑定共用) */}
              {isNotInstalled ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 text-11 leading-relaxed text-[var(--error-fg)]">
                      {t('settings.remoteControl.hook.notInstalled.title')}
                    </span>
                    <Button data-setting-id={imBotSettings.cindySlack.id}
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => {
                        if (installUrl) void window.electronAPI.openExternal(installUrl);
                      }}
                    >
                      {t('settings.remoteControl.hook.installApp')}
                    </Button>
                    <Button data-setting-id={imBotSettings.cindySlack.id}
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => void handleCopyInstallLink()}
                    >
                      {t('settings.remoteControl.hook.binding.copyLink')}
                    </Button>
                    <Button data-setting-id={imBotSettings.cindySlack.id}
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() =>
                        runSlackAuthAction(
                          () => hookControl.cancelPendingBind(),
                          'settings.remoteControl.hook.toast.actionFailed',
                        )
                      }
                      disabled={slackAuthActionPending}
                    >
                      {t('settings.remoteControl.hook.multi.cancelPending')}
                    </Button>
                  </div>
                  <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
                    {t('settings.remoteControl.hook.notInstalled.waitingHint')}
                  </span>
                </div>
              ) : null}
              {/* 添加/重绑的终止态(取消授权/超时/失败, 非未安装): 一行原因 + 可清除 */}
              {hook.pendingBind !== null &&
              hook.pendingBind.state !== 'pending' &&
              !isNotInstalled ? (
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 text-11 leading-relaxed text-[var(--error-fg)]">
                    {hook.pendingBind.reason === HOOK_BIND_REASON_ALREADY_BOUND
                      ? t('settings.remoteControl.hook.multi.alreadyBound', {
                          team:
                            hook.bindings.find((b) => b.teamId === hook.pendingBind?.teamId)
                              ?.teamName ??
                            hook.pendingBind.teamId ??
                            '',
                        })
                      : hook.pendingBind.state === 'denied'
                        ? t('settings.remoteControl.hook.binding.state.denied')
                        : (hook.pendingBind.message ??
                          t(`settings.remoteControl.hook.binding.state.${hook.pendingBind.state}`))}
                  </span>
                  <Button data-setting-id={imBotSettings.cindySlack.id}
                    variant="secondary"
                    size="xs"
                    compact
                    type="button"
                    onClick={() => {
                      const pending = hook.pendingBind;
                      // 重试入口由发起意图决定, 不能靠 teamId 猜: add 流的终止态
                      // (denied/expired/failed/already-bound)即使 server 回显 teamId
                      // 也是「新增」失败, 重试必须回 add 流程让授权页可切换 workspace;
                      // 只有发起时就 pin 到 team 的定向重绑才走 rebindTeam。
                      if (pending?.purpose === 'communications' && pending.teamId) {
                        handleReauthorize('communications', pending.teamId);
                        return;
                      }
                      const rebindIntent = pending?.intent === 'rebind';
                      handleReauthorize(
                        rebindIntent ? 'rebind' : 'add',
                        rebindIntent ? (pending?.teamId ?? undefined) : undefined,
                      );
                    }}
                    disabled={slackAuthActionPending}
                    aria-busy={slackAuthActionPending}
                  >
                    {t(
                      slackAuthActionPending
                        ? 'settings.remoteControl.hook.binding.reauthorizing'
                        : 'settings.remoteControl.hook.binding.reauthorize',
                    )}
                  </Button>
                  <Button data-setting-id={imBotSettings.cindySlack.id}
                    variant="secondary"
                    size="xs"
                    compact
                    type="button"
                    onClick={() =>
                      runSlackAuthAction(
                        () => hookControl.cancelPendingBind(),
                        'settings.remoteControl.hook.toast.actionFailed',
                      )
                    }
                    disabled={slackAuthActionPending}
                  >
                    {t('settings.remoteControl.hook.multi.dismiss')}
                  </Button>
                </div>
              ) : null}
              {hook.serverMultiTeam ? (
                <Button data-setting-id={imBotSettings.cindySlack.id}
                  variant="secondary"
                  size="sm"
                  compact
                  type="button"
                  onClick={() =>
                    runSlackAuthAction(
                      () => hookControl.addBinding(),
                      'settings.remoteControl.hook.toast.actionFailed',
                      true,
                    )
                  }
                  disabled={slackAuthActionPending}
                >
                  <Plus size={12} />
                  {t('settings.remoteControl.hook.multi.addWorkspace')}
                </Button>
              ) : null}
            </div>
          ) : null}

          {hook.enabled && !multiUi && bindingState === 'confirmed' ? (
            <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
              {t('settings.remoteControl.hook.slackBoundHint')}
            </span>
          ) : null}

          {hasActiveSlackBinding ? (
            <>
              <div className="h-px w-full bg-[var(--border-default)]" />
              <div className="flex flex-col gap-1.5">
                <span className="text-12 font-medium text-[var(--text-secondary)]">
                  {t('settings.remoteControl.hook.lifecycleAnnouncement.label')}
                </span>
                <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] px-3 py-2.5">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-13 text-[var(--text-primary)]">
                      {t('settings.remoteControl.hook.lifecycleAnnouncement.cellLabel')}
                    </span>
                    <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
                      {t('settings.remoteControl.hook.lifecycleAnnouncement.hint')}
                    </span>
                  </div>
                  <Switch data-setting-id={imBotSettings.cindySlack.id}
                    checked={hook.lifecycleAnnouncement}
                    onCheckedChange={handleLifecycleAnnouncementToggle}
                    aria-label={t('settings.remoteControl.hook.lifecycleAnnouncement.label')}
                  />
                </div>
              </div>
            </>
          ) : null}

          {/* 新结构(单个聊天软件子页)里项目在下面的「项目」行选, 项目与模型是主页上的单独一页, 不再指路。 */}
          {hook.enabled && !show ? sharedSettingsPointer : null}
        </div>
      </ImChannelSettingsCard>
  );

  const renderProviderCard = (provider: NeutralCardProvider) => {
    const setting = provider === 'telegram'
      ? imBotSettings.cindyTelegram
      : provider === 'feishu'
        ? imBotSettings.cindyFeishu
        : provider === 'discord' ? imBotSettings.cindyDiscord : imBotSettings.cindyX;
    const view = hook[provider] as ProviderHookView | undefined;
    if (view === undefined) return null; // 旧 main 快照尚无该 provider 字段时不渲染
    const cs = providerCardState(provider, view);
    const storeAccounts = provider === 'feishu' && view.multiBindAvailable === true;
    if (!cs.visible) return null;
    return (
      <ImChannelSettingsCard
        id={`cindy-im-${provider}`}
        title={show ? t('settings.imBot.ways.official') : t(
          provider === 'telegram'
            ? 'settings.tina.prefs.providerTelegram'
            : provider === 'feishu'
              ? 'settings.tina.prefs.providerFeishu'
              : provider === 'discord'
                ? 'settings.tina.prefs.providerDiscord'
                : 'settings.tina.prefs.providerX',
        )}
        description={t(`settings.remoteControl.hook.${provider}.description`)}
        routeSummary={companion ? null : cs.bindingLine}
        status={<ChannelStatusBadge tone={cs.badge.tone} label={cs.badge.label} />}
        headerAction={
          <Switch data-setting-id={setting.id}
            checked={cs.toggleChecked}
            disabled={!view.enabled && view.url.length === 0}
            onCheckedChange={(enabled) => handleProviderToggle(provider, enabled)}
            aria-label={t(`settings.remoteControl.hook.${provider}.toggleAria`)}
          />
        }
        expanded={expandedCard === provider || show === provider}
        staticOpen={show === provider}
        onToggle={() => toggleCard(provider)}
      >
        <div className="flex flex-col gap-2">
          {view.enabled &&
          view.status === 'error' &&
          cs.errorText &&
          cs.errorText !== cs.badge.label ? (
            <span className="text-11 leading-relaxed text-[var(--error-fg)]">{cs.errorText}</span>
          ) : null}

          {provider === 'feishu' && view.applications !== undefined ? renderFeishuApplications(view) : <>
          {!view.enabled ? (
            <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
              {t(`settings.remoteControl.hook.${provider}.disabledHint`)}
            </span>
          ) : null}

          {/* 绑定进度/结果一行(完成关联引导、失败原因等; 已关联的摘要由
              收起行承载, 展开区不重复) */}
          {cs.bindingLine !== null && (!cs.confirmed || companion) ? (
            <span
              className={`text-11 leading-relaxed ${
                cs.state === 'failed' ||
                cs.state === 'denied' ||
                cs.state === 'expired' ||
                cs.state === 'superseded'
                  ? 'text-[var(--error-fg)]'
                  : 'text-[var(--text-tertiary)]'
              }`}
            >
              {cs.bindingLine}
            </span>
          ) : null}


          {/* 飞书服务已连上但没宣告 provider:feishu: 组织账号是组织还没配置(或停用了)
              飞书机器人; 个人账号是 Cindy 全局应用尚未开放。徽章只放得下短词,
              这里说清原因与去向。 */}
          {provider === 'feishu' &&
          view.enabled &&
          !view.capabilityPending &&
          !view.available &&
          view.status !== 'error' ? (
            <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
              {t(
                personalAccount
                  ? 'settings.remoteControl.hook.feishu.unavailableHintPersonal'
                  : 'settings.remoteControl.hook.feishu.unavailableHint',
              )}
            </span>
          ) : null}

          {provider === 'feishu' && cs.confirmed && !storeAccounts && view.binding ? workingDeviceHint(view.binding) : null}

          {provider === 'discord' && view.enabled && view.available && cs.inProgress && cs.binding?.bindCode
            ? renderBindCode('discord', cs.binding, cs.actions)
            : null}

          {view.enabled && view.available ? (
            <div className="flex flex-wrap items-center gap-2">
              {cs.inProgress && cs.binding?.connectUrl ? (
                <>
                  {cs.actions.includes('open_connect_url') ? (
                    <Button data-settings-search-action="Open the channel connection or group setup link"
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => handleProviderOpen(provider, 'connect')}
                    >
                      {t(`settings.remoteControl.hook.${provider}.openApp`)}
                    </Button>
                  ) : null}
                  {cs.actions.includes('copy_connect_url') ? (
                    <Button data-settings-search-action="Copy the channel connection link"
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => void handleCopyProviderLink(provider)}
                    >
                      {t('settings.remoteControl.hook.binding.copyLink')}
                    </Button>
                  ) : null}
                </>
              ) : null}
              {cs.inProgress && cs.actions.includes('cancel') ? (
                <Button data-settings-search-action="Start or cancel linking this bot account"
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => runHookAction(() => hookControl.providerBindCancel(provider))}
                >
                  {t(`settings.remoteControl.hook.${provider}.cancel`)}
                </Button>
              ) : null}
              {cs.confirmed && !storeAccounts ? (
                <>
                  {cs.actions.includes('open_provider') ? (
                    <Button data-settings-search-action="Open the channel connection or group setup link"
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => handleProviderOpen(provider, 'provider')}
                    >
                      {t(`settings.remoteControl.hook.${provider}.openBot`)}
                    </Button>
                  ) : null}
                  {cs.actions.includes('add_to_group') ? (
                    <Button data-settings-search-action="Open the channel connection or group setup link"
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => handleProviderOpen(provider, 'add-to-group')}
                    >
                      {t(`settings.remoteControl.hook.${provider}.addToGroup`)}
                    </Button>
                  ) : null}
                  {provider === 'feishu' && cs.actions.includes('select_device') && view.binding?.workingDevice?.isCurrent !== true ? (
                    <Button id={imBotSettings.cindyFeishuWorkingDevice.targetId} data-setting-id={imBotSettings.cindyFeishuWorkingDevice.id}
                      variant="secondary" size="xs" compact type="button"
                      disabled={selectingWorkingDevice || !view.available || view.status !== 'connected'}
                      onClick={() => void selectWorkingDevice()}>
                      {t('settings.remoteControl.hook.feishu.setWorkingDevice')}
                    </Button>
                  ) : null}
                  {cs.actions.includes('revoke') ? (
                    <Button data-settings-search-action="Unlink this bot account"
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => void handleProviderUnlink(provider)}
                    >
                      {t(`settings.remoteControl.hook.${provider}.unlink`)}
                    </Button>
                  ) : null}
                </>
              ) : cs.canStartLink ? (
                <Button data-settings-search-action="Start or cancel linking this bot account"
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => runHookAction(() => hookControl.providerBindStart(provider))}
                >
                  {t(
                    cs.state === 'none' || storeAccounts
                      ? `settings.remoteControl.hook.${provider}.connect`
                      : `settings.remoteControl.hook.${provider}.retry`,
                  )}
                </Button>
              ) : null}
            </div>
          ) : null}

          {storeAccounts && (view.bindings?.length ?? 0) > 0 ? (
            <>
              <SettingsCard id={imBotSettings.cindyFeishuWorkingDevice.targetId}>
                {view.bindings!.map((account) => renderFeishuAccount(account, view))}
              </SettingsCard>
              <div className="flex flex-wrap items-center gap-2">
                <Button data-settings-search-action="Open the channel connection or group setup link"
                  variant="secondary" size="xs" compact type="button"
                  disabled={!view.enabled || !view.available || view.status !== 'connected'}
                  onClick={() => handleProviderOpen('feishu', 'provider')}>
                  {t('settings.remoteControl.hook.feishu.openBot')}
                </Button>
              </div>
            </>
          ) : null}

          {/* 飞书关联码: 网页授权是主路径, 关联码是兜底, 放在动作行之后。 */}
          {provider === 'feishu' && view.enabled && view.available && cs.inProgress && cs.binding?.bindCode
            ? renderBindCode('feishu', cs.binding, cs.actions)
            : null}

          </>}

          {/* X 专属: 用法与公开风险。两个刻意的选择 ——
              · 放在工作目录区**之前**: 风险那条讲的就是这张卡上那个默认工作目录,
                顺序必须是先看到后果再碰控件。注意这只是**排布**上的先后 ——
                文案本身不许用方位指代(「下面」/「below」), 因为同一组件也渲染进
                确认门弹窗, 那里根本没有目录选择器;
              · **不按 view.enabled / cs.confirmed 收起**: 正在评估要不要打开的人
                最需要看到「回帖是公开的」, 那时候两个条件都还不成立。 */}
          {provider === 'x' ? <>
            <XUsageGuide companion={!!view.companionBotId} />
            {companion ? (
              <div className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
                <CompanionXAssignment companion={companion} companionBotId={view.companionBotId ?? null}
                  settingId={imBotSettings.cindy.id}
                  assign={(assign, expectedBotId) => setXCompanion(assign ? companion.id : null, expectedBotId)} />
              </div>
            ) : view.companionBotId ? (
              <div className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
                <p className="text-12 leading-relaxed text-[var(--text-secondary)]">{t('bots.channels.officialX.managed')}</p>
                <Button data-setting-id={imBotSettings.cindy.id} variant="secondary" size="sm" type="button" disabled={companionPending}
                  onClick={() => void removeXCompanion()}>{t('bots.channels.officialX.remove')}</Button>
              </div>
            ) : null}
          </> : null}

          {/* 表情回应、引用、群聊回复这些不常改, 默认收进「更多设置」(2026-11-30 产品决策： 官方那堆展开的设置收起来)。
              没有行为设置可显示时不留一个只有分割线的空容器。 */}
          {provider === 'telegram' && cs.confirmed && view.behaviorAvailable === true ? (
            <OfficialMoreSettings key={cs.binding?.bindingId ?? 'telegram-unbound'}>
              <TelegramBehaviorSettings
                source="official"
                bindingId={cs.binding?.bindingId ?? undefined}
              />
            </OfficialMoreSettings>
          ) : null}
          {view.enabled && !view.companionBotId && !show ? sharedSettingsPointer : null}
        </div>
      </ImChannelSettingsCard>
    );
  };

  /** 单渠道子页里的「谁来回复」: 比较后写入, 与 X 的伙伴归属同一条路径。 */
  const officialReplyTarget = (provider: CindyImCard): ImReplyTarget => {
    const current = provider === 'slack'
      ? hook.companionBotId ?? null
      : (hook[provider] as ProviderHookView | undefined)?.companionBotId ?? null;
    return {
      supported: typeof hookControl.setProviderCompanion === 'function',
      companionBotId: current,
      companion: current ? bots.find((bot) => bot.id === current) ?? null : null,
      pending: companionPending,
      change: async (next) => {
        if (companionPending) return;
        setCompanionPending(true);
        try {
          const requestedAtRevision = ++viewRevisionRef.current;
          const result = await hookControl.setProviderCompanion!(provider, next, current);
          if (viewRevisionRef.current === requestedAtRevision) applyView(result.hook);
        } catch {
          toast.error(t('settings.imBot.replyTarget.updateFailed'));
        } finally {
          setCompanionPending(false);
        }
      },
    };
  };

  const summary: OfficialImSummary = {
    slack: { visible: true, enabled: hook.enabled, linked: toggleChecked, tone: slackBadge.tone, label: slackBadge.label,
      companionBotId: hook.companionBotId ?? null },
  };
  for (const provider of ['telegram', 'feishu', 'discord', 'x'] as const) {
    const view = hook[provider] as ProviderHookView | undefined;
    if (!view) continue;
    const cs = providerCardState(provider, view);
    summary[provider] = { visible: cs.visible, enabled: view.enabled, linked: cs.confirmed, tone: cs.badge.tone, label: cs.badge.label,
      companionBotId: view.companionBotId ?? null };
  }
  pendingSummaryRef.current = summary;

  if (show === 'list') return null;
  // 「项目与模型」单独一页: 个人机器人选了项目也读这一份, 所以没开官方机器人、没装插件也照样显示。
  if (show === 'projects') return <div className="flex flex-col gap-3">{renderProjectsSection()}</div>;
  if (show) {
    const card = show === 'slack' ? renderSlackCard() : renderProviderCard(show);
    if (!card) return null;
    const enabled = show === 'slack' ? hook.enabled : (hook[show] as ProviderHookView | undefined)?.enabled === true;
    const replyTarget = officialReplyTarget(show);
    const replySetting = {
      slack: 'cindySlack', telegram: 'cindyTelegram', feishu: 'cindyFeishu', discord: 'cindyDiscord', x: 'cindyX',
    } as const;
    // 开着的官方机器人才问「收到消息后」与「项目」; 交给伙伴后用伙伴自己的项目与模型。
    const showReply = enabled && replyTarget.supported;
    const showProject = enabled && show !== 'slack' && !replyTarget.companionBotId;
    const inner = (
      <>
        {card}
        {showReply || showProject ? (
          <SettingsCard>
            {showReply ? <ImReplyTargetField target={replyTarget} setting={replySetting[show]} official /> : null}
            {showProject ? renderOfficialProjectRow() : null}
          </SettingsCard>
        ) : null}
        {showProject && officialDefaultFullAccess() ? (
          <p className="flex gap-1.5 text-12 leading-[1.4] text-[var(--text-secondary)]">
            <AlertTriangle size={14} aria-hidden className="mt-px shrink-0 text-[var(--warning-fg)]" />
            <span>
              {t('settings.remoteControl.hook.form.defaultProjectFullAccessWarning', {
                name: sharedDefaultWorkspace ?? t('settings.tina.chat.title'),
              })}
            </span>
          </p>
        ) : null}
      </>
    );
    // 每个机器人各有一页(2026-11-30), 官方机器人那一页的标题由 ImBotSection 画。
    return <section className="flex min-w-0 flex-col gap-3.5">{inner}</section>;
  }

  // 本地模式没有「官方」分栏: IM 插件仍读这一份, 由 ImBotSection 把只有这一块的视图放进「插件」分栏。
  if (projectsOnly) return projectsSectionVisible ? <div className="flex flex-col gap-3">{renderProjectsSection()}</div> : null;

  return (
    <div className="flex flex-col gap-3">
      {!companion ? <HookConnectionsDescription /> : null}

      {/* ── Slack 渠道卡 ─────────────────────────────────────────────── */}
      {!companion ? renderSlackCard() : null}

      {/* ── provider-neutral 渠道卡(Telegram / X, 同构渲染) ─────────── */}
      {!companion ? renderProviderCard('telegram') : null}
      {/* 飞书 / Lark 没有伙伴专线, 伙伴页不显示(与 Telegram 相同)。 */}
      {!companion ? renderProviderCard('feishu') : null}
      {/* 官方 Discord 同样没有伙伴专线; 端点下发前不显示(灰度开关)。 */}
      {!companion ? renderProviderCard('discord') : null}
      {renderProviderCard('x')}

      {/* ── 项目与模型(所有官方机器人共用, 只此一处) ─────────────────── */}
      {projectsSectionVisible ? renderProjectsSection() : null}
    </div>
  );
}

/** 官方渠道分组说明;云实例设置的官方分组复用。 */
export function HookConnectionsDescription() {
  const { t } = useTranslation();
  return (
    <p className="text-12 text-[var(--text-tertiary)]">
      {t('settings.remoteControl.hook.description')}
    </p>
  );
}

/** 官方机器人卡里默认收起的「更多设置」。 */
function OfficialMoreSettings({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2 flex flex-col border-t border-[var(--border-default)] pt-3">
      <button
        type="button"
        data-settings-search-action="Show more settings for the official bot"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-8 w-full items-center justify-between gap-3 rounded-[8px] text-left text-13 font-medium text-[var(--text-primary)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <span>{t('settings.imBot.sections.more')}</span>
        <ChevronDown size={14} aria-hidden
          className={cn('shrink-0 text-[var(--text-secondary)] transition-transform duration-[var(--motion-fast)]', open && 'rotate-180')} />
      </button>
      <Collapse open={open}>
        {open ? <div className="flex flex-col gap-5 pt-3">{children}</div> : null}
      </Collapse>
    </div>
  );
}
