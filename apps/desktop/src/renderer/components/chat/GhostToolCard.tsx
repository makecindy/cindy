import { qualifiedCardPrKey } from '@cindy/maker-shared';
import { DownloadImageMenuItem } from '@/components/chat/DownloadImageMenuItem';
import { GhostCardSessionLink } from './GhostCardSessionLink';
import { ghostCardSessionLinkId } from '@cindy/maker-shared/ghost-card-form';
import { createRoot } from 'react-dom/client';
import { MediaScrubber } from '@/components/ui/media-scrubber';
import { GhostMailHistory } from './GhostMailHistory';
import { GhostCardForm } from './GhostCardForm';
import { readGhostCardForm, readGhostCardSupersededBy, readMailCard, mailCardStatus, mailSendRemainingFraction, isLegacyMailCard, readGhostCardFormChange, mergeGhostCardFormValues, trackGhostCardFormDelivery, releaseGhostCardFormDelivery, pendingGhostCardFormDelivery, ghostCardLinkOpensDirectly, visibleMailAttachments } from '@cindy/maker-shared/ghost-card-form';
import { openMailCard } from '@/features/right-sidebar/lib/mailPreview';
import sliderCss from '@/components/ui/slider.css?inline';
/**
 * GhostToolCard — 消息流「意识卡片」(卡槽③海报模式)。
 *
 * 结构 = 归属 chip(意识摸不到)+ 意识画布(沙箱 iframe)+ 衍生卡堆叠:
 * - chip:幽灵印记 + 意识名 + 运行/完成状态点 + 展开箭头(点开看调用参数,
 *   审计透明层),全 token 上色(规则 16)——这是"这块内容是第三方意识画的"
 *   的统一信任签名,卡体再怎么自定义也冒充不了系统输出。
 * - 画布:`<iframe sandbox="allow-same-origin" srcDoc>` 装主机净化后的静态
 *   HTML+CSS。**绝不带 allow-scripts**——即使 sanitizer 有漏,规范层面脚本
 *   也不执行(纵深第二道);srcdoc 脚手架头部再注 meta CSP 锁子资源
 *   (第三道:图片只放行 cindy-media:)。头部还注一段主机主题变量块
 *   (`:root{--token:value}`,白名单同面板),意识用 var(--xxx) 即可跟主题、
 *   不用则不受影响;主题切换重建 srcDoc 原地重载。高度由供片声明(主机已
 *   clamp),换海报 = React 更新 srcDoc 原地替换,容器高度过渡缓动,不跳版。
 * - 点击桥:iframe 与宿主同源(allow-same-origin 的目的),onLoad 后进
 *   contentDocument 给 cindy-media 图片挂 click → 弹标准 ImageLightbox;
 *   data-ghost-action 元素挂 click → card-action 回传意识(交互卡 v2);
 *   data-ghost-prompt 类动作先弹宿主输入框收文字;data-ghost-link 元素挂
 *   click → 宿主确认框(真实域名 + 全串链接)→ openExternal(外链 v3)。
 *   组件不向 iframe 注入脚本。
 * - 衍生卡(spawnCallId,`<根>::sp<序>`):card-action 触发的新结果卡,
 *   渲染在母卡下方——母卡(如 MJ 四宫格+按钮)原封不动,抽卡式反复点。
 *   每张衍生卡是**视觉独立的新卡片**:自带一枚精简归属 chip(印记 + 名字 +
 *   运行/完成状态点,无参数展开——参数审计在母卡)+ 独立画布实例(同一套
 *   点击桥/量高/输入面板/右键菜单);意识声明 state:'working' 的过程态
 *   衍生卡挂主机扫光,让"还在生成"肉眼可见。
 *
 * 规则 7:running 动画挂 HTML wrapper 的 compositor-only spin,settle 即卸;
 * 历史卡片纯静态(净化器已剥 CSS 动画之外的一切动源,iframe 无脚本)。
 */

import { useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, Copy, FolderOpen, Ghost, Loader2 } from 'lucide-react';

import { ImageLightbox, imageSourceSnapshotFields } from './ImageLightbox';
import { mailCardFooterHtml, updateGhostCardDocument } from './mailCardFooter';
import { ModelLightbox } from './ModelLightbox';
import { GhostCardLinkConfirm, GhostCardPromptPanel } from './GhostCardHostPrompts';
import { GhostCardModelSelect } from './GhostCardModelSelect';
import { toast } from '@/lib/toast';
import { registerMedia } from '@/lib/mediaPlaybackBus';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { findInstalledGhostByInstanceId } from '../../../shared/pluginIdentity';
import {
  getGhostCardEntry,
  getGhostCardSnapshot,
  listSpawnCards,
  noteCardMeasuredHeight,
  retainRemoteCardSession,
  subscribeGhostCards,
  type GhostRemoteCardSource,
} from '@/cindy-brain/ghostCardStore';
import {
  dispatchGhostCardAction,
  prepareRemoteModelRoutes,
  routeForPicker,
} from '@/cindy-brain/ghostCardActions';
import { useRemoteCardIdentity } from '@/cindy-brain/useRemoteCardIdentity';
import { useRemoteMailImages } from '@/cindy-brain/useRemoteMailImages';
import { RemoteCardModelRequest, useRemoteCardPromptFor } from './RemoteCardPrompt';
import { useGhostCardThemeVars } from '@/cindy-brain/useGhostCardThemeVars';
import { alignFrameWithGate } from '@/lib/hiddenAnimationGate';
import { startGhostCardLiveIndicators } from '@/cindy-brain/ghostCardLive';
import { fillGhostCardPrStatus, fillGhostCardTaskAutoArchiveHint, readPrStatusSlotKey } from '@/cindy-brain/ghostCardPrStatus';
import {
  cancelGhostCardTaskAutoArchive,
  getGhostCardTaskAutoArchiveState,
  type GhostCardTaskAutoArchiveState,
  markGhostCardTaskSeen,
  onGhostCardTaskAutoArchiveChange,
  requestGhostCardTaskArchive,
  setGhostCardTaskAutoArchiveArmed,
} from '@/cindy-brain/ghostCardTaskArchive';
import { fillGhostCardIcons } from '@/cindy-brain/ghostCardIcons';
import { usePrStatuses, useTaskPrArchiveEligibility } from '@/contexts/PrRefsContext';
import {
  extractGhostCardGallerySrcs,
  getGhostCardGalleryImages,
  ghostCardGalleryId,
} from '@/cindy-brain/ghostCardGallery';
import {
  GHOST_CARD_ACTION_INFLIGHT_MS,
  GHOST_CARD_HEIGHT_MAX,
  GHOST_CARD_HEIGHT_MIN,
  isFullWidthGhostCardHtml,
  isGhostCardCopyLinkAllowed,
  isGhostCardLinkAllowed,
  isGhostCardModelSelection,
  type GhostCardModelSelection,
} from '@/../shared/ghost';

/** 卡片画布宽度上限(与 tool-output 图卡同规格,设计稿按 460 出的)。 */
const CARD_MAX_WIDTH = 460;

/* ── data-ghost-audio 卡内播放器(宿主托管插槽)──────────────────────────
 * 意识在卡里声明 <div data-ghost-audio="cindy-media://…">,宿主受信桥清空其
 * 子树、注入与基座 ChatAudioCard **同款**的播放器行(播放/暂停 + 进度 scrub +
 * 时间标签,同尺寸同 token);<audio> 实体活在宿主文档(卡内 CSP 不放行
 * media,也无需放行),经 registerMedia 全局互斥总线管理——与基座播放器
 * 互斥、切会话 stopAllMedia 一并兜底。卡内零脚本不变:意识只声明插槽,
 * 播放行为全部由宿主在父上下文驱动。 */

/** lucide Play(填充三角,右移 1px 视觉居中)/ Pause,与 ChatAudioCard 同形。 */
const AUDIO_PLAY_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="margin-left:1px" aria-hidden="true"><polygon points="6 3 20 12 6 21 6 3"/></svg>';
const AUDIO_PAUSE_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';

/** `175.96` → `2:55`(与 ChatAudioCard.formatDuration 同规则)。 */
function formatAudioClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.floor(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** 播放器行注入模板(1:1 ChatAudioCard 播放器行:28px 圆钮 + 11px 时间 +
 *  4px 进度条 + 10px 圆点;token 同源,fallback 取默认亮色主题实际值)。 */
function buildAudioRowHtml(durationLabel: string): string {
  const timeStyle =
    'flex-shrink:0;font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--msg-tool-card-chevron,#525252)';
  return (
    '<div data-x-row style="display:flex;align-items:center;gap:12px;user-select:none">' +
    '<button type="button" data-x-play aria-label="" style="display:flex;width:28px;height:28px;flex:0 0 auto;align-items:center;justify-content:center;border-radius:9999px;border:0;padding:0;cursor:pointer;background:var(--msg-tool-card-text,#262626);color:var(--msg-tool-card-bg,#ffffff)">' +
    AUDIO_PLAY_SVG +
    '</button>' +
    `<span data-x-cur style="${timeStyle}">0:00</span>` +
    '<div data-x-track style="flex:1;min-width:0"></div>' +
    `<span data-x-dur style="${timeStyle}">${durationLabel}</span>` +
    '</div>'
  );
}

/** srcdoc 脚手架:meta CSP 锁子资源 + 主题变量块 + 最小 reset;正文为主机
 *  净化产物。文字保持可选中(海报里的说明文案用户要能复制);图片禁拖拽保住
 *  海报手感。
 *  themeVars:主机主题的 `:root{color-scheme:…;--token:value}` 白名单变量块(见
 *  useGhostCardThemeVars),纯加法下发——意识引用 var(--xxx) 就跟主题,写死
 *  配色的意识不引用即无感知。其中 color-scheme 是**透明画布契约的前提**:
 *  它不跨文档继承,不声明时 Chromium 按 light 给 iframe 一张不透明白 canvas,
 *  于是不铺底色的全出血卡在暗色主题下整张变白(且切主题不变——白来自 UA)。
 *  取值与守卫见 ghostPanelTheme.readHostColorScheme。
 *  style-src 'unsafe-inline' 已放行本段内联样式。 */
function buildCardSrcDoc(sanitizedHtml: string, themeVars: string): string {
  return [
    '<!doctype html><html><head>',
    '<meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src cindy-media:; style-src \'unsafe-inline\'">',
    // 主题变量块放在基线 reset 之前:意识正文的净化后内联样式仍可覆盖,
    // var(--xxx) 供其按需取用;themeVars 为空(极端:store 未就绪)时不注空标签
    // ——正常路径下它恒含 color-scheme 声明,不会为空。
    themeVars ? `<style>${themeVars}</style>` : '',
    readGhostCardForm(sanitizedHtml) ? '<style>[data-ghost-form]{display:none}</style>' : '',
    // The host owns mail layout, including cards saved before this renderer version.
    readMailCard(sanitizedHtml) ? `<style>
      body > div:last-child{display:grid!important;grid-template-columns:minmax(0,1fr) auto;gap:2px 12px;padding:8px 12px!important;align-items:center}
      body > div:last-child > div:first-child{grid-column:1;grid-row:1;overflow-wrap:anywhere}
      body > div:last-child > div:last-child{display:contents!important}
      body > div:last-child > div:last-child > span{grid-column:1;grid-row:2;overflow-wrap:anywhere}
      body > div:last-child > div:last-child > div{grid-column:2;grid-row:1 / span 2}
      body > div:last-child > div:not(:first-child):not(:last-child){grid-column:1 / -1;grid-row:3;margin-top:0!important;overflow-wrap:anywhere}
    </style>` : '',
    // reduced-motion 门控是宿主强制(规则 7),不靠意识作者自觉:系统开了
    // 减弱动效时,动画版卡片的意识自绘动画一律停播(srcdoc 内 media query
    // 正常继承系统偏好)。背景仍由意识正文自己决定:透明画布是现行卡片
    // 作者契约,宿主不能强铺 surface 改变其它 Ghost 的视觉。
    // 窗口不可见时卡内动画的冻结不在这里做:CSS 选不出「只暂停无限循环动画」,通配
    // 规则会把 cardSanitizer 允许的有限动画(如 animation:f 1s)一并冻在中途帧,恢复可见
    // 时突兀。改由宿主用 Web Animations API 逐个判 iterations,见 hiddenAnimationGate 的
    // syncFrameAnimations 与下面 onLoad 的对齐。
    '<style>html,body{margin:0;padding:0;overflow:hidden;font-family:system-ui,-apple-system,sans-serif}img{max-width:100%;-webkit-user-drag:none;-webkit-user-select:none;user-select:none}@media (prefers-reduced-motion:reduce){*{animation:none!important}}</style>',
    `<style>${sliderCss}</style>`,
    '</head><body>',
    mailCardFooterHtml(sanitizedHtml),
    '</body></html>',
  ].join('');
}

/** 卡片内用户主动展开/收起时向消息流冒泡的事件名:消息流据此在短窗口内
 *  跳过贴底自动跟随,让展开区向下铺开,而不是被 pin-to-bottom 把头部顶上去。 */
export const CARD_EXPAND_TOGGLE_EVENT = 'xdt-card-expand-toggle';

/** Same native editor and action bridge, with the sidebar owning the scroll area. */
export function MailCardEditor({ callId, html, height, sessionId }: { callId: string; html: string; height: number; sessionId: string }) {
  const themeVars = useGhostCardThemeVars();
  const { t } = useTranslation();
  if (readMailCard(html)?.state === 'deleted') return <div className="p-3 text-13 text-muted-foreground">{mailCardStatus(readMailCard(html)!)}</div>;
  return <GhostCardCanvas callId={callId} html={html} height={height} sessionId={sessionId}
    themeVars={themeVars} ariaTitle={t('mailReader.title')} running={false} mailPanel />;
}

/**
 * Who drew a card. A local card names the plugin installed here; a remote card names the plugin
 * installed on the task's computer, whose permission to open links also applies.
 */
function useGhostCardOwner(callId: string, ghostId: string, locale: string) {
  const ghost = findInstalledGhostByInstanceId(useInstalledGhosts(), ghostId);
  const remote = useRemoteCardSource(callId);
  const identity = useRemoteCardIdentity(remote, ghostId, locale);
  if (remote) return { name: identity?.name ?? ghost?.manifest.name ?? ghostId, icon: identity?.icon ?? null, externalLinks: remote.externalLinks };
  return { name: ghost?.manifest.name ?? ghostId, icon: ghost?.iconDataUrl ?? null, externalLinks: ghost?.manifest.card?.externalLinks };
}

function useRemoteCardSource(callId: string): GhostRemoteCardSource | undefined {
  return useSyncExternalStore(subscribeGhostCards, () => {
    const entry = getGhostCardEntry(callId);
    return entry?.status === 'ready' ? entry.remote : undefined;
  });
}

/** A second view of the same card; actions keep the original call identity. */
export function GhostCardPreview({ callId, ghostId, html, sessionId, onEscape, settingsButtonRef }: {
  callId: string; ghostId: string; html: string; sessionId: string; onEscape?: () => void; settingsButtonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const themeVars = useGhostCardThemeVars();
  const { t, i18n } = useTranslation();
  const { name, externalLinks } = useGhostCardOwner(callId, ghostId, i18n.language);
  return <GhostCardCanvas callId={callId} html={html} height={GHOST_CARD_HEIGHT_MIN}
    sessionId={sessionId} themeVars={themeVars} running={false} persistHeight={false} onEscape={onEscape} settingsButtonRef={settingsButtonRef}
    ariaTitle={t('chat.ghostCall.cardAria', { name, tool: '' })}
    allowExternalLinks={externalLinks} />;
}

/**
 * 单块意识画布(母卡与衍生卡共用):沙箱 iframe + 点击桥(lightbox /
 * card-action / data-ghost-prompt 输入面板)+ 权威量高与写回。自带一层
 * 非裁切 relative 容器承载输入面板(画布壳 overflow-hidden 会裁面板)。
 */
function GhostCardCanvas({
  callId,
  html,
  animatedHtml,
  height,
  running,
  themeVars,
  ariaTitle,
  sessionId,
  allowExternalLinks,
  mailPanel = false,
  persistHeight = true,
  onEscape,
  settingsButtonRef,
}: {
  /** 本画布的卡片键(母卡 = 调用 callId;衍生卡 = spawnCallId)。 */
  callId: string;
  html: string;
  animatedHtml?: string;
  height: number;
  running: boolean;
  themeVars: string;
  ariaTitle: string;
  sessionId?: string;
  /** 插件是否声明了 card.externalLinks;未声明则卡内 data-ghost-link 不激活。 */
  allowExternalLinks?: boolean;
  mailPanel?: boolean;
  persistHeight?: boolean;
  onEscape?: () => void;
  settingsButtonRef?: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const { t } = useTranslation();
  const editorId = useId();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  // A card of a task on another computer: its clicks and stored height belong to that computer.
  const remote = useRemoteCardSource(callId);
  const remoteRef = useRef(remote);
  remoteRef.current = remote;
  useEffect(() => {
    if (!remote) return;
    prepareRemoteModelRoutes();
    return retainRemoteCardSession(remote.deviceId, remote.sessionId);
  }, [remote?.deviceId, remote?.sessionId]);
  const remotePrompt = useRemoteCardPromptFor(callId);
  // The iframe is not rebuilt when a plugin update adds card.externalLinks, so already-bound action handlers read this live.
  const allowExternalLinksRef = useRef(allowExternalLinks);
  allowExternalLinksRef.current = allowExternalLinks;
  const callIdRef = useRef(callId);
  callIdRef.current = callId;
  const htmlRef = useRef(html);
  htmlRef.current = html;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const liveDisposeRef = useRef<(() => void) | null>(null);
  const liveTargetsRef = useRef<HTMLElement[]>([]);
  const actionLockTimersRef = useRef<Map<HTMLElement, number>>(new Map());
  useEffect(() => () => {
    liveDisposeRef.current?.();
    liveTargetsRef.current = [];
    actionLockTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    actionLockTimersRef.current.clear();
  }, []);
  const formFields = useMemo(() => readGhostCardForm(html), [html]);
  const mail = useMemo(() => readMailCard(html), [html]);
  // A remote mail card's images stay on its computer; they are read through the remote media path.
  const remoteMailImageUrls = useMemo(() => !mail ? [] : [
    ...(mail.images ?? []).map(image => image.url),
    ...mail.fields.filter(field => field.kind === 'mail-attachments').flatMap(field =>
      visibleMailAttachments({ [field.name]: field.value }, field.name).flatMap(file => file.previewUrl ? [file.previewUrl] : [])),
  ], [mail]);
  const remoteMailImage = useRemoteMailImages(mail ? remote?.deviceId : undefined, remoteMailImageUrls);
  useEffect(() => {
    if (!mail?.pendingSend) return;
    let animatedFill: HTMLElement | null = null;
    let animation: Animation | undefined;
    const update = () => {
      const doc = iframeRef.current?.contentDocument;
      const status = doc?.querySelector('body > div:last-child > div:last-child > span');
      if (status) status.textContent = mailCardStatus(mail);
      const track = doc?.querySelector('[data-mail-progress]');
      const fill = track?.firstElementChild as HTMLElement | null;
      if (!track || !fill) return;
      const progress = 1 - mailSendRemainingFraction(mail);
      track.closest('button')?.setAttribute('aria-label', `${mail.pendingSend!.sendNowLabel}, ${mailCardStatus(mail)}`);
      fill.style.transform = `scaleX(${progress})`;
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        animation?.cancel();
        animatedFill = null;
      } else if (animatedFill !== fill) {
        animation?.cancel();
        animatedFill = fill;
        animation = fill.animate([{ transform: `scaleX(${progress})` }, { transform: 'scaleX(1)' }],
          { duration: Math.max(0, mail.pendingSend!.deadline - Date.now()), fill: 'forwards' });
      }
    };
    update();
    const timer = window.setInterval(update, 250);
    return () => { window.clearInterval(timer); animation?.cancel(); };
  }, [mail]);
  const changeAction = readGhostCardFormChange(html);
  const formKey = mail ? `mail:change:${mail.key}` : changeAction ?? JSON.stringify(formFields);
  const formRetired = !!mail?.supersededBy || ['sent', 'deleted'].includes(mail?.state ?? '');
  useEffect(() => () => {
    if (sessionId) releaseGhostCardFormDelivery(sessionId, `${callId}:${editorId}`);
  }, [sessionId, callId, editorId, formKey, formRetired]);
  const incoming = Object.fromEntries((formFields ?? []).map(field => [field.name, field.value]));
  const formState = useRef({ key: formKey, values: incoming, base: incoming, busy: false });
  const [formBusy, setFormBusy] = useState(false);
  const formDelivery = useRef(Promise.resolve(true));
  if (formState.current.key !== formKey) {
    formState.current = { key: formKey, values: incoming, base: incoming, busy: false };
  }
  formState.current.values = mergeGhostCardFormValues(formState.current.values, formState.current.base, incoming);
  formState.current.base = incoming;
  useEffect(() => {
    // Mail's local lock covers delivery only. After acknowledgement the mail
    // runtime owns cancellation, countdown and send deduplication; a draft echo
    // cannot tell this view whether another editor cancelled preparation.
    if (!mail) {
      formState.current.busy = false;
      setFormBusy(false);
    }
  }, [html, mail]);
  const [lightbox, setLightbox] = useState<ReturnType<typeof imageSourceSnapshotFields> | null>(null);
  // data-ghost-model 声明的 3D 预览:点击开应用内 3D 查看器(GLB 已在媒体
  // 总仓,blob 来源直读,预览图作 poster)。
  const [modelView, setModelView] = useState<{ url: string; poster: string } | null>(null);
  // data-ghost-prompt 类动作的宿主输入面板(与老基座 ChatImageActions 的
  // imgPrompt popover 同体验:点按钮 → 弹输入框 → 回车/发送)。卡内零脚本,
  // 输入框是宿主交互面(同 lightbox 一层),文字随 card-action 的 prompt 回传。
  const [promptAsk, setPromptAsk] = useState<{
    actionId: string;
    placeholder: string;
    top: number;
    left: number;
  } | null>(null);
  const [promptText, setPromptText] = useState('');
  // data-ghost-model-select 类动作的模型下拉框(锚在被点按钮下方,选中后随 card-action 回传)。
  const [modelAsk, setModelAsk] = useState<{
    actionId: string;
    initial: GhostCardModelSelection | null;
    clearAction?: string;
    clearLabel?: string;
    rect: { top: number; left: number; width: number; height: number };
  } | null>(null);
  // 弹面板那颗按钮的引用:发送时对它上锁(防连点),与普通按钮同一套锁。
  const promptSourceElRef = useRef<HTMLElement | null>(null);
  // data-ghost-link 外链确认框(卡片交互 v3):卡内声明式外链点击后先弹宿主
  // 确认框(展示真实域名 + 完整链接,防"文案写 A 链到 B"),用户确认才
  // openExternal。链接文案归意识,跳转链路由宿主独占——与 action/prompt 同一
  // 信任模型。值 = 待确认的 URL。
  const [linkAsk, setLinkAsk] = useState<string | null>(null);
  const [sessionLinks, setSessionLinks] = useState<HTMLElement[]>([]);
  const openCardLink = (url: string): void => {
    void window.electronAPI.openExternal(url).then((res) => {
      if (!res.success) toast.error(t('chat.ghostCall.linkOpenFailed'));
    });
  };
  // 卡内图片右键菜单(复制图片 / 打开所在目录):与 ChatImageView 同款交互。
  // 图片在沙箱 iframe 里,宿主的 React onContextMenu 收不到,由点击桥代挂
  // contextmenu 监听后把 iframe 坐标换算成宿主视口坐标弹这里的菜单。
  const [imgMenu, setImgMenu] = useState<{ x: number; y: number; src: string } | null>(null);
  // 卡内音频插槽右键菜单(打开音频所在目录,与 ChatAudioCard 同交互)。
  const [audioMenu, setAudioMenu] = useState<{ x: number; y: number; url: string } | null>(null);
  // data-ghost-audio 插槽的 <audio> 实体(宿主文档,按 url 去重复用——srcDoc
  // 重载/主题切换重建 UI 时同一实体接续播放,进度不断);binds = 每个 url 当前
  // 这版文档的事件解绑器(重注入前先解旧绑,防僵尸监听刷已死 DOM);
  // unregs = 互斥总线注销器。全部在组件卸载时统一收口。
  const audioMapRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const audioBindsRef = useRef<Map<string, () => void>>(new Map());
  const audioUnregsRef = useRef<(() => void)[]>([]);
  // 实测内容高:height 只当首帧初始值,图片全部加载后按 scrollHeight 权威
  // 实测覆盖(clamp 同一对常量),并写回卡片库——历史回放直接用准确高度
  // 挂载,零动画(规则 7)。图未到齐期间绝不下调(避免"缩一下再涨"两跳)。
  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);
  // 过渡只给"活卡换海报"用:首帧/历史回放的高度收敛必须瞬时贴合,不做
  // 可见动画;权威实测发生过一次之后的更新(换版)才允许缓动。
  // 两段式置位:权威实测那次 commit 里 settledOnce 必须还是 false(否则
  // transition 与新高度同帧生效,首次收敛就成了 200ms 缓动),所以实测时
  // 只立 pending 标记,等 commit 落地后的 effect 再放开缓动开关。
  const settledOnceRef = useRef(false);
  const pendingSettleRef = useRef(false);
  const renderedCardHtml = running && animatedHtml ? animatedHtml : html;
  // PR 状态位:用标题栏同一份状态(随它定时刷新)替换插件的兜底快照。
  const prSlotKey = useMemo(() => readPrStatusSlotKey(renderedCardHtml), [renderedCardHtml]);
  // 卡片可以声明多个 PR 的状态位:订阅会话的整张状态表,每个位各取各的。
  const { statuses: prStatuses } = usePrStatuses(prSlotKey ? (sessionId ?? '') : '');
  const { eligible: taskArchiveEligible } = useTaskPrArchiveEligibility(prSlotKey ? (sessionId ?? '') : '');
  const prStatusesRef = useRef(prStatuses);
  prStatusesRef.current = prStatuses;
  // 卡上有已合并、可在看过后自动归档的 PR(宿主自己查到的状态,见 applyTaskArchive)。
  const [taskAutoArchive, setTaskAutoArchive] = useState(false);
  // 待生效与已取消分别展示；只有待生效时记为「看过」。
  const [autoArchiveState, setAutoArchiveState] = useState<GhostCardTaskAutoArchiveState>('inactive');
  const autoArchivePending = autoArchiveState === 'pending';
  const autoArchiveStateRef = useRef(autoArchiveState);
  autoArchiveStateRef.current = autoArchiveState;
  const fillPrStatus = useCallback((doc: Document) => {
    doc.querySelectorAll<HTMLElement>('[data-ghost-pr-open-only], [data-ghost-pr-merge-ready], [data-ghost-task-archive], button[data-ghost-copy-link]').forEach((el) => {
      if (el.dataset.xdtSourceStyle === undefined) {
        el.dataset.xdtSourceStyle = el.getAttribute('style') ?? '';
      }
    });
    // Establish the host-supported display before open-only captures its fallback.
    // Later refreshes leave display exclusively under the PR visibility rules.
    doc.querySelectorAll<HTMLElement>('button[data-ghost-copy-link]').forEach((el) => {
      if (el.dataset.xdtCopyRevealed === '1' || !isGhostCardCopyLinkAllowed(el.dataset.ghostCopyLink ?? '')) return;
      el.dataset.xdtCopyRevealed = '1';
      el.style.setProperty('display', 'inline-flex', 'important');
    });
    if (!prSlotKey) return;
    setTaskAutoArchive(fillGhostCardPrStatus(doc, (key) => prStatusesRef.current.get(qualifiedCardPrKey(key)!) ?? prStatusesRef.current.get(key), t, taskArchiveEligible));
    fillGhostCardTaskAutoArchiveHint(doc, taskArchiveEligible ? autoArchiveStateRef.current : 'inactive', {
      pending: t('chat.ghostCall.taskAutoArchivePending'),
      cancel: t('chat.ghostCall.taskAutoArchiveCancel'),
      cancelled: t('chat.ghostCall.taskAutoArchiveCancelled'),
    }, () => { if (sessionId) cancelGhostCardTaskAutoArchive(sessionId); });
  }, [prSlotKey, sessionId, t, taskArchiveEligible]);
  // 卡片被原地换成不含任何 PR 标记的内容(card-update):这张卡自己不再有自动归档声明,资格随之撤销。
  useEffect(() => {
    if (!prSlotKey) setTaskAutoArchive(false);
  }, [prSlotKey]);
  // 同一任务里可能有好几张卡:只在这张卡变成(或不再是)可自动归档时改登记,卸载不撤销
  // (离开任务会卸载卡片,那正是要归档的时候)。
  const taskAutoArchiveRef = useRef(false);
  useEffect(() => {
    const was = taskAutoArchiveRef.current;
    taskAutoArchiveRef.current = taskAutoArchive;
    if (sessionId && taskAutoArchive !== was) setGhostCardTaskAutoArchiveArmed(sessionId, callId, taskAutoArchive);
  }, [sessionId, callId, taskAutoArchive]);
  useEffect(() => {
    if (!sessionId) return;
    const sync = (id: string) => {
      if (id === sessionId) setAutoArchiveState(getGhostCardTaskAutoArchiveState(sessionId));
    };
    sync(sessionId);
    return onGhostCardTaskAutoArchiveChange(sync);
  }, [sessionId]);
  // 「看过」= 这张符合条件、待生效的卡片在可见、聚焦的窗口里进入视野(别的卡片进入视野不算:
  // 用户没看到已合并那张卡及其取消提示);用户离开任务时任务页据此决定是否归档。
  useEffect(() => {
    if (!sessionId || !autoArchivePending || !taskAutoArchive || !taskArchiveEligible) return;
    const el = anchorRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    let inView = false;
    const check = () => {
      if (inView && document.visibilityState === 'visible' && document.hasFocus()) markGhostCardTaskSeen(sessionId);
    };
    const observer = new IntersectionObserver((entries) => {
      inView = entries.some((entry) => entry.isIntersecting);
      check();
    });
    observer.observe(el);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      observer.disconnect();
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [sessionId, autoArchivePending, taskAutoArchive, taskArchiveEligible]);
  const gallerySrcs = useMemo(
    () => extractGhostCardGallerySrcs(renderedCardHtml),
    [renderedCardHtml],
  );

  const measureHeight = useCallback(() => {
    const doc = iframeRef.current?.contentDocument;
    const body = doc?.body;
    if (!doc || !body) return;
    // scrollHeight is at least the iframe viewport height, so it cannot shrink after collapsing in-place.
    const rectHeight = body.getBoundingClientRect().height;
    const h = Math.ceil(rectHeight > 0 ? rectHeight : body.scrollHeight);
    if (h <= 0) return;
    const clamped = Math.min(GHOST_CARD_HEIGHT_MAX, Math.max(GHOST_CARD_HEIGHT_MIN, h));
    const imagesPending = Array.from(doc.images).some((img) => !img.complete);
    if (imagesPending) {
      // 图未到齐只涨不缩(相对当前生效高度,含声明值):文档刚换时只有文字,
      // 矮测量会把卡压扁再弹回。
      setMeasuredHeight((prev) => (clamped > (prev ?? height) ? clamped : prev));
      return;
    }
    setMeasuredHeight(clamped);
    pendingSettleRef.current = true;
    // 权威实测双写回(fire-and-forget):内存卡片库(本次运行内重挂载即
    // 准确首帧)+ 磁盘(重启后的历史回放)。下次渲染不再经历
    // "声明值 → 实测值"的可见收敛。
    if (persistHeight && !formFields && Math.abs(clamped - height) > 2) {
      noteCardMeasuredHeight(callId, clamped);
      // A remote card is stored on its own computer; this one only keeps it in memory.
      if (!remoteRef.current) window.electronAPI?.ghosts?.reportCardHeight?.(callId, clamped)?.catch(() => {});
    }
  }, [callId, height, formFields, persistHeight]);

  /** data-ghost-audio 插槽装配:注入标准播放器行 + 双向接线(UI → audio 控制,
   *  audio 事件 → UI 刷新)。同 url 复用同一 <audio>(跨文档重载接续播放)。 */
  const bindAudioSlot = useCallback(
    (slot: HTMLElement, url: string) => {
      let audio = audioMapRef.current.get(url);
      if (!audio) {
        audio = new Audio();
        audio.preload = 'metadata';
        audio.src = url;
        audioMapRef.current.set(url, audio);
        audioUnregsRef.current.push(registerMedia(audio));
      }
      const a = audio;
      // 换文档重绑:先解上一版文档的 audio 监听(旧 render 闭包握着已死 DOM)。
      audioBindsRef.current.get(url)?.();

      const declared = Number(slot.dataset.ghostAudioDuration ?? '');
      const initialDur = Number.isFinite(a.duration) && a.duration > 0
        ? a.duration
        : Number.isFinite(declared) && declared > 0 ? declared : 0;
      slot.innerHTML = buildAudioRowHtml(formatAudioClock(initialDur));
      const btn = slot.querySelector<HTMLButtonElement>('[data-x-play]');
      const curEl = slot.querySelector<HTMLElement>('[data-x-cur]');
      const durEl = slot.querySelector<HTMLElement>('[data-x-dur]');
      const trackEl = slot.querySelector<HTMLElement>('[data-x-track]');
      if (!btn || !curEl || !durEl || !trackEl) return;
      // Mount the same production component inside the host-owned audio slot.
      const scrubberRoot = createRoot(trackEl);

      const getDur = (): number =>
        Number.isFinite(a.duration) && a.duration > 0
          ? a.duration
          : Number.isFinite(declared) && declared > 0 ? declared : 0;
      const render = (): void => {
        const d = getDur();
        scrubberRoot.render(<MediaScrubber currentTime={a.currentTime}
          duration={d}
          label={t('chat.media.audioProgress')}
          onSeek={(seconds) => { a.currentTime = seconds; render(); }} />);
        curEl.textContent = formatAudioClock(a.currentTime);
        durEl.textContent = formatAudioClock(d);
        btn.innerHTML = a.paused ? AUDIO_PLAY_SVG : AUDIO_PAUSE_SVG;
        btn.setAttribute(
          'aria-label',
          a.paused ? t('chat.media.audioPlay') : t('chat.media.audioPause'),
        );
      };
      const onEnded = (): void => {
        // 与 ChatAudioCard 同观感:播完回 0:00 待重播。
        a.currentTime = 0;
        render();
      };
      const evs = ['timeupdate', 'loadedmetadata', 'play', 'pause'] as const;
      for (const ev of evs) a.addEventListener(ev, render);
      a.addEventListener('ended', onEnded);
      audioBindsRef.current.set(url, () => {
        for (const ev of evs) a.removeEventListener(ev, render);
        a.removeEventListener('ended', onEnded);
        // Parent React cleanup may be committing; dispose the nested root afterward.
        queueMicrotask(() => scrubberRoot.unmount());
      });

      btn.addEventListener('click', () => {
        // 同 ChatAudioCard:play() 偶发 rejected(多 audio 抢播),吞掉由事件校正。
        if (a.paused) void a.play().catch(() => undefined);
        else a.pause();
      });
      // 右键 → 宿主菜单(打开音频所在目录);坐标换算同图片菜单。
      slot.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const f = iframeRef.current?.getBoundingClientRect();
        if (!f) return;
        iframeRef.current?.blur();
        setAudioMenu({ x: f.left + e.clientX, y: f.top + e.clientY, url });
      });
      render();
    },
    [t],
  );

  // 组件卸载:解绑 audio 监听、注销互斥总线、停播并释放媒体资源。
  useEffect(
    () => () => {
      audioBindsRef.current.forEach((unbind) => unbind());
      audioBindsRef.current.clear();
      audioUnregsRef.current.forEach((unreg) => unreg());
      audioUnregsRef.current = [];
      audioMapRef.current.forEach((a) => {
        a.pause();
        a.removeAttribute('src');
        a.load();
      });
      audioMapRef.current.clear();
    },
    [],
  );

  // 动作元素上锁(防连点):锁到意识 card-update 原地更新(立即解锁),或 INFLIGHT
  // 窗口自动解禁(意识没换卡也不卡死)。普通按钮点击与输入面板发送共用。
  const clearActionLocks = useCallback(() => {
    actionLockTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    actionLockTimersRef.current.clear();
  }, []);
  const lockActionEl = useCallback((el: HTMLElement, untilDelivered = false) => {
    const prevTimer = actionLockTimersRef.current.get(el);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
      actionLockTimersRef.current.delete(el);
    }
    el.setAttribute('aria-disabled', 'true');
    el.style.opacity = '0.5';
    el.style.pointerEvents = 'none';
    if (untilDelivered) return;
    const timer = window.setTimeout(() => {
      actionLockTimersRef.current.delete(el);
      el.removeAttribute('aria-disabled');
      el.style.opacity = '';
      el.style.pointerEvents = '';
    }, GHOST_CARD_ACTION_INFLIGHT_MS);
    actionLockTimersRef.current.set(el, timer);
  }, []);

  // 点击桥 + 量高:同源 iframe 加载完成或原地更新后给卡内图片/按钮/外链补挂桥,
  // 并在文档就绪/每张图加载后实测内容高。
  const attachClickBridge = useCallback(() => {
    const doc = iframeRef.current?.contentDocument;
    // Effects can run while srcDoc is replacing the document, before its root
    // or body exists. The existing iframe onLoad retries the bridge once ready.
    if (!doc?.documentElement || !doc.body) return;
    // 与宿主的装饰动画闸门对齐一次:窗口可能在本卡挂载之前就已隐藏,那时闸门的遍历
    // 还看不到这个 iframe。走闸门自己的入口,由它登记进共享的恢复集合 —— 自行 pause
    // 而不登记的话,窗口切回来时统一恢复路径不会 play 它们,这张卡的动画会永久停住。
    alignFrameWithGate(doc);
    // 在线指示随 [data-ghost-live] 集合变化增删;原地更新时同一批节点保持呼吸相位不断。
    if (iframeRef.current) {
      const liveTargets = Array.from(doc.querySelectorAll<HTMLElement>('[data-ghost-live]'));
      const prevTargets = liveTargetsRef.current;
      const changed =
        liveTargets.length !== prevTargets.length ||
        liveTargets.some((el, i) => el !== prevTargets[i]);
      if (changed) {
        liveDisposeRef.current?.();
        liveTargetsRef.current = liveTargets;
        liveDisposeRef.current = liveTargets.length
          ? startGhostCardLiveIndicators(doc, iframeRef.current)
          : null;
      }
    }
    fillPrStatus(doc);
    fillGhostCardIcons(doc);
    const imgs = doc.querySelectorAll<HTMLImageElement>('img[src^="cindy-media://"]');
    imgs.forEach((img) => {
      if (!img.closest('[data-ghost-action], [data-ghost-link]')) {
        img.style.cursor = 'pointer';
      }
      // 量高写回会让 height prop 变化 → effect 重跑,对同一份未重载的文档
      // 再走到这里;dataset 标记去重,避免重复挂监听(原地替换或换新文档时
      // 标记随旧节点消亡,自然重挂)。
      if (img.dataset.xdtBridged === '1') return;
      img.dataset.xdtBridged = '1';
      // 生成图整图淡入:未加载完的图先隐藏,等整张解码完成后 250ms 淡入——
      // 大图边解码边绘制会呈现"从上到下刷出来"的打印机观感,这里统一换成
      // "图纸落定"。已加载完的(历史回放/缓存命中)直接显示不做动画,避免
      // 翻历史闪烁;decode 失败(坏图/加载错误)兜底直接显示。一次性过渡、
      // 仅 opacity,非常驻动画(规则 7);减弱动效偏好下跳过过渡瞬时显示。
      if (!img.complete) {
        img.style.opacity = '0';
        if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          img.style.transition = 'opacity 250ms ease';
        }
        img.decode().catch(() => {}).then(() => {
          img.style.opacity = '1';
        });
      }
      // 图片点击的四级路由:data-ghost-action(动作按钮)> data-ghost-link
      // (外链,均由下面的循环挂)> data-ghost-model(3D 预览 → 应用内 3D
      // 查看器)> 普通看大图 lightbox。
      img.addEventListener('click', (e) => {
        if (img.closest('[data-ghost-action], [data-ghost-link]')) return;
        e.stopPropagation();
        // 焦点从 iframe 回到宿主，Esc／方向键／缩放键才能进入查看器。
        iframeRef.current?.blur();
        const modelUrl = img.dataset.ghostModel;
        if (modelUrl) {
          setModelView({ url: modelUrl, poster: img.src });
          return;
        }
        // 原地更新可以保留、插入或移除图片。点击时按当前 DOM 顺序定位，
        // 和任务图库共用筛选条件，避免把相同 URL 的不同位置混为一张。
        const index = getGhostCardGalleryImages(img.ownerDocument).indexOf(img);
        setLightbox(
          imageSourceSnapshotFields({
            src: img.src,
            sessionId,
            galleryId: index < 0 ? undefined : ghostCardGalleryId(callIdRef.current, index),
            enableGallery: true,
          }),
        );
      });
      // 右键 → 宿主图片菜单(复制图片 / 打开所在目录,与基座 ChatImageView 同
      // 交互;动作图也给——右键不该触发动作)。事件坐标是 iframe 文档视口系,
      // 加 iframe 自身视口偏移换算成宿主视口坐标(菜单 fixed 定位)。
      img.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const f = iframeRef.current?.getBoundingClientRect();
        if (!f) return;
        iframeRef.current?.blur();
        setImgMenu({ x: f.left + e.clientX, y: f.top + e.clientY, src: img.src });
      });
      // 图片尺寸决定内容高:加载完成(或失败塌陷)都重测一次。
      img.addEventListener('load', measureHeight);
      img.addEventListener('error', measureHeight);
    });
    // data-ghost-audio 播放器插槽:宿主接管渲染与播放(见 bindAudioSlot 顶注)。
    const audioSlots = doc.querySelectorAll<HTMLElement>('div[data-ghost-audio]');
    const presentAudioUrls = new Set<string>();
    audioSlots.forEach((slot) => {
      const url = slot.dataset.ghostAudio ?? '';
      // sanitizer 已白名单校验;此处再验协议一次作纵深(桥只吃 cindy-media)。
      if (!url.startsWith('cindy-media://')) return;
      presentAudioUrls.add(url);
      if (slot.dataset.xdtAudioBridged === '1') return;
      slot.dataset.xdtAudioBridged = '1';
      bindAudioSlot(slot, url);
    });
    // 换稿孤儿收口:意识 card-update 后不再有插槽的音频立即暂停并卸载旧播放器根。
    audioMapRef.current.forEach((a, url) => {
      if (!presentAudioUrls.has(url)) {
        if (!a.paused) a.pause();
        const unbind = audioBindsRef.current.get(url);
        if (unbind) {
          unbind();
          audioBindsRef.current.delete(url);
        }
      }
    });
    // 交互卡(v2):data-ghost-action 元素点击 → 宿主受信桥回传 card-action。
    // 卡内零脚本、点击委托全在这里(父层可信上下文,同源 iframe 无 allow-scripts)。
    const actionEls = doc.querySelectorAll<HTMLElement>('[data-ghost-action]');
    actionEls.forEach((el) => {
      if (allowExternalLinks && ghostCardSessionLinkId(el.dataset.ghostSessionLink ?? '')) return;
      const actionId = el.dataset.ghostAction ?? '';
      if (!actionId) return;
      if (!(el as HTMLButtonElement).disabled) el.style.cursor = 'pointer';
      if (el.dataset.xdtActionBridged === '1') return;
      el.dataset.xdtActionBridged = '1';
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        // 已锁(点过、等新卡)则忽略连点。
        if (el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled) return;
        // 插件更新后才声明 externalLinks:任务链接改由宿主直接跳转,不再走降级动作。
        if (allowExternalLinksRef.current && ghostCardSessionLinkId(el.dataset.ghostSessionLink ?? '')) return;
        const activeCallId = callIdRef.current;
        const activeHtml = htmlRef.current;
        if (el.dataset.ghostSubmit === 'true') {
          if (!readGhostCardForm(activeHtml) || formState.current.busy) return;
          formState.current.busy = true;
          setFormBusy(true);
          const mailSubmit = !!readMailCard(activeHtml);
          lockActionEl(el, mailSubmit);
          const unlock = () => {
            formState.current.busy = false;
            setFormBusy(false);
            el.removeAttribute('aria-disabled');
            el.style.opacity = '';
            el.style.pointerEvents = '';
          };
          const deliveryKey = `${activeCallId}:${editorId}`;
          const delivery = formDelivery.current;
          void delivery.then(async ok => {
            if (!mailSubmit && !ok) return { ok: false };
            if (sessionId && await pendingGhostCardFormDelivery(sessionId, mailSubmit ? deliveryKey : undefined) === false) return { ok: false };
            // A second view may have delivered edits since this iframe bound its listener.
            const entry = getGhostCardSnapshot().byCallId.get(activeCallId);
            const latest = entry?.status === 'ready' ? readGhostCardForm(entry.html) : null;
            const values = latest && entry?.status === 'ready' && readGhostCardFormChange(entry.html) === formState.current.key
              ? mergeGhostCardFormValues(formState.current.values, formState.current.base, Object.fromEntries(latest.map(f => [f.name, f.value])))
              : formState.current.values;
            const result = await dispatchGhostCardAction(activeCallId, actionId, { formValues: values });
            if (mailSubmit && result.ok && !ok && formDelivery.current === delivery) {
              formDelivery.current = Promise.resolve(true);
              if (sessionId) releaseGhostCardFormDelivery(sessionId, deliveryKey);
            }
            return result;
          }).then(result => {
            if (mailSubmit && !result.ok) toast.error(t('chat.ghostCall.formSyncFailed'));
            if (mailSubmit || !result.ok) unlock();
          }).catch(() => {
            if (mailSubmit) toast.error(t('chat.ghostCall.formSyncFailed'));
            unlock();
          });
          return;
        }
        // data-ghost-model-select 类动作:在按钮下方弹模型下拉框,选中后才派发。
        if (el.dataset.ghostModelSelect !== undefined) {
          const anchor = anchorRef.current;
          const iframeEl = iframeRef.current;
          if (!anchor || !iframeEl) return;
          iframeEl.blur();
          const o = anchor.getBoundingClientRect();
          const f = iframeEl.getBoundingClientRect();
          const r = el.getBoundingClientRect();
          let initial: GhostCardModelSelection | null = null;
          try {
            const value: unknown = JSON.parse(el.dataset.ghostModelSelect || 'null');
            if (isGhostCardModelSelection(value)) initial = value;
          } catch { /* 没有当前值:从空白选择开始 */ }
          const clearAction = el.dataset.ghostModelClearAction || undefined;
          const clearLabel = el.dataset.ghostModelClearLabel || undefined;
          setModelAsk({
            actionId,
            // The card states its model relative to the computer it runs on.
            initial: routeForPicker(initial, remoteRef.current),
            ...(clearAction && clearLabel ? { clearAction, clearLabel } : {}),
            rect: { top: f.top - o.top + r.top, left: f.left - o.left + r.left, width: r.width, height: r.height },
          });
          return;
        }
        // data-ghost-prompt 类动作:先弹宿主输入框收集文字,发送时才派发
        // (与老基座 imgPrompt popover 同体验;零输入直发会被上游拒)。
        if (el.dataset.ghostPrompt !== undefined) {
          const anchor = anchorRef.current;
          const iframeEl = iframeRef.current;
          if (!anchor || !iframeEl) return;
          // 面板锚在按钮下方:iframe 内坐标 + iframe 相对锚容器偏移;左缘
          // clamp 保证 288px 面板不出卡。焦点先离开 guest 文档(同 lightbox 坑)。
          iframeEl.blur();
          const o = anchor.getBoundingClientRect();
          const f = iframeEl.getBoundingClientRect();
          const r = el.getBoundingClientRect();
          promptSourceElRef.current = el;
          setPromptText('');
          setPromptAsk({
            actionId,
            placeholder: el.dataset.ghostPrompt || '',
            top: f.top - o.top + r.bottom + 6,
            left: Math.max(0, Math.min(f.left - o.left + r.left, Math.max(0, o.width - 292))),
          });
          return;
        }
        lockActionEl(el);
        void dispatchGhostCardAction(activeCallId, actionId);
      });
    });
    // 归档任务按钮:点击不回传插件,交给打开这个任务的任务页走标准归档流程。
    // 净化器保证它没有 data-ghost-action / data-ghost-link;藏着的时候(PR 还开着)不响应。
    doc.querySelectorAll<HTMLElement>('button[data-ghost-task-archive]').forEach((el) => {
      el.style.cursor = 'pointer';
      if (el.dataset.xdtArchiveBridged === '1') return;
      el.dataset.xdtArchiveBridged = '1';
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!sessionId || el.style.display === 'none') return;
        iframeRef.current?.blur();
        requestGhostCardTaskArchive(sessionId);
      });
    });
    // 复制链接按钮:插件写成 display:none,宿主认得才露出;点击不回传插件,由宿主写剪贴板,
    // 提示与任务顶栏 PR 浮窗的复制按钮一致。净化器保证它没有动作 / 外链 / 归档标记。
    doc.querySelectorAll<HTMLElement>('button[data-ghost-copy-link]').forEach((el) => {
      const url = el.dataset.ghostCopyLink ?? '';
      if (!isGhostCardCopyLinkAllowed(url)) return;
      el.setAttribute('aria-label', t('sharing.copyLink'));
      el.title = t('sharing.copyLink');
      el.style.cursor = 'pointer';
      if (el.dataset.xdtCopyBridged === '1') return;
      el.dataset.xdtCopyBridged = '1';
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        void navigator.clipboard.writeText(url).then(
          () => toast.success(t('ccAgent.sidebar.deepLink.copied')),
          () => toast.error(t('ccAgent.sidebar.deepLink.copyFailed')),
        );
      });
    });
    // 卡内外链(v3):data-ghost-link 元素点击 → 宿主确认框 → openExternal。
    // 净化器已白名单校验(整串 http/https 或导航专用任务链接);此处再验协议一次作纵深,并让
    // 动作声明优先(净化器已互斥,同为纵深)。
    // 须声明 card.externalLinks 才激活(未声明的插件属性保留但不挂桥)。
    const taskLinks: HTMLElement[] = [];
    if (allowExternalLinks) doc.querySelectorAll<HTMLElement>('[data-ghost-link], [data-ghost-session-link]').forEach((el) => {
      if (ghostCardSessionLinkId(el.dataset.ghostSessionLink ?? '') ||
          (ghostCardSessionLinkId(el.dataset.ghostLink ?? '') && !el.dataset.ghostAction)) {
        el.style.cursor = 'pointer';
        el.setAttribute('tabindex', '0');
        el.setAttribute('role', 'link');
        taskLinks.push(el);
        return;
      }
      if (el.dataset.ghostAction) return;
      const url = el.dataset.ghostLink ?? '';
      if (!isGhostCardLinkAllowed(url)) return;
      el.style.cursor = 'pointer';
      if (!el.getAttribute('tabindex')) el.setAttribute('tabindex', '0');
      el.setAttribute('role', 'link');
      if (el.dataset.xdtLinkBridged === '1') return;
      el.dataset.xdtLinkBridged = '1';
      const activateLink = (): void => {
        iframeRef.current?.blur();
        if (ghostCardLinkOpensDirectly(url)) openCardLink(url);
        else setLinkAsk(url);
      };
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        activateLink();
      });
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          activateLink();
        }
      });
    });
    setSessionLinks(previous => previous.length === taskLinks.length && previous.every((el, i) => el === taskLinks[i]) ? previous : taskLinks);
    measureHeight();
  }, [measureHeight, callId, lockActionEl, bindAudioSlot, allowExternalLinks, html, sessionId, fillPrStatus, t]);

  const cardSrcDoc = buildCardSrcDoc(renderedCardHtml, themeVars);
  const initialDocumentRef = useRef(cardSrcDoc);
  const appliedSrcDocRef = useRef<string | null>(null);
  const syncSettingsButton = useCallback((doc: Document) => {
    if (!settingsButtonRef) return;
    const button = doc.querySelector<HTMLButtonElement>('button[data-ghost-action="prui:settings"]') ?? null;
    settingsButtonRef.current = button;
    if (button && !doc.head.querySelector('style[data-xdt-host-style="hide-settings"]')) {
      // Live PR status updates may restore the plugin's inline display.
      // Hide only this preview's relocated control, never the chat card.
      const style = doc.createElement('style');
      style.dataset.xdtHostStyle = 'hide-settings';
      style.textContent = 'button[data-ghost-action="prui:settings"]{display:none!important}';
      doc.head.appendChild(style);
    }
  }, [settingsButtonRef]);
  const syncCardDocument = useCallback((fromLoad: boolean) => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc?.documentElement || !doc.body || !doc.head) return;
    const isBuiltDoc = Boolean(doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]'));
    const alreadyLoaded = doc.documentElement.dataset.xdtDocLoaded === '1';
    if (fromLoad) {
      doc.documentElement.dataset.xdtDocLoaded = '1';
      if (isBuiltDoc && (mail || (!alreadyLoaded && cardSrcDoc !== initialDocumentRef.current))) {
        if (!mail) clearActionLocks();
        updateGhostCardDocument(doc, cardSrcDoc, { preserveSubmitLock: Boolean(mail) });
      }
      appliedSrcDocRef.current = cardSrcDoc;
    } else if (isBuiltDoc && (alreadyLoaded || mail) && appliedSrcDocRef.current !== cardSrcDoc) {
      if (!mail) clearActionLocks();
      updateGhostCardDocument(doc, cardSrcDoc, { preserveSubmitLock: Boolean(mail) });
      appliedSrcDocRef.current = cardSrcDoc;
    }
    syncSettingsButton(doc);
    attachClickBridge();
  }, [mail, cardSrcDoc, clearActionLocks, syncSettingsButton, attachClickBridge]);
  useLayoutEffect(() => {
    syncCardDocument(false);
  }, [syncCardDocument]);

  useEffect(() => {
    // srcDoc 更新后 load 事件可能在 effect 前已触发(同进程同步解析),补挂一次。
    // 依赖含 running/animatedHtml/themeVars:主题切换与动静换装都走原地同步并重测。
    attachClickBridge();
  }, [html, animatedHtml, running, themeVars, attachClickBridge]);

  // 标题栏的 PR 状态刷新时重填当前文档(换行可能改变高度,随后重测)。
  useEffect(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc?.body || !prSlotKey) return;
    fillPrStatus(doc);
    measureHeight();
  }, [prStatuses, prSlotKey, fillPrStatus, measureHeight, autoArchiveState]);

  // 权威实测的高度提交落地后才放开缓动开关:依赖 measuredHeight = 只在
  // 新高度**已渲染提交**的那次 commit 之后翻闸——若挂在"每次渲染后跑",
  // attachClickBridge effect 内同步实测的路径(文档同步就绪时)会让立标
  // 与翻闸落在同一批 effect 里,首次收敛那帧就带上缓动了。
  useEffect(() => {
    if (pendingSettleRef.current) {
      pendingSettleRef.current = false;
      settledOnceRef.current = true;
    }
  }, [measuredHeight]);

  // 卡片换稿(意识 card-update 新文档)后旧面板的锚点/按钮都失效,直接收起。
  useEffect(() => {
    setPromptAsk(null);
    setImgMenu(null);
    setAudioMenu(null);
    setLinkAsk(null);
    setModelAsk(null);
  }, [html]);

  /** 图片右键菜单动作(与 ChatImageView 同一对 IPC;cindy-media 地址直用)。 */
  const copyMenuImage = async (): Promise<void> => {
    const src = imgMenu?.src;
    setImgMenu(null);
    if (!src) return;
    const res = await window.electronAPI.copyMediaToClipboard({ url: src });
    if (res.success) toast.success(t('chat.media.imageCopied'));
    else toast.error(res.error ?? t('chat.media.copyFailed'));
  };
  const revealMenuImage = async (): Promise<void> => {
    const src = imgMenu?.src;
    setImgMenu(null);
    if (!src) return;
    const res = await window.electronAPI.showItemInFolder({ url: src });
    if (!res.success) toast.error(res.error ?? t('chat.media.openFolderFailed'));
  };

  /** 外链确认框的醒目域名(URL 已过净化器白名单;解析失败显示空,正文仍有全串)。 */
  const linkAskHost = useMemo(() => {
    if (!linkAsk) return '';
    try {
      return new URL(linkAsk).host;
    } catch {
      return '';
    }
  }, [linkAsk]);

  /** 外链确认:用户点了「打开」→ 经既有受信通道 openExternal(main 再验协议)。 */
  const confirmOpenLink = (): void => {
    const url = linkAsk;
    setLinkAsk(null);
    if (!url) return;
    openCardLink(url);
  };

  /** 输入面板发送:非空文字 → 锁源按钮 + 派发带 prompt 的 card-action。 */
  const submitPrompt = (overrideText?: string): void => {
    const text = (overrideText ?? promptText).trim();
    if (!text || !promptAsk) return;
    const el = promptSourceElRef.current;
    if (el) lockActionEl(el);
    void dispatchGhostCardAction(callId, promptAsk.actionId, { prompt: text });
    setPromptAsk(null);
    setPromptText('');
  };

  return (
    // 非裁切 relative 锚容器:输入面板 absolute 于此(画布壳 overflow-hidden
    // 会裁面板,面板必须挂在裁切层之外)。
    <div ref={anchorRef} className={formFields && !mailPanel ? 'relative rounded-xl border border-border bg-[var(--surface-elevated)]' : 'relative'}>
      {formFields ? <GhostCardForm key={formKey} fields={formFields} disabled={formBusy || ['sent', 'sending', 'unconfirmed', 'deleting', 'deleted'].includes(readMailCard(html)?.state ?? '')}
        expanded={mailPanel}
        onEnlarge={mail && sessionId && !mailPanel ? () => { void openMailCard(sessionId, callId).catch(() => toast.error(t('chat.ghostCall.formSyncFailed'))); } : undefined}
        readOnly={['sent', 'deleted'].includes(readMailCard(html)?.state ?? '')}
        images={readMailCard(html)?.images}
        mediaUrl={remoteMailImage ?? undefined}
        // A remote task's computer takes files uploaded from here only when it says so (mailUpload).
        onAttach={readMailCard(html) && (!remote || remote.mailUpload) ? inline => {
          const mail = readMailCard(html)!;
          const remoteSource = remoteRef.current;
          if (remoteSource && inline) return;
          setFormBusy(true);
          const delivery = formDelivery.current.then(async () => {
            if (!remoteSource) return dispatchGhostCardAction(callId,
              `mail:${inline ? 'image' : 'attach'}:${mail.key}`, { formValues: formState.current.values }).then(r => r.ok);
            // The file is chosen and uploaded on this computer; only its transfer reference goes over.
            const picked = await window.electronAPI.ghosts.uploadRemoteMailAttachment(remoteSource.deviceId);
            if (!picked.ok) return false;
            if (!picked.attachment) return true;
            return dispatchGhostCardAction(callId, `mail:attach:${mail.key}`,
              { formValues: formState.current.values, mailAttachment: picked.attachment }).then(r => r.ok);
          });
          formDelivery.current = delivery;
          if (sessionId) trackGhostCardFormDelivery(sessionId, `${callId}:${editorId}`, delivery);
          void delivery.then(ok => { if (!ok) toast.error(t('chat.ghostCall.attachmentNotAdded')); }).finally(() => setFormBusy(false));
        } : undefined}
        onChange={values => {
          formState.current.values = values;
          if (changeAction) {
            const delivery = formDelivery.current.then(() => dispatchGhostCardAction(callId, changeAction, { formValues: values, formChange: true })
              .then(result => result.ok));
            formDelivery.current = delivery;
            if (sessionId) trackGhostCardFormDelivery(sessionId, `${callId}:${editorId}`, delivery);
            void delivery.then(ok => { if (!ok) toast.error(t('chat.ghostCall.formSyncFailed')); });
          }
        }} /> : null}
      {/* Editable forms share a frame with their plugin-provided footer.
          Ordinary plugin posters keep their original transparent canvas. */}
      <div className={formFields ? 'relative overflow-hidden rounded-b-xl border-t border-border' : 'relative overflow-hidden rounded-xl'}>
        <iframe
          ref={iframeRef}
          sandbox="allow-same-origin"
          srcDoc={initialDocumentRef.current}
          onLoad={() => {
            syncCardDocument(true);
            // Keyboard events in the sandbox document do not bubble to the popover.
            const doc = iframeRef.current?.contentDocument;
            if (onEscapeRef.current && doc?.documentElement && doc.documentElement.dataset.xdtEscapeBridged !== '1') {
              doc.documentElement.dataset.xdtEscapeBridged = '1';
              doc.addEventListener('keydown', (event) => {
                if (event.key === 'Escape') { event.preventDefault(); onEscapeRef.current?.(); }
              });
            }
          }}
          title={ariaTitle}
          className="block w-full border-0"
          style={{
            height: measuredHeight ?? height,
            // iframe 是 replaced element,UA frame chrome 不能指望子文档 reset
            // 覆盖;宿主侧显式清空,避免在圆角裁切处露出白边。
            border: 'none',
            outline: 'none',
            boxShadow: 'none',
            // 首帧/历史回放收敛瞬时贴合;只有活卡换海报(已有过权威实测)才缓动。
            transition: settledOnceRef.current ? 'height 200ms ease' : 'none',
          }}
        />
        {running && !animatedHtml ? (
          // 主机兜底扫光:意识没供动画版(或校验不过)时的统一"确实在动"
          // 信号。斜向光带 transform 平移,alpha 灰双主题通用;
          // pointer-events 穿透,不挡卡内图片点击。
          <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
            <div
              className="ghost-card-sweep absolute inset-y-0 left-0 w-2/5"
              style={{
                background:
                  'linear-gradient(100deg, rgba(127,127,127,0) 0%, rgba(160,160,160,0.16) 50%, rgba(127,127,127,0) 100%)',
              }}
            />
          </div>
        ) : null}
      </div>
      {sessionLinks.map((element, index) => <GhostCardSessionLink key={index} element={element} />)}
      {/* iframe 子文档不在宿主 querySelector 范围内。镜像零尺寸标记让既有
          DOM 位置映射仍看到完整顺序，避免相同 URL 的普通附件被错定位到
          插件图片；真正的图片和点击处理仍留在沙箱 iframe 内。 */}
      {gallerySrcs.map((src, imageIndex) => (
        <span
          key={ghostCardGalleryId(callId, imageIndex)}
          hidden
          aria-hidden
          data-gallery-src={src}
        />
      ))}

      {/* ── data-ghost-prompt 输入面板 / data-ghost-link 外链确认框(宿主交互面,
          点外部不关闭,见 GhostCardHostPrompts)。 */}
      {promptAsk ? (
        <GhostCardPromptPanel
          top={promptAsk.top}
          left={promptAsk.left}
          placeholder={promptAsk.placeholder}
          text={promptText}
          onTextChange={setPromptText}
          onSubmit={submitPrompt}
          onCancel={() => setPromptAsk(null)}
        />
      ) : null}
      {remotePrompt?.kind === 'model' ? (
        <RemoteCardModelRequest key={remotePrompt.request.requestId} prompt={remotePrompt} />
      ) : null}
      {modelAsk ? (
        <GhostCardModelSelect
          rect={modelAsk.rect}
          initial={modelAsk.initial}
          clearOption={modelAsk.clearAction && modelAsk.clearLabel ? {
            label: modelAsk.clearLabel,
            selected: modelAsk.initial === null,
            onSelect: () => {
              void dispatchGhostCardAction(callId, modelAsk.clearAction!)
                .then((r) => { if (!r.ok) toast.error(t('chat.ghostCall.modelSelectFailed')); });
            },
          } : undefined}
          onSelect={(route) => {
            void dispatchGhostCardAction(callId, modelAsk.actionId, { modelSelection: route })
              .then((r) => { if (!r.ok) toast.error(t('chat.ghostCall.modelSelectFailed')); });
          }}
          onClose={() => setModelAsk(null)}
        />
      ) : null}
      {linkAsk ? (
        <GhostCardLinkConfirm
          url={linkAsk}
          host={linkAskHost}
          onConfirm={confirmOpenLink}
          onCancel={() => setLinkAsk(null)}
        />
      ) : null}

      {/* ── 卡内图片右键菜单(宿主交互面;fixed 定位到换算后的视口坐标)── */}
      {imgMenu ? (
        <DropdownMenu open onOpenChange={(open) => { if (!open) setImgMenu(null); }}>
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              data-fixed-menu-anchor
              style={{
                position: 'fixed',
                left: imgMenu.x,
                top: imgMenu.y,
                width: 0,
                height: 0,
                pointerEvents: 'none',
              }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={2}>
            <DownloadImageMenuItem src={imgMenu.src} />
            <DropdownMenuItem onClick={() => void copyMenuImage()}>
              <Copy className="mr-2 h-4 w-4" />
              {t('chat.media.copyImage')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void revealMenuImage()}>
              <FolderOpen className="mr-2 h-4 w-4" />
              {t('chat.media.revealImage')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {/* ── 卡内音频插槽右键菜单(打开音频所在目录;cindy-media 地址直用)── */}
      {audioMenu ? (
        <DropdownMenu open onOpenChange={(open) => { if (!open) setAudioMenu(null); }}>
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              data-fixed-menu-anchor
              style={{
                position: 'fixed',
                left: audioMenu.x,
                top: audioMenu.y,
                width: 0,
                height: 0,
                pointerEvents: 'none',
              }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={2}>
            <DropdownMenuItem
              onClick={() => {
                const url = audioMenu.url;
                setAudioMenu(null);
                void window.electronAPI.showItemInFolder({ url }).then((res) => {
                  if (!res.success) toast.error(res.error ?? t('chat.media.openFolderFailed'));
                });
              }}
            >
              <FolderOpen className="mr-2 h-4 w-4" />
              {t('chat.media.revealAudio')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {lightbox ? (
        <ImageLightbox
          {...imageSourceSnapshotFields(lightbox)}
          galleryId={lightbox.galleryId}
          enableGallery={lightbox.enableGallery}
          onClose={() => setLightbox(null)}
          onSourceChangeCancelled={(displayed) =>
            setLightbox((current) =>
              current ? imageSourceSnapshotFields(displayed) : current,
            )
          }
        />
      ) : null}
      {modelView ? (
        <ModelLightbox
          source={{ kind: 'blob', url: modelView.url, poster: modelView.poster }}
          onClose={() => setModelView(null)}
        />
      ) : null}
    </div>
  );
}

export function GhostToolCard({
  callId,
  ghostId,
  toolName,
  toolInput,
  html,
  animatedHtml,
  height,
  running,
  sessionId,
}: {
  /** 卡片键(管子 callId;权威实测高写回卡片库用)。 */
  callId: string;
  ghostId: string;
  /** 该次 ghost_call 的意识侧工具名(toolInput.tool;仅展示)。 */
  toolName: string;
  /** 原始调用参数(头带展开区展示;工具行并入卡片后审计层在此)。 */
  toolInput: unknown;
  /** 主机净化后的卡片正文(静态版)。 */
  html: string;
  /** 意识自绘动画版(keyframes 已过白名单校验;仅 running 时装进画布)。 */
  animatedHtml?: string;
  /** 渲染高度(供片声明或历史权威实测;主机已 clamp)。 */
  height: number;
  running: boolean;
  sessionId?: string;
}): ReactNode {
  const { t, i18n } = useTranslation();
  const { name, icon, externalLinks } = useGhostCardOwner(callId, ghostId, i18n.language);
  // 主机主题变量块(白名单 token → :root):注进 srcDoc 头部,意识可选用
  // var(--xxx) 跟主题。主题切换时该串变化 → srcDoc 变化 → iframe 重载。
  const themeVars = useGhostCardThemeVars();
  const [paramsExpanded, setParamsExpanded] = useState(false);
  const paramsJson = useMemo(() => {
    try {
      return JSON.stringify(toolInput ?? {}, null, 2);
    } catch {
      return String(toolInput);
    }
  }, [toolInput]);

  // 衍生卡(card-action spawn 的新卡位,`<根>::sp<序>`):按前缀归组,堆叠
  // 渲染在母画布下方——母卡原封不动,MJ 抽卡式反复点。store bump 即重算。
  const cardSnapshot = useSyncExternalStore(subscribeGhostCards, getGhostCardSnapshot);
  const spawnCards = useMemo(
    () => listSpawnCards(callId),
    // version 是 store 的变更计数,充当重算信号。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [callId, cardSnapshot.version],
  );
  // 意识声明 state:'working' 的常驻过程卡(生成类跨调用刷进度):即使调用已
  // settle(running prop 已灭)也保持运行观感——动画继续播、chip 转圈。
  // 终版推送(state done / 未声明)会整卡换新,自然回归静态。
  const ownEntry = cardSnapshot.byCallId.get(callId);
  const ownWorking = ownEntry?.status === 'ready' && ownEntry.state === 'working';
  const effectiveRunning = running || ownWorking;

  const mail = readMailCard(html);
  const legacyMail = isLegacyMailCard(html);
  const history = legacyMail;
  const historyFields = mail?.fields ?? readGhostCardForm(html);
  const ariaTitle = t('chat.ghostCall.cardAria', { name, tool: toolName });

  if (readGhostCardSupersededBy(html)) return null;

  return (
    <div
      className="flex min-w-0 flex-col"
      style={{
        maxWidth: mail || legacyMail
          ? 'min(100%, max(480px, 75%))'
          : isFullWidthGhostCardHtml(html) ? '100%' : CARD_MAX_WIDTH,
      }}
      aria-label={ariaTitle}
      data-mail-call-id={mail ? callId : undefined}
    >
      {/* ── 归属小 chip(主机唯一主观渲染;意识不可触)──────────────────
          收敛自旧整宽身份 bar:只留"这块内容由某意识渲染"的信任签名——幽灵
          印记 + 意识名 + 运行/完成小状态点 + 展开箭头。点 chip 展开原始调用
          参数(审计透明层,与旧 bar 同一承诺)。chip 以下整块交给意识画布。 */}
      <button
        type="button"
        className="mb-2 flex max-w-full cursor-pointer items-center gap-1.5 self-start rounded-full border px-2 py-0.5 text-left"
        style={{ backgroundColor: 'var(--surface-chip)', borderColor: 'var(--border-default)' }}
        onClick={(e) => {
          // 展开是"就地看详情":先通知消息流跳过本次高度变化的贴底跟随
          // (否则贴底时 pin-to-bottom 会把头部顶上去,看起来像往上展开)。
          e.currentTarget.dispatchEvent(new CustomEvent(CARD_EXPAND_TOGGLE_EVENT, { bubbles: true }));
          setParamsExpanded((v) => !v);
        }}
        aria-expanded={paramsExpanded}
        aria-label={t('chat.ghostCall.cardParams')}
      >
        <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center overflow-hidden rounded-full">
          {icon ? (
            <img src={icon} alt="" className="h-full w-full object-cover" />
          ) : (
            <Ghost size={11} style={{ color: 'var(--text-secondary)' }} />
          )}
        </span>
        <span className="min-w-0 truncate text-11 font-medium" style={{ color: 'var(--text-secondary)' }}>
          {name}
        </span>
        <span className="flex h-3.5 w-3.5 items-center justify-center">
          {effectiveRunning ? (
            // 规则 7:常驻动画挂 HTML wrapper 的 transform,仅 running/working 挂载。
            <span
              className="inline-flex animate-spin motion-reduce:animate-none"
              title={t('chat.ghostCall.cardRunning')}
            >
              <Loader2 size={11} style={{ color: 'var(--text-tertiary)' }} />
            </span>
          ) : (
            <Check size={11} style={{ color: 'var(--text-tertiary)' }} aria-label={t('chat.ghostCall.cardDone')} />
          )}
        </span>
        <ChevronDown
          size={11}
          style={{
            color: 'var(--text-tertiary)',
            transform: paramsExpanded ? 'rotate(180deg)' : 'none',
            transition: 'transform 150ms ease',
          }}
        />
      </button>

      {/* ── 调用参数展开区(主机绘制;audit 层,意识摸不到)──────────── */}
      {paramsExpanded ? (
        <div
          className="mb-1 rounded-[8px] border px-3 py-2"
          style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border-default)' }}
        >
          {toolName ? (
            <div
              // design: intrinsic-geometry — 行内代码，与 Markdown 行内代码同为 6px（DESIGN.md §5 内容排版）
              className="mb-1 inline-block rounded-[6px] px-1.5 py-px font-mono text-10"
              style={{ backgroundColor: 'var(--surface-chip)', color: 'var(--text-secondary)' }}
            >
              {toolName}
            </div>
          ) : null}
          <div
            className="mb-1 text-10 font-medium tracking-[0.5px]"
            style={{ color: 'var(--text-tertiary)' }}
          >
            {t('chat.ghostCall.cardParams')}
          </div>
          <pre
            className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-11 leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            {paramsJson}
          </pre>
        </div>
      ) : null}

      {/* ── 母卡画布 ─────────────────────────────────────────────────── */}
      {mail?.state === 'deleted' ? (
        <div role="status" className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-[var(--surface-elevated)] px-3 py-2 text-sm text-muted-foreground">
          <span className="shrink-0">{mailCardStatus(mail)}</span>
          {mail.fields.find(f => f.name === 'subject')?.value && <span className="truncate" title={mail.fields.find(f => f.name === 'subject')?.value}>
            · {mail.fields.find(f => f.name === 'subject')?.value}
          </span>}
        </div>
      ) : history ? (
        <GhostMailHistory fields={historyFields ?? []} legacy={legacyMail} />
      ) : <GhostCardCanvas
        callId={callId}
        html={html}
        animatedHtml={animatedHtml}
        height={height}
        running={effectiveRunning}
        themeVars={themeVars}
        ariaTitle={ariaTitle}
        sessionId={sessionId}
        allowExternalLinks={externalLinks}
      />}

      {/* ── 衍生卡(card-action 触发的新结果;母卡保留,可反复抽卡)────────
          每张是视觉独立的新卡片:间距拉开 + 精简归属 chip(无参数展开),
          state:'working' 的过程态卡带运行状态点 + 画布扫光。 */}
      {spawnCards.map((s) => {
        const spawnRunning = s.entry.state === 'working';
        return (
          <div key={s.callId} className="mt-2.5 flex flex-col">
            <div
              className="mb-2 flex max-w-full items-center gap-1.5 self-start rounded-full border px-2 py-0.5"
              style={{ backgroundColor: 'var(--surface-chip)', borderColor: 'var(--border-default)' }}
            >
              <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center overflow-hidden rounded-full">
                {icon ? (
                  <img src={icon} alt="" className="h-full w-full object-cover" />
                ) : (
                  <Ghost size={11} style={{ color: 'var(--text-secondary)' }} />
                )}
              </span>
              <span className="min-w-0 truncate text-11 font-medium" style={{ color: 'var(--text-secondary)' }}>
                {name}
              </span>
              <span className="flex h-3.5 w-3.5 items-center justify-center">
                {spawnRunning ? (
                  // 规则 7:常驻动画挂 HTML wrapper 的 transform,仅 working 挂载。
                  <span
                    className="inline-flex animate-spin motion-reduce:animate-none"
                    title={t('chat.ghostCall.cardRunning')}
                  >
                    <Loader2 size={11} style={{ color: 'var(--text-tertiary)' }} />
                  </span>
                ) : (
                  <Check size={11} style={{ color: 'var(--text-tertiary)' }} aria-label={t('chat.ghostCall.cardDone')} />
                )}
              </span>
            </div>
            <GhostCardCanvas
              callId={s.callId}
              html={s.entry.html}
              animatedHtml={s.entry.animatedHtml}
              height={s.entry.height}
              running={spawnRunning}
              themeVars={themeVars}
              ariaTitle={ariaTitle}
              sessionId={sessionId}
              allowExternalLinks={externalLinks}
            />
          </div>
        );
      })}
    </div>
  );
}
