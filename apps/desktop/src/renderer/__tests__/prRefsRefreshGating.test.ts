import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  isRemoteDeviceMarkedDisconnected,
  remoteProjectsStore,
} from '@/features/device-link/remoteProjectsStore';

const read = (...seg: string[]) => readFileSync(resolve(__dirname, '..', ...seg), 'utf8');

const prRefsSource = read('contexts', 'PrRefsContext.tsx');

describe('PR 状态刷新的省流门控', () => {
  it('周期刷新在失焦/隐藏时跳过,聚焦监听保留(回前台即补)', () => {
    expect(prRefsSource).toMatch(
      /const refreshAll = \(periodic = false\) => \{\s*\n(?:\s*\/\/[^\n]*\n)*\s*if \(typeof document !== 'undefined' && \(document\.hidden \|\| !document\.hasFocus\(\)\)\) return;/,
    );
    expect(prRefsSource).toContain("window.addEventListener('focus', onFocus)");
  });

  it('远程引用与状态查询都先看设备断线标记', () => {
    expect(prRefsSource).toContain('if (isRemoteDeviceMarkedDisconnected(deviceId)) return;');
    expect(prRefsSource).toContain(
      'if (deviceId && isRemoteDeviceMarkedDisconnected(deviceId)) return;',
    );
    expect(prRefsSource).toContain('store.applyStatuses(sessionId, results, resultReadSeqs)');
  });

  it('断线判定只认明确的 disconnected 标记(fail-open)', () => {
    const deviceId = 'pr-gating-test-device';
    try {
      expect(isRemoteDeviceMarkedDisconnected(deviceId)).toBe(false);
      remoteProjectsStore.setDeviceSessions(deviceId, 'Test Device', []);
      expect(isRemoteDeviceMarkedDisconnected(deviceId)).toBe(false);
      remoteProjectsStore.markDeviceDisconnected(deviceId);
      expect(isRemoteDeviceMarkedDisconnected(deviceId)).toBe(true);
      remoteProjectsStore.setDeviceSessions(deviceId, 'Test Device', []);
      expect(isRemoteDeviceMarkedDisconnected(deviceId)).toBe(false);
    } finally {
      remoteProjectsStore.removeDevice(deviceId);
    }
  });
});
