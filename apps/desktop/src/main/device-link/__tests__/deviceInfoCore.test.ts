import { describe, expect, it } from 'vitest';
import {
  buildDeviceInfo,
  formatLinuxModelLabel,
  formatMacModelIdentifier,
  formatWindowsModelLabel,
  parseMacModelNameFromProfiler,
  parseMacProductNameFromIoreg,
} from '../deviceInfoCore';

describe('deviceInfoCore hardware & distro detection', () => {
  it('parses Apple Silicon product-name from ioreg and Intel hw.model identifiers', () => {
    expect(
      parseMacProductNameFromIoreg('  "product-name" = <"Mac Studio (M5 Ultra)">\n'),
    ).toBe('Mac Studio (M5 Ultra)');
    expect(formatMacModelIdentifier('MacBookPro18,1')).toBe('MacBook Pro');
    expect(formatMacModelIdentifier('MacBookAir10,1')).toBe('MacBook Air');
    expect(formatMacModelIdentifier('Macmini9,1')).toBe('Mac mini');
    expect(formatMacModelIdentifier('iMac21,1')).toBe('iMac');
    expect(formatMacModelIdentifier('MacPro7,1')).toBe('Mac Pro');
    expect(formatMacModelIdentifier('Mac17,15')).toBeNull();
    expect(
      parseMacModelNameFromProfiler('Hardware:\n      Model Name: Mac Studio\n      Model Identifier: Mac17,15\n'),
    ).toBe('Mac Studio');
    expect(
      parseMacModelNameFromProfiler('Hardware:\n      Model Name: Unknown\n      Model Identifier: Mac17,15\n'),
    ).toBeNull();
    expect(parseMacProductNameFromIoreg('  "product-name" = <"Unknown">\n')).toBeNull();
    expect(
      parseMacProductNameFromIoreg(
        '    | |   "product-name" = <"MacBook Pro (16-inch, Nov 2024)">\n',
      ),
    ).toBe('MacBook Pro (16-inch, Nov 2024)');
  });

  it('formats Windows hardware model and SMBIOS chassis types cleanly', () => {
    expect(
      formatWindowsModelLabel({
        manufacturer: 'LENOVO',
        model: 'ThinkPad X1 Carbon Gen 12',
        chassisTypes: [10],
      }),
    ).toBe('LENOVO ThinkPad X1 Carbon Gen 12');
    expect(
      formatWindowsModelLabel({
        manufacturer: 'ASUSTeK COMPUTER INC.',
        model: 'System Product Name',
        chassisTypes: [3],
      }),
    ).toBe('ASUSTeK COMPUTER · Desktop');
    expect(
      formatWindowsModelLabel({
        manufacturer: 'To be filled by O.E.M.',
        model: 'Default string',
        chassisTypes: [35],
      }),
    ).toBe('Windows Mini PC');
    expect(
      formatWindowsModelLabel({
        manufacturer: 'Microsoft Corporation',
        model: 'Surface Pro 9',
        chassisTypes: [30],
      }),
    ).toBe('Microsoft Surface Pro 9');
  });

  it('formats Linux specialty hardware, NAS, containers, WSL, cloud VMs, and distros', () => {
    expect(
      formatLinuxModelLabel({
        osRelease: 'ID=debian\nPRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n',
        deviceTreeModel: 'Raspberry Pi 5 Model B Rev 1.0\0',
      }),
    ).toBe('Raspberry Pi 5 Model B · Debian GNU/Linux 12');

    expect(
      formatLinuxModelLabel({
        osRelease: 'ID=steamos\nPRETTY_NAME="SteamOS"\n',
        sysVendor: 'Valve',
        productName: 'Galileo',
      }),
    ).toBe('Steam Deck · SteamOS');

    expect(
      formatLinuxModelLabel({
        osRelease: 'ID=ubuntu\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n',
        isContainer: true,
      }),
    ).toBe('Ubuntu 24.04.1 LTS · Docker');

    expect(
      formatLinuxModelLabel({
        osRelease: 'ID=ubuntu\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n',
        procVersion: 'Linux version 5.15.153.1-microsoft-standard-WSL2',
      }),
    ).toBe('Ubuntu 24.04.1 LTS · WSL');

    expect(
      formatLinuxModelLabel({
        osRelease: 'ID=ubuntu\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n',
        sysVendor: 'Tencent Cloud',
        productName: 'CVM',
      }),
    ).toBe('Ubuntu 24.04.1 LTS · Tencent Cloud');

    expect(
      formatLinuxModelLabel({
        isSynology: true,
      }),
    ).toBe('Synology NAS');
  });

  it('attaches explicit modelLabel to buildDeviceInfo', () => {
    const info = buildDeviceInfo('15.4', { modelLabel: 'Mac Studio (M5 Ultra)' });
    expect(info.osVersion).toBe('15.4');
    expect(info.modelLabel).toBe('Mac Studio (M5 Ultra)');
  });
});
