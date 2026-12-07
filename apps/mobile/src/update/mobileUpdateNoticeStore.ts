// 移动端统一更新 / 公告底部 Sheet 的外部状态库（useSyncExternalStore 驱动，无 React/RN 依赖）。
//
// 承接除 Android 应用内下载卡之外的全部方案 A 场景：
// 1. `bundle-update`：iOS App Store 正式包 / iOS 企业安装 / 旧 Android 浏览器兜底的「发现新版本」提示；
// 2. `testflight-update`：iOS 0.999.0 TestFlight 外部测试包的「发现新版本」提示；
// 3. `post-update-notice`：冷更 / 热更完成后首次进入主界面自动弹出的「已更新至新版」公告；
// 4. `changelog`：设置页「更新日志」手动打开的全量历史移动端公告。
//
// 优先级与互斥规则：
// - 强更阻断屏（ForcedUpdateGateContent）最高，不挂载业务树；
// - 待更新提示（AndroidUpdateSheet 可见态 / bundle-update / testflight-update）高于自动公告；
//   待更新提示打开时会自动收起正在显示的 `post-update-notice`，反过来自动公告绝不覆盖待更新提示；
// - 根部 MobileUpdateNoticeSheet 直接读取 StartupSplashOverlay 的实时 `splashActive`，启动图未退场前不弹出；
// - `post-update-notice` 仅在用户主动关闭后推进 `lastSeenVersion`；
// - `bundle-update` / `testflight-update` 在结构化公告已加载展示且用户点击主更新按钮时，
//   回调 `onPreviewUpdateConfirmed(notice.version)` 写入独立的 `previewedNoticeVersion`
//   （点击「稍后」/ 关闭或未展示结构化公告时不写入），避免冷更完成后重复弹出同一份公告；
// - `changelog` 绝不修改任何已读游标。

import {
  isAppStoreUrl,
  mobileReleaseNotesClient,
  type MobileReleaseNotes,
  type MobileReleaseNotesClient,
} from './mobileReleaseNotes';

export type MobileUpdateSheetMode =
  | 'bundle-update'
  | 'testflight-update'
  | 'post-update-notice'
  | 'changelog';

export type NoticeLoadStatus = 'idle' | 'loading' | 'loaded' | 'empty' | 'error';

export interface BundleUpdateSheetEntry {
  mode: 'bundle-update';
  version: string;
  currentVersion: string;
  preferredUrl: string;
  isAppStore: boolean;
  fallbackNotes?: string;
  noticeVersion?: string;
  cdnBaseUrl: string;
  currentDesktopVersion: string;
  onUpdate: () => void;
  onDismiss?: () => void;
}

export interface TestFlightUpdateSheetEntry {
  mode: 'testflight-update';
  tfVersion: string;
  buildNumber: string;
  formalVersion?: string;
  currentBuildNumber?: string;
  testflightUrl: string;
  fallbackNotes?: string;
  noticeVersion?: string;
  cdnBaseUrl: string;
  currentDesktopVersion: string;
  onUpdate: () => void;
  onDismiss?: () => void;
}

export interface PostUpdateNoticeSheetEntry {
  mode: 'post-update-notice';
  versions: string[];
  selectedVersion: string;
  advanceToVersion: string;
  cdnBaseUrl: string;
  onCompleteRead: (version: string) => void;
}

export interface ChangelogSheetEntry {
  mode: 'changelog';
  versions: string[];
  selectedVersion: string;
  cdnBaseUrl: string;
}

export type MobileUpdateSheetEntry =
  | BundleUpdateSheetEntry
  | TestFlightUpdateSheetEntry
  | PostUpdateNoticeSheetEntry
  | ChangelogSheetEntry;

export interface MobileUpdateNoticeState {
  entry: MobileUpdateSheetEntry | null;
  noticeStatus: NoticeLoadStatus;
  notice: MobileReleaseNotes | null;
  /** 历史版本日期缓存（版本号 → date 字符串），供切换胶囊展示 `v0.1.160 · 2026-12-04`。 */
  versionDates: Record<string, string>;
  locale: string;
}

export interface MobileUpdateNoticeStoreDeps {
  client?: MobileReleaseNotesClient;
  isAndroidSheetVisible?: () => boolean;
  onPreviewUpdateConfirmed?: (version: string) => void | Promise<unknown>;
}

function isPreUpdateMode(mode: MobileUpdateSheetMode): boolean {
  return mode === 'bundle-update' || mode === 'testflight-update';
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return Boolean(
    value
    && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function',
  );
}

export class MobileUpdateNoticeStore {
  private state: MobileUpdateNoticeState = {
    entry: null,
    noticeStatus: 'idle',
    notice: null,
    versionDates: {},
    locale: '',
  };
  private listeners = new Set<() => void>();
  private requestEpoch = 0;
  private client: MobileReleaseNotesClient;
  private isAndroidSheetVisible: () => boolean;
  private onPreviewUpdateConfirmed: (version: string) => void | Promise<unknown>;

  constructor(deps: MobileUpdateNoticeStoreDeps = {}) {
    this.client = deps.client ?? mobileReleaseNotesClient;
    this.isAndroidSheetVisible = deps.isAndroidSheetVisible ?? (() => false);
    this.onPreviewUpdateConfirmed = deps.onPreviewUpdateConfirmed ?? (() => {});
  }

  getSnapshot = (): MobileUpdateNoticeState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setState(next: MobileUpdateNoticeState): void {
    this.state = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  hasActivePreUpdatePrompt(): boolean {
    if (this.isAndroidSheetVisible()) return true;
    return this.state.entry !== null && isPreUpdateMode(this.state.entry.mode);
  }

  /** Android 更新卡变为可见时调用：自动收起低优先级的自动公告，避免双 Sheet 叠层。 */
  dismissAutoNotice(): void {
    if (this.state.entry?.mode === 'post-update-notice') {
      this.requestEpoch += 1;
      this.setState({
        ...this.state,
        entry: null,
        noticeStatus: 'idle',
        notice: null,
      });
    }
  }

  /** 展示 iOS 正式包 / 企业安装 / 旧 Android 兜底的「发现新版本」Sheet。 */
  showBundleUpdate(params: {
    version: string;
    currentVersion: string;
    preferredUrl: string;
    fallbackNotes?: string;
    noticeVersion?: string;
    cdnBaseUrl: string;
    currentDesktopVersion: string;
    locale: string;
    onUpdate: () => void;
    onDismiss?: () => void;
  }): void {
    const entry: BundleUpdateSheetEntry = {
      mode: 'bundle-update',
      version: params.version,
      currentVersion: params.currentVersion,
      preferredUrl: params.preferredUrl,
      isAppStore: isAppStoreUrl(params.preferredUrl),
      fallbackNotes: params.fallbackNotes?.trim() || undefined,
      noticeVersion: params.noticeVersion?.trim() || undefined,
      cdnBaseUrl: params.cdnBaseUrl,
      currentDesktopVersion: params.currentDesktopVersion,
      onUpdate: params.onUpdate,
      onDismiss: params.onDismiss,
    };
    const epoch = ++this.requestEpoch;
    this.setState({
      ...this.state,
      entry,
      noticeStatus: params.cdnBaseUrl ? 'loading' : (entry.fallbackNotes ? 'empty' : 'idle'),
      notice: null,
      locale: params.locale,
    });
    if (params.cdnBaseUrl) {
      void this.loadPreviewNotice(epoch, entry.cdnBaseUrl, {
        currentDesktopVersion: entry.currentDesktopVersion,
        preferredNoticeVersion: entry.noticeVersion,
        locale: params.locale,
      });
    }
  }

  /** 展示 0.999.0 TestFlight 外部测试包的「发现新版本」Sheet。 */
  showTestFlightUpdate(params: {
    tfVersion: string;
    buildNumber: string;
    formalVersion?: string;
    currentBuildNumber?: string;
    testflightUrl: string;
    fallbackNotes?: string;
    noticeVersion?: string;
    cdnBaseUrl: string;
    currentDesktopVersion: string;
    locale: string;
    onUpdate: () => void;
    onDismiss?: () => void;
  }): void {
    const entry: TestFlightUpdateSheetEntry = {
      mode: 'testflight-update',
      tfVersion: params.tfVersion,
      buildNumber: params.buildNumber,
      formalVersion: params.formalVersion?.trim() || undefined,
      currentBuildNumber: params.currentBuildNumber?.trim() || undefined,
      testflightUrl: params.testflightUrl,
      fallbackNotes: params.fallbackNotes?.trim() || undefined,
      noticeVersion: params.noticeVersion?.trim() || undefined,
      cdnBaseUrl: params.cdnBaseUrl,
      currentDesktopVersion: params.currentDesktopVersion,
      onUpdate: params.onUpdate,
      onDismiss: params.onDismiss,
    };
    const epoch = ++this.requestEpoch;
    this.setState({
      ...this.state,
      entry,
      noticeStatus: params.cdnBaseUrl ? 'loading' : (entry.fallbackNotes ? 'empty' : 'idle'),
      notice: null,
      locale: params.locale,
    });
    if (params.cdnBaseUrl) {
      void this.loadPreviewNotice(epoch, entry.cdnBaseUrl, {
        currentDesktopVersion: entry.currentDesktopVersion,
        preferredNoticeVersion: entry.noticeVersion,
        locale: params.locale,
      });
    }
  }

  /**
   * 展示冷更 / 热更完成后的「已更新至新版」自动公告 Sheet。
   * 若当前已有高优先级待更新 Sheet 或手动日志正在展示，返回 false 并放弃抢占。
   */
  showPostUpdateNotice(params: {
    versions: string[];
    initialNotice: MobileReleaseNotes;
    advanceToVersion: string;
    cdnBaseUrl: string;
    locale: string;
    onCompleteRead: (version: string) => void;
  }): boolean {
    if (this.hasActivePreUpdatePrompt()) return false;
    if (this.state.entry !== null) return false;
    if (params.versions.length === 0) return false;

    const selectedVersion = params.initialNotice.version || params.versions[0];
    const nextDates = { ...this.state.versionDates };
    if (params.initialNotice.date) {
      nextDates[selectedVersion] = params.initialNotice.date;
    }

    this.requestEpoch += 1;
    this.setState({
      ...this.state,
      entry: {
        mode: 'post-update-notice',
        versions: [...params.versions],
        selectedVersion,
        advanceToVersion: params.advanceToVersion,
        cdnBaseUrl: params.cdnBaseUrl,
        onCompleteRead: params.onCompleteRead,
      },
      noticeStatus: 'loaded',
      notice: params.initialNotice,
      versionDates: nextDates,
      locale: params.locale,
    });
    return true;
  }

  /** 从设置页「更新日志」打开历史移动端公告（强制加载索引，支持重试，绝不修改已读游标）。 */
  openChangelog(params: {
    cdnBaseUrl: string;
    locale: string;
    forceRefresh?: boolean;
  }): void {
    const epoch = ++this.requestEpoch;
    this.setState({
      ...this.state,
      entry: {
        mode: 'changelog',
        versions: [],
        selectedVersion: '',
        cdnBaseUrl: params.cdnBaseUrl,
      },
      noticeStatus: 'loading',
      notice: null,
      locale: params.locale,
    });
    void this.loadChangelogIndex(epoch, params.cdnBaseUrl, params.locale, Boolean(params.forceRefresh));
  }

  /** 在 `post-update-notice` 或 `changelog` 模式下切换查看其他版本。 */
  selectVersion(version: string, locale?: string): void {
    const current = this.state.entry;
    if (!current || (current.mode !== 'post-update-notice' && current.mode !== 'changelog')) {
      return;
    }
    if (!current.versions.includes(version)) return;
    const activeLocale = locale ?? this.state.locale;
    if (current.selectedVersion === version && this.state.noticeStatus === 'loaded') {
      return;
    }
    const epoch = ++this.requestEpoch;
    const cached = this.client.getCachedNotice(current.cdnBaseUrl, version, activeLocale);
    const updatedEntry: MobileUpdateSheetEntry = {
      ...current,
      selectedVersion: version,
    };
    if (cached) {
      const nextDates = cached.date
        ? { ...this.state.versionDates, [version]: cached.date }
        : this.state.versionDates;
      this.setState({
        ...this.state,
        entry: updatedEntry,
        noticeStatus: 'loaded',
        notice: cached,
        versionDates: nextDates,
        locale: activeLocale,
      });
      return;
    }

    this.setState({
      ...this.state,
      entry: updatedEntry,
      noticeStatus: 'loading',
      notice: null,
      locale: activeLocale,
    });
    void this.loadSingleVersion(epoch, current.cdnBaseUrl, version, activeLocale, false);
  }

  /** 手动重试（设置页「更新日志」或切换历史版本网络出错时调用）。 */
  retry(locale?: string): void {
    const current = this.state.entry;
    if (!current) return;
    const activeLocale = locale ?? this.state.locale;
    if (current.mode === 'changelog' && current.versions.length === 0) {
      this.openChangelog({
        cdnBaseUrl: current.cdnBaseUrl,
        locale: activeLocale,
        forceRefresh: true,
      });
      return;
    }
    if (current.mode === 'changelog' || current.mode === 'post-update-notice') {
      if (!current.selectedVersion) return;
      const epoch = ++this.requestEpoch;
      this.setState({
        ...this.state,
        noticeStatus: 'loading',
        notice: null,
        locale: activeLocale,
      });
      void this.loadSingleVersion(epoch, current.cdnBaseUrl, current.selectedVersion, activeLocale, true);
    }
  }

  /** 语言切换时从原始 JSON 缓存即时重选语种，不触发额外网络请求。 */
  syncLocale(locale: string): void {
    if (!locale || locale === this.state.locale) return;
    const current = this.state.entry;
    if (!current) {
      this.setState({ ...this.state, locale });
      return;
    }
    const versionToRelocalize = this.state.notice?.version
      ?? (current.mode === 'post-update-notice' || current.mode === 'changelog'
        ? current.selectedVersion
        : '');
    const relocalized = versionToRelocalize
      ? this.client.getCachedNotice(current.cdnBaseUrl, versionToRelocalize, locale)
      : null;
    this.setState({
      ...this.state,
      locale,
      ...(relocalized ? { notice: relocalized } : {}),
    });
  }

  /** 点击主操作按钮（前往 App Store / 去更新 / 前往 TestFlight / 知道了）。 */
  confirmPrimary(): void {
    const current = this.state.entry;
    if (!current) return;
    if (current.mode === 'bundle-update' || current.mode === 'testflight-update') {
      const action = current.onUpdate;
      const previewedVersion = this.state.noticeStatus === 'loaded'
        ? this.state.notice?.version
        : undefined;
      this.requestEpoch += 1;
      this.setState({
        ...this.state,
        entry: null,
        noticeStatus: 'idle',
        notice: null,
      });
      if (previewedVersion) {
        // 先等待 AsyncStorage 持久化落盘再跳外部商店/安装器，避免 App 立刻切后台或被替换进程导致写入丢失；
        // 存储异常不得阻断用户的更新跳转。
        let pending: unknown;
        try {
          pending = this.onPreviewUpdateConfirmed(previewedVersion);
        } catch {
          action();
          return;
        }
        if (isPromiseLike(pending)) {
          void Promise.resolve(pending)
            .catch(() => undefined)
            .finally(() => {
              action();
            });
          return;
        }
      }
      action();
      return;
    }
    this.close();
  }

  /** 关闭 Sheet（点「稍后」/ 点背板 / 返回键 / 点「知道了」）。 */
  close(): void {
    const current = this.state.entry;
    if (!current) return;
    this.requestEpoch += 1;
    this.setState({
      ...this.state,
      entry: null,
      noticeStatus: 'idle',
      notice: null,
    });
    if (current.mode === 'post-update-notice') {
      current.onCompleteRead(current.advanceToVersion);
    } else if (current.mode === 'bundle-update' || current.mode === 'testflight-update') {
      current.onDismiss?.();
    }
  }

  resetForTest(): void {
    this.requestEpoch += 1;
    this.state = {
      entry: null,
      noticeStatus: 'idle',
      notice: null,
      versionDates: {},
      locale: '',
    };
  }

  private async loadPreviewNotice(
    epoch: number,
    cdnBaseUrl: string,
    params: {
      currentDesktopVersion: string;
      preferredNoticeVersion?: string;
      locale: string;
    },
  ): Promise<void> {
    const notice = await this.client.fetchPreviewNoticeForUpdate(cdnBaseUrl, params);
    if (epoch !== this.requestEpoch) return;
    if (notice) {
      const nextDates = notice.date
        ? { ...this.state.versionDates, [notice.version]: notice.date }
        : this.state.versionDates;
      this.setState({
        ...this.state,
        noticeStatus: 'loaded',
        notice,
        versionDates: nextDates,
      });
    } else {
      // 待更新预览拉取不到或无更新版本公告时，静默回落到 fallbackNotes / 默认提示，不报红错。
      this.setState({
        ...this.state,
        noticeStatus: 'empty',
        notice: null,
      });
    }
  }

  private async loadChangelogIndex(
    epoch: number,
    cdnBaseUrl: string,
    locale: string,
    forceRefresh: boolean,
  ): Promise<void> {
    const indexResult = await this.client.fetchIndex(cdnBaseUrl, { forceRefresh });
    if (epoch !== this.requestEpoch) return;
    const current = this.state.entry;
    if (!current || current.mode !== 'changelog') return;

    if (indexResult.status === 'error') {
      this.setState({
        ...this.state,
        noticeStatus: 'error',
        notice: null,
      });
      return;
    }
    if (indexResult.status === 'not-found' || indexResult.data.length === 0) {
      this.setState({
        ...this.state,
        noticeStatus: 'empty',
        notice: null,
      });
      return;
    }

    const versions = indexResult.data;
    const selectedVersion = versions[0];
    this.setState({
      ...this.state,
      entry: {
        ...current,
        versions,
        selectedVersion,
      },
      noticeStatus: 'loading',
      notice: null,
    });
    await this.loadSingleVersion(epoch, cdnBaseUrl, selectedVersion, locale, forceRefresh);
  }

  private async loadSingleVersion(
    epoch: number,
    cdnBaseUrl: string,
    version: string,
    locale: string,
    forceRefresh: boolean,
  ): Promise<void> {
    const result = await this.client.fetchVersionNotice(cdnBaseUrl, version, locale, { forceRefresh });
    if (epoch !== this.requestEpoch) return;

    if (result.status === 'error') {
      this.setState({
        ...this.state,
        noticeStatus: 'error',
        notice: null,
      });
      return;
    }
    if (result.status === 'not-found') {
      this.setState({
        ...this.state,
        noticeStatus: 'empty',
        notice: null,
      });
      return;
    }
    const nextDates = result.data.date
      ? { ...this.state.versionDates, [result.data.version]: result.data.date }
      : this.state.versionDates;
    this.setState({
      ...this.state,
      noticeStatus: 'loaded',
      notice: result.data,
      versionDates: nextDates,
    });
  }
}

let androidSheetVisibilityReader: () => boolean = () => false;
let previewedNoticeWriter: (version: string) => void | Promise<unknown> = () => {};

/** 由 AndroidUpdateSheet 注册可见性读取函数，避免 store 直接循环依赖 androidInstaller。 */
export function registerAndroidUpdateSheetVisibilityReader(reader: () => boolean): void {
  androidSheetVisibilityReader = reader;
}

/** 由 MobileUpdateNoticeSheet 注册已预览版本写入函数，保持本模块零 RN/AsyncStorage 依赖。 */
export function registerPreviewedNoticeWriter(
  writer: (version: string) => void | Promise<unknown>,
): void {
  previewedNoticeWriter = writer;
}

export const mobileUpdateNoticeStore = new MobileUpdateNoticeStore({
  isAndroidSheetVisible: () => androidSheetVisibilityReader(),
  onPreviewUpdateConfirmed: (version) => previewedNoticeWriter(version),
});
