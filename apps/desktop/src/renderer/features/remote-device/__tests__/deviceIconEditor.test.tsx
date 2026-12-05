// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CINDY_MARK_EARRING_COLOR } from '@cindy/model-providers/branding';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { DeviceIcon, renderDevicePresetGlyph } from '../DeviceIcon';
import { DeviceIconEditorDialog } from '../DeviceIconEditorDialog';
import { MenubarDeviceIconSync } from '../MenubarDeviceIconSync';
import { resolveAutoDevicePreset } from '../../../../shared/deviceIconResolver';
import {
  DEVICE_PRESET_ICON_IDS,
  __resetDeviceIconStoreForTests,
  forgetDeviceCustomIcon,
  getDeviceCustomIcon,
  isDeviceCustomImage,
  recordKnownCloudDeviceIds,
  setDeviceCustomIcon,
} from '../deviceIconStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

describe('DeviceIcon & DeviceIconEditorDialog', () => {
  beforeEach(() => {
    localStorage.clear();
    ownerTesting.reset();
    __resetDeviceIconStoreForTests();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
    ownerTesting.reset();
    __resetDeviceIconStoreForTests();
  });

  it('默认按 OS 平台渲染，官方云主机默认渲染 Cindy 图标，且按账号隔离持久化', () => {
    setDataOwnerGeneration('account-a', 1);
    const cloudView = render(
      <DeviceIcon deviceId="cloud-device-0123456789abcdef01234567" platform="linux" size={18} />,
    );
    expect(cloudView.container.innerHTML).toContain(CINDY_MARK_EARRING_COLOR);
    cloudView.unmount();

    // 通过已知云主机列表标记的云主机同样走 Cindy 图标
    recordKnownCloudDeviceIds(['managed-cloud-1']);
    const managedView = render(
      <DeviceIcon deviceId="managed-cloud-1" platform="linux" size={18} />,
    );
    expect(managedView.container.innerHTML).toContain(CINDY_MARK_EARRING_COLOR);
    managedView.unmount();

    // 自定义图标按账号隔离，切换账号不串号
    setDeviceCustomIcon('mac-1', 'laptop');
    expect(getDeviceCustomIcon('mac-1')).toBe('laptop');
    setDataOwnerGeneration('account-b', 2);
    expect(getDeviceCustomIcon('mac-1')).toBeNull();
    setDataOwnerGeneration('account-a', 3);
    expect(getDeviceCustomIcon('mac-1')).toBe('laptop');

    forgetDeviceCustomIcon('mac-1');
    expect(getDeviceCustomIcon('mac-1')).toBeNull();
  });

  it('校验非法自定义图片格式，拒绝非 48x48 PNG data URL', () => {
    expect(isDeviceCustomImage('https://example.com/icon.png')).toBe(false);
    expect(isDeviceCustomImage('data:image/svg+xml;base64,PHN2Zy8+')).toBe(false);
    setDeviceCustomIcon('mac-1', 'https://evil.example/x.png' as never);
    expect(getDeviceCustomIcon('mac-1')).toBeNull();
  });

  it('弹窗可选择预设图标并保存，也能一键恢复默认', () => {
    const onClose = vi.fn();
    render(
      <DeviceIconEditorDialog
        target={{
          deviceId: 'mac-studio',
          name: 'Dash的Mac Studio',
          platform: 'darwin',
          isCloudHost: false,
        }}
        onClose={onClose}
      />,
    );

    const saveBtn = screen.getByRole('button', { name: 'remoteDevice.iconEditor.save' });
    expect((saveBtn as HTMLButtonElement).disabled).toBe(true);

    // 选择预设「rocket」后保存按钮可用，保存即落盘
    fireEvent.click(screen.getByRole('radio', { name: 'remoteDevice.iconEditor.presets.rocket' }));
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(saveBtn);
    expect(getDeviceCustomIcon('mac-studio')).toBe('rocket');
    expect(onClose).toHaveBeenCalledTimes(1);

    // 再次打开并恢复默认
    cleanup();
    onClose.mockClear();
    render(
      <DeviceIconEditorDialog
        target={{
          deviceId: 'mac-studio',
          name: 'Dash的Mac Studio',
          platform: 'darwin',
          isCloudHost: false,
        }}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole('radio', { name: 'remoteDevice.iconEditor.default' }));
    fireEvent.click(screen.getByRole('button', { name: 'remoteDevice.iconEditor.save' }));
    expect(getDeviceCustomIcon('mac-studio')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('每个预设都有自己的图标，不会落到兜底的显示器图标', () => {
    const markupOf = (id: string) =>
      renderToStaticMarkup(<>{renderDevicePresetGlyph(id as never, 16)}</>);
    const fallback = markupOf('__not-a-preset__');
    const markup = DEVICE_PRESET_ICON_IDS.map(markupOf);

    expect(markup).not.toContain(fallback);
    expect(new Set(markup).size).toBe(DEVICE_PRESET_ICON_IDS.length);
  });

  it('按 Mac 形态、Windows 形态与 Linux 发行版/特色硬件自动识别默认图标，且硬件型号优先于设备名', () => {
    // 官方云主机最高优先
    expect(
      resolveAutoDevicePreset({
        platform: 'linux',
        isCloudHost: true,
        modelLabel: 'Ubuntu 24.04 · Docker',
      }),
    ).toBe('cindy');

    // macOS 形态识别 + modelLabel 优先于误导性设备名
    expect(
      resolveAutoDevicePreset({
        platform: 'darwin',
        modelLabel: 'Mac Studio (M5 Ultra)',
        name: 'My MacBook Backup',
      }),
    ).toBe('mac-studio');
    expect(resolveAutoDevicePreset({ platform: 'darwin', modelLabel: 'Mac mini (M4)' })).toBe(
      'mac-mini',
    );
    expect(
      resolveAutoDevicePreset({ platform: 'darwin', modelLabel: 'MacBook Air (15-inch, M3)' }),
    ).toBe('macbook');
    expect(resolveAutoDevicePreset({ platform: 'darwin', modelLabel: 'iMac (24-inch)' })).toBe(
      'imac',
    );
    expect(resolveAutoDevicePreset({ platform: 'darwin', modelLabel: 'Mac Pro (2023)' })).toBe(
      'mac-pro',
    );
    // 旧版未上报 modelLabel 时按设备名轻度兜底
    expect(resolveAutoDevicePreset({ platform: 'darwin', name: 'Macbook 14' })).toBe('macbook');
    expect(resolveAutoDevicePreset({ platform: 'darwin', name: 'Office Mac' })).toBeNull();

    // iPad 识别
    expect(resolveAutoDevicePreset({ platform: 'ios', isMobile: true, name: "Dash's iPad" })).toBe(
      'tablet',
    );

    // Windows 形态与特色机型
    expect(resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'ASUS ROG Ally X' })).toBe(
      'handheld',
    );
    expect(
      resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'Microsoft Surface Pro 9' }),
    ).toBe('tablet');
    expect(
      resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'Beelink SER8 · Mini PC' }),
    ).toBe('mini-pc');
    expect(
      resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'LENOVO ThinkPad X1 Carbon' }),
    ).toBe('laptop');
    expect(resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'Windows Desktop' })).toBe(
      'pc-case',
    );
    expect(
      resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'VMware Virtual Platform' }),
    ).toBe('cloud');

    // Linux 特色硬件优先于发行版，再按发行版，再按形态
    expect(
      resolveAutoDevicePreset({
        platform: 'linux',
        modelLabel: 'Raspberry Pi 5 Model B · Debian 12',
      }),
    ).toBe('raspberry-pi');
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Steam Deck · SteamOS' })).toBe(
      'handheld',
    );
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Synology NAS' })).toBe('nas');
    expect(
      resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Ubuntu 24.04 · Docker' }),
    ).toBe('docker');
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Ubuntu 24.04 · WSL' })).toBe(
      'terminal',
    );
    expect(
      resolveAutoDevicePreset({
        platform: 'linux',
        modelLabel: 'Ubuntu 24.04 LTS · Tencent Cloud',
      }),
    ).toBe('ubuntu');
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Debian GNU/Linux 12' })).toBe(
      'debian',
    );
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Arch Linux · Omarchy' })).toBe(
      'arch',
    );
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Fedora Linux 41' })).toBe(
      'fedora',
    );
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'NixOS 24.11' })).toBe('nixos');
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Alpine Linux 3.20' })).toBe(
      'alpine',
    );
    expect(
      resolveAutoDevicePreset({ platform: 'linux', app: 'cindy-host', name: 'worker-01' }),
    ).toBe('server');
  });

  // Owner report 2026-12-05: the menu bar's devices page ignored icons chosen here. The main
  // window pushes the active account's choices to main (menubar/deviceIcons.ts resolves them);
  // a missed push leaves the panel on automatic icons. The review regression is a new generation
  // for the same owner with unchanged preferences, without any parent re-render. Unit, jsdom;
  // this file ran in 2.90 s on its own.
  it('主窗口启动时、改图标后、切换账号后把当前账号的图标选择推给菜单栏面板，一次推送失败不影响之后的推送', async () => {
    setDataOwnerGeneration('account-a', 4);
    recordKnownCloudDeviceIds(['managed-cloud-1']);
    setDeviceCustomIcon('mac-1', 'rocket');
    const push = vi.fn().mockRejectedValueOnce(new Error('rejected')).mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', { menubarSetDeviceIconPrefs: push });
    render(<MenubarDeviceIconSync />);
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push).toHaveBeenLastCalledWith({
      dataOwnerId: 'account-a',
      ownerGeneration: 4,
      icons: { 'mac-1': 'rocket' },
      cloudIds: ['managed-cloud-1'],
    });

    act(() => setDeviceCustomIcon('mac-2', 'home'));
    await waitFor(() => expect(push).toHaveBeenCalledTimes(2));
    expect(push.mock.lastCall?.[0]).toMatchObject({ icons: { 'mac-1': 'rocket', 'mac-2': 'home' } });

    act(() => setDataOwnerGeneration('account-a', 5));
    expect(push).toHaveBeenCalledTimes(3);
    expect(push).toHaveBeenLastCalledWith({
      dataOwnerId: 'account-a',
      ownerGeneration: 5,
      icons: { 'mac-1': 'rocket', 'mac-2': 'home' },
      cloudIds: ['managed-cloud-1'],
    });

    // Another account's choices are pushed under its own stamp, never mixed with the previous one.
    act(() => setDataOwnerGeneration('account-b', 6));
    await waitFor(() => expect(push).toHaveBeenCalledTimes(4));
    expect(push).toHaveBeenLastCalledWith({ dataOwnerId: 'account-b', ownerGeneration: 6, icons: {}, cloudIds: [] });
  });

  // Review regression: unlike Electron's IPC, the browser shim is a synchronous no-op.
  // Unit, jsdom: a signed-in browser mounting the real sync must not crash.
  it('浏览器桥接同步返回 undefined 时，设备图标同步不会让主界面崩溃', () => {
    setDataOwnerGeneration('account-a', 1);
    const push = vi.fn(() => undefined);
    vi.stubGlobal('electronAPI', { menubarSetDeviceIconPrefs: push });

    expect(() => render(<MenubarDeviceIconSync />)).not.toThrow();
    expect(push).toHaveBeenCalledOnce();
  });
});
