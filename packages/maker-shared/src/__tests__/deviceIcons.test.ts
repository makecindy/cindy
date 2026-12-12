import { describe, expect, it } from 'vitest';
import {
  DEVICE_HARDWARE_GLYPHS,
  DEVICE_PRESET_ICON_IDS,
  isDeviceCustomImage,
  isDeviceHardwareGlyphId,
  isDevicePresetIcon,
  isValidDeviceCustomIcon,
  resolveAutoDevicePreset,
  type DeviceHardwareGlyphDef,
} from '../deviceIcons.js';

describe('deviceIcons', () => {
  it('validates preset icons and strict 48x48 PNG data URLs', () => {
    expect(isDevicePresetIcon('mac-studio')).toBe(true);
    expect(isDevicePresetIcon('cindy')).toBe(true);
    expect(isDevicePresetIcon('not-a-preset')).toBe(false);
    expect(isDevicePresetIcon(null)).toBe(false);

    const valid48x48Png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwAAAA';
    expect(isDeviceCustomImage(valid48x48Png)).toBe(true);
    expect(isValidDeviceCustomIcon(valid48x48Png)).toBe(true);
    expect(isDeviceCustomImage('https://example.com/a.png')).toBe(false);
    expect(isDeviceCustomImage('data:image/svg+xml;base64,PHN2Zy8+')).toBe(false);
    expect(isValidDeviceCustomIcon('https://example.com/a.png')).toBe(false);
  });

  it('defines non-empty SVG geometry for every hardware glyph id', () => {
    const hardwareIds = Object.keys(DEVICE_HARDWARE_GLYPHS);
    expect(hardwareIds.length).toBeGreaterThanOrEqual(24);
    for (const id of hardwareIds) {
      expect(isDeviceHardwareGlyphId(id)).toBe(true);
      expect(isDevicePresetIcon(id)).toBe(true);
      const glyph: DeviceHardwareGlyphDef =
        DEVICE_HARDWARE_GLYPHS[id as keyof typeof DEVICE_HARDWARE_GLYPHS];
      expect(Boolean(glyph.line || glyph.solid || glyph.mark)).toBe(true);
    }
    expect(DEVICE_PRESET_ICON_IDS).toContain('cindy');
    expect(isDeviceHardwareGlyphId('nonexistent')).toBe(false);
  });

  it('resolves official cloud hosts, Mac/Windows/Linux form factors, and Linux distros', () => {
    expect(
      resolveAutoDevicePreset({
        platform: 'linux',
        isCloudHost: true,
        modelLabel: 'Ubuntu 24.04 · Docker',
      }),
    ).toBe('cindy');

    expect(
      resolveAutoDevicePreset({
        platform: 'darwin',
        modelLabel: 'Mac Studio (M5 Ultra)',
        name: 'My MacBook Backup',
      }),
    ).toBe('mac-studio');
    expect(resolveAutoDevicePreset({ platform: 'darwin', modelLabel: 'Mac mini (M4)' })).toBe('mac-mini');
    expect(resolveAutoDevicePreset({ platform: 'darwin', modelLabel: 'MacBook Pro (16-inch)' })).toBe('macbook');
    expect(resolveAutoDevicePreset({ platform: 'darwin', modelLabel: 'iMac (24-inch)' })).toBe('imac');
    expect(resolveAutoDevicePreset({ platform: 'darwin', modelLabel: 'Mac Pro (2023)' })).toBe('mac-pro');
    expect(resolveAutoDevicePreset({ platform: 'darwin', name: 'Office Mac' })).toBeNull();

    expect(resolveAutoDevicePreset({ platform: 'ios', isMobile: true, name: "Dash's iPad" })).toBe('tablet');
    expect(resolveAutoDevicePreset({ platform: 'ios', isMobile: true, name: "Dash's iPhone" })).toBeNull();

    expect(resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'ASUS ROG Ally X' })).toBe('handheld');
    expect(resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'Microsoft Surface Pro 9' })).toBe('tablet');
    expect(resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'Beelink SER8 · Mini PC' })).toBe('mini-pc');
    expect(resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'ThinkPad X1 Carbon' })).toBe('laptop');
    expect(resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'Windows Desktop' })).toBe('pc-case');
    expect(resolveAutoDevicePreset({ platform: 'win32', modelLabel: 'VMware Virtual Platform' })).toBe('cloud');

    expect(
      resolveAutoDevicePreset({
        platform: 'linux',
        modelLabel: 'Raspberry Pi 5 Model B · Debian 12',
      }),
    ).toBe('raspberry-pi');
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Synology NAS' })).toBe('nas');
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Ubuntu 24.04 · Docker' })).toBe('docker');
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Ubuntu 24.04 · WSL' })).toBe('terminal');
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Ubuntu 24.04 LTS' })).toBe('ubuntu');
    expect(resolveAutoDevicePreset({ platform: 'linux', modelLabel: 'Arch Linux' })).toBe('arch');
    expect(resolveAutoDevicePreset({ platform: 'linux', app: 'cindy-host', name: 'worker-01' })).toBe('server');
  });
});
