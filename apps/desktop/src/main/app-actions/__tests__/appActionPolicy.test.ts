import { describe, expect, it } from 'vitest';
import { appActionPolicy } from '../../../shared/appActions';

describe('deciding whether a task call needs the general approval first', () => {
  it('keeps the general approval for anything it cannot recognise as a valid action', () => {
    for (const request of [
      { action: 'no.such.action', args: {} },
      { action: 'account.sign-out', args: { unexpected: true } },
      { action: 'device.delete', args: { deviceId: 42 } },
      { action: 'device.delete', args: { deviceId: 'dev-1', extra: 'x' } },
      { action: 7 },
      { action: 'device.delete', args: [] },
    ]) expect(appActionPolicy(request), JSON.stringify(request)).toBe('change');
  });

  it('leaves a valid action to its own confirmation', () => {
    expect(appActionPolicy({ action: 'device.delete', args: { deviceId: 'dev-1' } })).toBe('confirm');
    expect(appActionPolicy({ action: 'window.update', args: { openAtLogin: true } })).toBe('change');
    expect(appActionPolicy({ action: 'storage.read', args: {} })).toBe('read');
  });
});
