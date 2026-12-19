import type { DesktopPermission, RemoteDesktopPermissions } from '@cindy/device-link';
import { resolvePreferredSystemLocale, type SupportedLocale } from '../../shared/locale.js';
import { MacComputerPermissionGuideNativeHost } from '../computer-permission-guide/MacComputerPermissionGuideNativeHost.js';

type Snapshot = RemoteDesktopPermissions & { appBundlePath?: string; permissionAppName: string };

export function standbyAppName(languages: readonly string[], resources?: readonly string[]) {
  if (resources && !resources.includes('RemoteDesktop.icns')) return 'CindyRemoteDaemon';
  const locale = resolvePreferredSystemLocale(languages.filter(tag => /^(en|zh)(-|$)/i.test(tag)));
  if (locale === 'zh-CN' || locale === 'zh-Hans-x-lzh') return 'Cindy 远程桌面';
  if (locale === 'zh-TW' || locale === 'zh-Hant-x-lzh') return 'Cindy 遠端桌面';
  return 'Cindy Remote Desktop';
}

export class StandbyPermissionGuide {
  private close?: () => void;

  dismiss() {
    this.close?.();
  }

  async open(
    permission: DesktopPermission,
    locale: SupportedLocale,
    read: () => Promise<Snapshot>,
    current: () => boolean,
  ) {
    this.dismiss();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let host: MacComputerPermissionGuideNativeHost | undefined;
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
    const until = Date.now() + 180_000;
    let checking = false;
    const check = async () => {
      if (checking || this.close !== close) return;
      if (!current() || Date.now() >= until) return close();
      checking = true;
      clearTimeout(timer);
      const next = await read().catch(() => null);
      checking = false;
      if (this.close !== close || !current() || next?.appBundlePath !== bundle || next[permission] !== 'missing') return close();
      timer = setTimeout(check, 2100);
    };
    const state = (dragged: boolean) => ({
      accessibilityGranted: permission !== 'accessibility',
      screenRecordingGranted: permission !== 'screenRecording',
      draggedAccessibility: dragged && permission === 'accessibility',
      draggedScreenRecording: dragged && permission === 'screenRecording',
    });
    host = new MacComputerPermissionGuideNativeHost({
      remoteDesktopName: initial.permissionAppName,
      onCloseRequested: close,
      onCompleted: close,
      onExited: close,
      onAuthSheetDismissed: check,
      onDragBegan: () => {},
      onDragEnded: (pane, operation) => {
        if (pane !== permission || this.close !== close) return;
        host?.update(state((operation & 1) !== 0));
        void check();
      },
    });
    const shown = await host.show(bundle, state(false), locale).catch(() => false);
    if (!shown || this.close !== close || !current()) return close();
    if (!checking && !timer) timer = setTimeout(check, 2100);
  }
}
