import type { DesktopPermission, RemoteDesktopPermissions } from '@cindy/device-link';
import { resolvePreferredSystemLocale, type SupportedLocale } from '../../shared/locale.js';
import { MacComputerPermissionGuideNativeHost } from '../computer-permission-guide/MacComputerPermissionGuideNativeHost.js';

type Snapshot = RemoteDesktopPermissions & { appBundlePath?: string; permissionAppName: string };

export const STANDBY_APP_ICON = 'RemoteDesktop.icns';

export function standbyAppName(languages: readonly string[], resources?: readonly string[]) {
  if (resources && !resources.includes(STANDBY_APP_ICON)) return 'CindyRemoteDaemon';
  const locale = resolvePreferredSystemLocale(languages.filter(tag => /^(en|zh)(-|$)/i.test(tag)));
  if (locale === 'zh-CN' || locale === 'zh-Hans-x-lzh') return 'Cindy 远程桌面';
  if (locale === 'zh-TW' || locale === 'zh-Hant-x-lzh') return 'Cindy 遠端桌面';
  return 'Cindy Remote Desktop';
}

const COMPLETION_HOLD_MS = 1600;
const CONTINUATION_WINDOW_MS = 15_000;

const otherPermission = (permission: DesktopPermission): DesktopPermission =>
  permission === 'accessibility' ? 'screenRecording' : 'accessibility';

export class StandbyPermissionGuide {
  private close?: () => void;
  private continuation?: { permission: DesktopPermission; until: number };

  dismiss() {
    this.close?.();
  }

  async open(
    permission: DesktopPermission,
    locale: SupportedLocale,
    read: () => Promise<Snapshot>,
    current: () => boolean,
    advance?: (next: DesktopPermission) => void,
  ) {
    const continued = this.continuation?.permission === permission && Date.now() < this.continuation.until;
    this.continuation = undefined;
    this.dismiss();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let host: MacComputerPermissionGuideNativeHost | undefined;
    let finished = false;
    let dragged = false;
    const close = () => {
      if (this.close !== close) return;
      this.close = undefined;
      clearTimeout(timer);
      host?.dismiss();
    };
    this.close = close;
    const initial = await read().catch(() => null);
    if (this.close !== close || !current() || !initial?.appBundlePath || initial[permission] !== 'missing') return close();
    const bundle = initial.appBundlePath;
    const next = otherPermission(permission);
    const steps = initial[next] === 'missing'
      ? { step: 1, stepCount: 2 }
      : continued ? { step: 2, stepCount: 2 } : {};
    const state = (granted = false) => ({
      accessibilityGranted: permission !== 'accessibility' || granted,
      screenRecordingGranted: permission !== 'screenRecording' || granted,
      draggedAccessibility: dragged && permission === 'accessibility',
      draggedScreenRecording: dragged && permission === 'screenRecording',
      ...steps,
    });
    let proceed = close;
    const finish = (snapshot: Snapshot) => {
      finished = true;
      clearTimeout(timer);
      proceed = () => {
        if (this.close !== close) return;
        close();
        if (!advance || snapshot[next] !== 'missing' || !current()) return;
        this.continuation = { permission: next, until: Date.now() + CONTINUATION_WINDOW_MS };
        advance(next);
      };
      host?.update(state(true));
      timer = setTimeout(() => proceed(), COMPLETION_HOLD_MS);
    };
    const until = Date.now() + 180_000;
    let checking = false;
    const check = async () => {
      if (checking || finished || this.close !== close) return;
      if (!current() || Date.now() >= until) return close();
      checking = true;
      clearTimeout(timer);
      const snapshot = await read().catch(() => null);
      checking = false;
      if (finished || this.close !== close) return;
      if (!current() || snapshot?.appBundlePath !== bundle) return close();
      if (snapshot[permission] === 'granted') return finish(snapshot);
      if (snapshot[permission] !== 'missing') return close();
      timer = setTimeout(check, 2100);
    };
    host = new MacComputerPermissionGuideNativeHost({
      remoteDesktopName: initial.permissionAppName,
      onCloseRequested: close,
      onCompleted: () => proceed(),
      onExited: () => (finished ? proceed() : close()),
      onAuthSheetDismissed: check,
      onDragBegan: () => {},
      onDragEnded: (pane, operation) => {
        if (pane !== permission || this.close !== close || finished) return;
        dragged = (operation & 1) !== 0;
        host?.update(state());
        void check();
      },
    });
    const shown = await host.show(bundle, state(), locale).catch(() => false);
    if (!shown || this.close !== close || !current()) return close();
    if (!checking && !timer) timer = setTimeout(check, 2100);
  }
}
