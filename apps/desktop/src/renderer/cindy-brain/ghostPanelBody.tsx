import { DownloadImageMenuItem } from '@/components/chat/DownloadImageMenuItem';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, FolderOpen } from 'lucide-react';
import type { ContextMenuEvent, WebviewTag } from 'electron';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';

import { GHOST_SCHEME, ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost';
import {
  appendGhostPanelSlotToken,
  ghostPanelSlotScopeFromUrl,
  installedGhostStoragePart,
  installedGhostWebviewPartitionClaim,
} from '../../shared/pluginIdentity';
import { buildGhostMainViewThemeCss, createGhostThemeInjector, observeHostTheme } from './ghostPanelTheme';
import { registerGhostPanelForDetach } from './ghostPanelDetach';
import {
  clearGhostUnread,
  useElementVisible,
  useGhostUnread,
  useHostWindowForeground,
} from './ghostUnreadStore';

/**
 * 意识面板体(webview 供片)—— 顶层停靠 pane(ghostPanels)与插件页内面板
 * (features/plugin/GhostPagePanelHost)共用的渲染内核,从 ghostPanels.tsx 原样抽出:
 * 沙箱 webview 装载、主题注入、崩溃接管、媒体右键菜单,全部与宿主容器无关。
 * 安全边界不变:分区/地址由 main 侧 webview 附加闸验明正身(webview-security),
 * 本模块不因换容器多要任何特权。
 */

const log = createLogger('GhostWebview');

let nextPanelSlotRequestSeq = 0;

/** 面板 webview 被销毁的原因类别:卸载 / 依赖变化后原位重挂 / 崩溃或加载失败。 */
type WebviewCloseReason = 'unmount' | 'reload' | 'crash';

function toWebviewCloseReason(crashed: boolean, unmounting: boolean): WebviewCloseReason {
  if (crashed) return 'crash';
  return unmounting ? 'unmount' : 'reload';
}

/**
 * 面板错误接管态:芯片型意识崩溃 / 熔断时面板**不关闭**,
 * 原地显示错误信息 + 两个动作——「重载意识」(清熔断记账重新拉起)与
 * 「关闭意识」(转沉睡,面板收起,可到设置里再唤醒)。
 */
export function GhostPanelError({
  ghost,
  state,
  onReload,
}: {
  ghost: Pick<InstalledGhost, 'manifest' | 'dir' | 'namespace'> & Partial<Pick<InstalledGhost, 'approval'>>;
  state: string;
  /** 重载动作;缺省走 ghosts:reload(离屏沙箱路径),面板 webview 路径传本地重挂载。 */
  onReload?: () => void;
}): ReactNode {
  const { t } = useTranslation();
  const { manifest } = ghost;
  const instanceId = installedGhostStoragePart(ghost);
  const reload =
    onReload ?? (() => void window.electronAPI.ghosts.reload(instanceId).catch(() => {}));
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4">
      <ErrorNotice className="w-full" message={t(
          state === 'fused'
            ? 'settings.ghosts.panelError.fused'
            : 'settings.ghosts.panelError.crashed',
        )} actions={<>
        <Button variant="secondary" size="sm" compact
          type="button"
          onClick={reload}
        >
          {t('settings.ghosts.panelError.reload')}
        </Button>
        {/* 关闭 = 转沉睡,可逆动作,按 docs/design-rules/cindy-design-system.md 红色纪律走灰度次按钮(红只留错误图标)。 */}
        <Button
          variant="secondary"
          size="sm"
          compact
          type="button"
          onClick={() =>
            void window.electronAPI.ghosts.setEnabled(instanceId, false, ghostInstallApprovalToken(ghost.approval)).catch(() => {})
          }
        >
          {t('settings.ghosts.panelError.close')}
        </Button>
      </>} />
    </div>
  );
}

/** 面板媒体右键菜单的一次弹出:坐标(宿主窗口系)+ 主机换发的地址与类别。 */
export interface GhostPanelMediaMenuState {
  x: number;
  y: number;
  /** 主机拼装的 cindy-media:// 地址(过闸产物,直接喂通用媒体 IPC)。 */
  url: string;
  kind: 'image' | 'video';
}

/**
 * 意识面板产物的右键菜单:与聊天流 ChatImageView / ChatVideoView
 * 右键同款动作——复制文件(copyMediaToClipboard,文件引用形式)+ 打开所在
 * 目录(showItemInFolder)。菜单是宿主自绘(webview 里的右键经 Electron
 * context-menu 事件转出,面板自己画不了也伪造不了),地址已过 main 闸换发,
 * 两个动作走与聊天媒体完全相同的通用 IPC。
 * (页签形态的面板体右键走同一套菜单。)
 */
export function GhostPanelMediaMenu({
  menu,
  onClose,
}: {
  menu: GhostPanelMediaMenuState;
  onClose: () => void;
}): ReactNode {
  const { t } = useTranslation();

  async function handleCopy(): Promise<void> {
    const res = await window.electronAPI.copyMediaToClipboard({ url: menu.url });
    if (res.success) {
      toast.success(t(menu.kind === 'video' ? 'chat.media.videoCopied' : 'chat.media.imageCopied'));
    } else {
      toast.error(res.error ?? t('chat.media.copyFailed'));
    }
    onClose();
  }

  async function handleReveal(): Promise<void> {
    const res = await window.electronAPI.showItemInFolder({ url: menu.url });
    if (!res.success) {
      toast.error(res.error ?? t('chat.media.openFolderFailed'));
    }
    onClose();
  }

  return (
    <DropdownMenu
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DropdownMenuTrigger asChild>
        <span
          aria-hidden
          style={{
            position: 'fixed',
            left: menu.x,
            top: menu.y,
            width: 0,
            height: 0,
            pointerEvents: 'none',
          }}
        />
      </DropdownMenuTrigger>
      {/* 共享菜单默认在 dropdown 层(10010),压得过 webview 的合成层;
          不要再局部降回 z-50,否则菜单开了但看不见。 */}
      <DropdownMenuContent align="start" sideOffset={2}>
        {menu.kind === 'image' && <DownloadImageMenuItem src={menu.url} />}
        <DropdownMenuItem onClick={handleCopy}>
          <Copy className="mr-2 h-4 w-4" />
          {t(menu.kind === 'video' ? 'chat.media.copyVideo' : 'chat.media.copyImage')}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={handleReveal}>
          <FolderOpen className="mr-2 h-4 w-4" />
          {t(menu.kind === 'video' ? 'chat.media.revealVideo' : 'chat.media.revealImage')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * 从一次 webview 右键的命中参数里挑出本意识的媒体地址;不是媒体 cell 返回 null。
 * srcURL 优先(直接右键在 <img> / <video> 上,/media/ 形状),linkURL 兜底
 * (视频缩略 pointer-events:none 时命中的是外层 <a>,/preview/ 形状)。
 * 只认**本面板意识 id** 前缀——面板里出现别的意识地址(理论上只能是作者硬写)
 * 不弹菜单;严校验(指纹形状/归属/mime)仍在 main 闸,这里只是粗筛。
 */
export function pickGhostPanelMediaUri(
  params: { srcURL?: string; linkURL?: string },
  ghostId: string,
): string | null {
  const re = new RegExp(`^${GHOST_SCHEME}://${ghostId}/(media|preview)/[^/?#]+$`);
  for (const candidate of [params.srcURL, params.linkURL]) {
    if (candidate && re.test(candidate)) return candidate;
  }
  return null;
}

/**
 * 插件自绘页面的通用 webview 体:装载调用方已经从批准 manifest 选定的入口。
 * panel 与 main-view 只在 Host 入口和生命周期上不同，安全装载内核保持一份。
 * 分区/地址由 main 侧 webview 附加闸验明正身(webview-security),
 * 主题 token 在 dom-ready 注入、主机换肤时重灌(ghostPanelTheme)。
 * webview 崩溃 = 本地错误接管态(重载 = 原地重挂载,不经主机)。
 */
export function GhostWebviewBody({
  ghost,
  html,
  query,
  wallpaperCanvas = false,
  allowMultiple = false,
  tabId,
  isMainView = false,
  supportsDetachHandshake = false,
  onHostNode,
}: {
  ghost: Pick<InstalledGhost, 'manifest' | 'dir' | 'namespace'> & Partial<Pick<InstalledGhost, 'approval'>>;
  html: string | undefined;
  /**
   * 附在入口地址后的查询串(不含 `?`),如任务页的 `session=<id>`。协议供片与附加闸
   * 都只按 pathname 判定,查询串只给页面自己读。
   */
  query?: string;
  /** Main-view pages share the host canvas, including when docked or detached. */
  wallpaperCanvas?: boolean;
  /** 插件显式声明 `mainView.multiple: true` 时跳过单活槽位互斥。 */
  allowMultiple?: boolean;
  /** 右侧栏页签 id（用于移动 / 弹出 / 合并 / 拆卸前定点握手）。 */
  tabId?: string;
  /** 标记整页主视图（`/apps/<id>`），用于与旧页签形态面板区隔。 */
  isMainView?: boolean;
  /** 当前承载的视图是否在 manifest 显式声明了 `detachHandshake: true`。 */
  supportsDetachHandshake?: boolean;
  onHostNode?: (node: HTMLDivElement | null) => void;
}): ReactNode {
  const { manifest } = ghost;
  const instanceId = installedGhostStoragePart(ghost);
  const approvalToken = ghostInstallApprovalToken(ghost.approval);
  const [crashed, setCrashed] = useState(false);
  const partitionClaim = installedGhostWebviewPartitionClaim(ghost);
  const [generation, setGeneration] = useState(0);
  const [mediaMenu, setMediaMenu] = useState<GhostPanelMediaMenuState | null>(null);
  const detachMetaRef = useRef({ tabId, supportsDetachHandshake });
  detachMetaRef.current = { tabId, supportsDetachHandshake };

  // The host is swapping this instance's library on disk. Drop the webview
  // until the swap and the partition clear finish, then load from disk again,
  // so the old page cannot write its state over the swapped library.
  const [librarySwapping, setLibrarySwapping] = useState(false);
  useEffect(() => window.electronAPI?.ghosts?.onLibraryReplaced?.((payload) => {
    if (payload?.id !== instanceId) return;
    if (payload.phase === 'start') {
      setLibrarySwapping(true);
      return;
    }
    setLibrarySwapping(false);
    setGeneration((value) => value + 1);
  }), [instanceId]);
  // 销毁原因:crash 由 guest 事件显式标记;其余靠「是不是整个组件在卸载」区分
  // unmount 与依赖变化引起的 reload。卸载标记的 effect 必须排在 webview effect 之前,
  // 卸载时 React 按声明顺序跑清理,webview 清理读到的才是已置位的标记。
  const unmountingRef = useRef(false);
  const crashMarkedRef = useRef(false);
  useEffect(() => {
    unmountingRef.current = false;
    return () => {
      unmountingRef.current = true;
    };
  }, []);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const setHostNode = useCallback(
    (el: HTMLDivElement | null) => {
      hostRef.current = el;
      onHostNode?.(el);
    },
    [onHostNode],
  );

  useEffect(() => {
    if (crashed || !html || librarySwapping) return;
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let cleanupWebview: (() => void) | null = null;
    const targetSrc = `${GHOST_SCHEME}://${manifest.id}/${html}${query ? `?${query}` : ''}`;

    const mountWebview = (slotToken?: string): (() => void) => {
      crashMarkedRef.current = false;
      const webview = document.createElement('webview') as WebviewTag;
      webview.setAttribute('partition', partitionClaim);
      webview.setAttribute(
        'src',
        slotToken ? appendGhostPanelSlotToken(targetSrc, slotToken) : targetSrc,
      );
      webview.setAttribute('style', 'display:flex;flex:1 1 auto;width:100%;height:100%;');
      let themeTimer: ReturnType<typeof setTimeout> | null = null;
      // 状态机见 createGhostThemeInjector:换肤误触发去重、dom-ready(含拖动
      // 换位触发的 Electron 整页重载)无条件重灌,规则都封在里面(带单测)。
      const injector = createGhostThemeInjector(webview, wallpaperCanvas ? buildGhostMainViewThemeCss : undefined);
      // 突发属性变动(换肤瞬间多个属性接连翻动)合并成一次注入。
      const scheduleInjectTheme = () => {
        if (themeTimer !== null) return;
        themeTimer = setTimeout(() => {
          themeTimer = null;
          if (!disposed) injector.inject();
        }, 50);
      };
      let gone = false;
      let unregisterDetach: (() => void) | null = null;
      const onDomReady = () => injector.onDomReady();
      const onGone = () => {
        if (disposed) return;
        gone = true;
        unregisterDetach?.();
        unregisterDetach = null;
        crashMarkedRef.current = true;
        setCrashed(true);
      };
      // 主文档缺失、协议供片失败等必须进入可恢复错误态，不能留下白屏。
      // -3 = ABORTED（导航中断）；子 frame 失败也不代表主页面已经失效。
      const onFailLoad = (event: Electron.DidFailLoadEvent) => {
        if (disposed || event.errorCode === -3 || !event.isMainFrame) return;
        gone = true;
        unregisterDetach?.();
        unregisterDetach = null;
        crashMarkedRef.current = true;
        setCrashed(true);
      };
      // 右键产物 cell → 宿主自绘菜单(复制文件 / 打开所在目录,与聊天媒体同款)。
      // context-menu 是 Chromium 对真实右键的原生上报,guest 脚本 dispatchEvent
      // 触发不了;地址过 main 闸(形状/归属/mime)换发 cindy-media:// 后才弹,
      // 非本意识名下的产物静默不弹(与预览闸同纪律,不给沙箱差异面)。
      const onContextMenu = (e: ContextMenuEvent) => {
        const uri = pickGhostPanelMediaUri(e.params, manifest.id);
        if (!uri) return;
        // 坐标:webview 转发的 context-menu params.x/y 已经是宿主窗口坐标系
        // (OOPIF 命中测试按根帧算;Windows 实测 2077 > 面板宽,叠加 rect 会把
        // 菜单顶出屏外),直接用,不要再加 webview 偏移。
        const pos = { x: e.params.x, y: e.params.y };
        void window.electronAPI.ghosts.resolvePanelMedia(uri, 'menu', instanceId).then(
          ({ url, kind }) => {
            if (disposed) return;
            // 焦点还在 guest 里,不挪回宿主的话 Esc/方向键进不了菜单
            // (与 GhostMediaLightboxHost 同款处理)。
            const active = document.activeElement;
            if (active instanceof HTMLElement) active.blur();
            setMediaMenu({ ...pos, url, kind: kind ?? 'image' });
          },
          () => {
            /* 过闸失败:静默不弹(调用方无需区分原因)。 */
          },
        );
      };
      webview.addEventListener('dom-ready', onDomReady);
      webview.addEventListener('render-process-gone', onGone);
      webview.addEventListener('did-fail-load', onFailLoad);
      webview.addEventListener('context-menu', onContextMenu);
      const unobserveTheme = observeHostTheme(scheduleInjectTheme);
      host.appendChild(webview);
      unregisterDetach = registerGhostPanelForDetach({
        webview,
        instanceId,
        isMainView,
        supportsDetachHandshake: detachMetaRef.current.supportsDetachHandshake,
        getTabId: () => detachMetaRef.current.tabId,
        getSupportsDetachHandshake: () => detachMetaRef.current.supportsDetachHandshake,
        isAlive: () => !disposed && !gone && webview.isConnected,
      });
      // 每次创建 / 销毁各一条:只记插件实例 id、存活毫秒与原因类别,不带 URL 与页面内容。
      const createdAt = Date.now();
      log.info('webview created', { instanceId });
      return () => {
        unregisterDetach?.();
        unregisterDetach = null;
        const reason = toWebviewCloseReason(crashMarkedRef.current, unmountingRef.current);
        crashMarkedRef.current = false;
        log.info('webview destroyed', { instanceId, aliveMs: Date.now() - createdAt, reason });
        injector.dispose();
        if (themeTimer !== null) clearTimeout(themeTimer);
        unobserveTheme();
        webview.removeEventListener('dom-ready', onDomReady);
        webview.removeEventListener('render-process-gone', onGone);
        webview.removeEventListener('did-fail-load', onFailLoad);
        webview.removeEventListener('context-menu', onContextMenu);
        webview.remove();
        // 菜单与 webview 同生共死:原位升级/重载导致的重挂载把开着的旧菜单
        // 一并收掉,避免坐标/内容指向已不存在的旧面板上下文。
        setMediaMenu(null);
      };
    };

    const acquirePanelSlot = window.electronAPI?.ghosts?.acquirePanelSlot;
    const releasePanelSlot = window.electronAPI?.ghosts?.releasePanelSlot;
    if (allowMultiple || !acquirePanelSlot) {
      cleanupWebview = mountWebview();
      return () => {
        disposed = true;
        cleanupWebview?.();
        cleanupWebview = null;
      };
    }

    const requestId = `panel-slot-${++nextPanelSlotRequestSeq}`;
    const slotScope = ghostPanelSlotScopeFromUrl(targetSrc);
    let acquiredToken: string | null = null;
    const releasedIds = new Set<string>();
    const releaseId = (id: string) => {
      if (releasedIds.has(id)) return;
      releasedIds.add(id);
      void releasePanelSlot?.(instanceId, id, slotScope)?.catch?.(() => {});
    };

    void acquirePanelSlot(instanceId, requestId, slotScope).then(
      (lease) => {
        if (disposed) {
          if (lease?.acquired && lease.token) releaseId(lease.token);
          return;
        }
        if (!lease?.acquired || !lease.token) {
          setCrashed(true);
          return;
        }
        if (!host.isConnected) {
          releaseId(lease.token);
          return;
        }
        acquiredToken = lease.token;
        cleanupWebview = mountWebview(lease.token);
      },
      (err) => {
        if (disposed) return;
        log.warn('acquire panel slot failed', {
          instanceId,
          error: err instanceof Error ? err.message : String(err),
        });
        setCrashed(true);
      },
    );

    return () => {
      disposed = true;
      // 顺序约束:先 webview.remove() 卸载旧 guest,再释放单活许可,杜绝新旧 webview 并存。
      cleanupWebview?.();
      cleanupWebview = null;
      if (acquiredToken) {
        releaseId(acquiredToken);
      } else {
        // 等待 acquire 期间卸载:按 requestId 立即取消排队,避免泄漏或误触发 3s 强回收。
        releaseId(requestId);
      }
    };
    // version 入依赖:原位更新换版后 webview 重挂载,面板立刻跑新代码
    // (供片协议直读安装目录,不重挂会一直渲染旧版缓存的页面)。
  }, [allowMultiple, crashed, generation, librarySwapping, instanceId, approvalToken, partitionClaim, manifest.id, manifest.version, manifest.resolvedLocale, html, query, wallpaperCanvas]);

  if (crashed) {
    return (
      <GhostPanelError
        ghost={ghost}
        state="crashed"
        onReload={() => {
          setGeneration((g) => g + 1);
          setCrashed(false);
        }}
      />
    );
  }
  // data-ghost-webview:拖缝/拖面板期间 body.resizing-pane 让指针穿透
  // (globals.css 与内置浏览器 pool 同款规则)。
  return (
    <>
      <div ref={setHostNode} data-ghost-webview className="flex min-h-0 flex-1" />
      {mediaMenu ? (
        <GhostPanelMediaMenu menu={mediaMenu} onClose={() => setMediaMenu(null)} />
      ) : null}
    </>
  );
}

/**
 * 芯片型意识面板 wrapper。未读清零刻意留在 panel 生命周期，main-view
 * 即使展示同一个插件也不能误清 panel 的 badge。
 */
export function GhostChipPanelBody({
  ghost,
  tabId,
}: {
  ghost: Pick<InstalledGhost, 'manifest' | 'dir' | 'namespace'> & Partial<Pick<InstalledGhost, 'approval'>>;
  tabId?: string;
}): ReactNode {
  const { manifest } = ghost;
  /**
   * 面板体挂载 = 未读已读(badge 槽的 explicit 清零)。
   *
   * 清零收在这里而不是各宿主的"打开"动作里:面板体有三个宿主(插件页页签
   * GhostPagePanelHost、右侧栏插件视图页签 plugin-view 及其弹出窗口),
   * 挂载到本组件才是"内容确实在用户眼前"的唯一判据,三处天然对称。
   * unread 进依赖:面板**已经开着**时插件又点亮一次(后台拿到新内容),用户
   * 正看着它,不该留一颗清不掉的点。
   *
   * 清零的必要条件是**两层可见性同时成立**,缺一层都会把用户没看见的未读吞掉:
   *   1. `foreground` —— 宿主窗口可见且聚焦。停靠面板与独立面板窗口长期挂着,
   *      只看挂载的话,窗口最小化 / 失焦期间到来的未读会被一律清掉,常开面板的
   *      用户从此收不到这个插件的提醒(codex review P1)。
   *   2. `visible` —— 本面板**自己**占着可见面积。光有第 1 层还不够:同一个前台
   *      窗口里,另一个停靠面板被最大化时本面板仍然挂载,却被压成零宽/隐藏,
   *      用户根本没看到内容(codex review)。
   * 两层都满足的那一刻 effect 重跑并清零,语义正是「他看的时候才算看过」。
   */
  const unreadId = installedGhostStoragePart(ghost);
  const unread = useGhostUnread(unreadId);
  const foreground = useHostWindowForeground();
  const { ref: observeHost, visible } = useElementVisible();
  useEffect(() => {
    if (!unread || !foreground || !visible) return;
    clearGhostUnread(unreadId);
  }, [unreadId, unread, foreground, visible]);

  return (
    <GhostWebviewBody
      ghost={ghost}
      html={manifest.panel?.html}
      tabId={tabId}
      supportsDetachHandshake={manifest.panel?.detachHandshake === true}
      onHostNode={observeHost}
    />
  );
}
