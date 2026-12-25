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
  nativeShellChanged?: boolean;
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

  showTestFlightUpdate(params: {
    tfVersion: string;
    buildNumber: string;
    formalVersion?: string;
    currentBuildNumber?: string;
    nativeShellChanged?: boolean;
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
      nativeShellChanged: Boolean(params.nativeShellChanged),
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

export function registerAndroidUpdateSheetVisibilityReader(reader: () => boolean): void {
  androidSheetVisibilityReader = reader;
}

export function registerPreviewedNoticeWriter(
  writer: (version: string) => void | Promise<unknown>,
): void {
  previewedNoticeWriter = writer;
}

export const mobileUpdateNoticeStore = new MobileUpdateNoticeStore({
  isAndroidSheetVisible: () => androidSheetVisibilityReader(),
  onPreviewUpdateConfirmed: (version) => previewedNoticeWriter(version),
});
