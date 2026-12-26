import { describe, expect, it } from 'vitest';
import { hardwareLabel, memoryLabel, systemLabel } from '../deviceLabels';

describe('names of a device’s system and hardware', () => {
  it.each([
    ['darwin', '27.2.0', 'macOS 27.2.0'],
    ['darwin', 'Version 27.2 (Build 26C1)', 'macOS'],
    ['darwin', null, 'macOS'],
    ['win32', '10.0.26200', 'Windows 11'],
    ['win32', '10.0.19045', 'Windows 10'],
    ['win32', 'unknown', 'Windows'],
    ['linux', '6.8.0-45-generic', 'Linux'],
    ['ios', '27.1', 'iOS 27.1'],
  ])('%s %s', (platform, version, label) => {
    expect(systemLabel(platform, version)).toBe(label);
  });

  it('prefers the model over the processor and skips empty values', () => {
    expect(hardwareLabel({ modelLabel: ' Mac Studio ', cpuLabel: 'Apple M3' } as DeviceLinkDeviceInfo)).toBe('Mac Studio');
    expect(hardwareLabel({ modelLabel: ' ', cpuLabel: 'Ryzen 9' } as DeviceLinkDeviceInfo)).toBe('Ryzen 9');
    expect(hardwareLabel(null)).toBeNull();
    expect(memoryLabel(Number.NaN)).toBeNull();
    expect(memoryLabel(0)).toBeNull();
    expect(memoryLabel(64)).toBe('64 GB');
  });
});
