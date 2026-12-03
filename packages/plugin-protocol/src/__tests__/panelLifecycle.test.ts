/**
 * 测试价值
 * - 生产入口与可观察结果：@cindy/plugin-protocol 的 panel-lifecycle / detach-ready 协议解析器与
 *   validateGhostManifest 的 panel/mainView/taskView.detachHandshake 可选声明校验。
 * - Bug / 规则依据：makecindy/cindy#14945（插件面板卸载前存盘握手协议与存量插件向后兼容）。
 * - 现有覆盖缺口：新增协议消息类型、校验函数与 manifest 可选字段。
 * - 最小失败输入：非法 reason、超限 deadlineMs (>1500)、空 requestId、非 true 的 detachHandshake。
 * - tier：unit（纯 node）。
 */

import { describe, expect, it } from 'vitest';

import {
  GHOST_PANEL_DETACH_DEADLINE_MS,
  GHOST_PANEL_DETACH_READY_CHANNEL,
  GHOST_PANEL_DETACH_REASONS,
  GHOST_PANEL_LIFECYCLE_CHANNEL,
  ghostViewSupportsDetachHandshake,
  isGhostPanelDetachReadyMessage,
  isGhostPanelDetachReason,
  isGhostPanelLifecycleMessage,
  parseGhostPanelDetachReadyMessage,
  parseGhostPanelLifecycleMessage,
  validateGhostManifest,
} from '../index.js';

const baseManifest = {
  schemaVersion: 3,
  minCindyVersion: '0.1.0',
  id: 'canvas-demo',
  name: 'Canvas Demo',
  version: '1.0.0',
  entry: 'main.js',
};

describe('panel-lifecycle / detach-ready protocol parsers', () => {
  it.each(GHOST_PANEL_DETACH_REASONS)(
    'parses valid will-detach lifecycle message for reason=%s',
    (reason) => {
      const raw = {
        type: GHOST_PANEL_LIFECYCLE_CHANNEL,
        phase: 'will-detach',
        reason,
        deadlineMs: GHOST_PANEL_DETACH_DEADLINE_MS,
        requestId: 'panel-detach-1',
      };
      expect(isGhostPanelDetachReason(reason)).toBe(true);
      expect(isGhostPanelLifecycleMessage(raw)).toBe(true);
      expect(parseGhostPanelLifecycleMessage(raw)).toEqual(raw);
    },
  );

  it.each([
    null,
    'will-detach',
    {},
    { type: 'other', phase: 'will-detach', reason: 'move', deadlineMs: 1500, requestId: 'r1' },
    { type: 'panel-lifecycle', phase: 'did-detach', reason: 'move', deadlineMs: 1500, requestId: 'r1' },
    { type: 'panel-lifecycle', phase: 'will-detach', reason: 'unknown', deadlineMs: 1500, requestId: 'r1' },
    { type: 'panel-lifecycle', phase: 'will-detach', reason: 'move', deadlineMs: 0, requestId: 'r1' },
    { type: 'panel-lifecycle', phase: 'will-detach', reason: 'move', deadlineMs: 1501, requestId: 'r1' },
    { type: 'panel-lifecycle', phase: 'will-detach', reason: 'move', deadlineMs: Number.NaN, requestId: 'r1' },
    { type: 'panel-lifecycle', phase: 'will-detach', reason: 'move', deadlineMs: 1500, requestId: '' },
    { type: 'panel-lifecycle', phase: 'will-detach', reason: 'move', deadlineMs: 1500, requestId: '   ' },
    { type: 'panel-lifecycle', phase: 'will-detach', reason: 'move', deadlineMs: 1500, requestId: 'x'.repeat(129) },
  ])('rejects malformed panel-lifecycle message: %j', (raw) => {
    expect(isGhostPanelLifecycleMessage(raw)).toBe(false);
    expect(parseGhostPanelLifecycleMessage(raw)).toBeNull();
  });

  it('parses valid detach-ready ack and rejects malformed payloads', () => {
    const valid = { type: GHOST_PANEL_DETACH_READY_CHANNEL, requestId: 'panel-detach-9' };
    expect(isGhostPanelDetachReadyMessage(valid)).toBe(true);
    expect(parseGhostPanelDetachReadyMessage(valid)).toEqual(valid);

    for (const invalid of [
      null,
      {},
      { type: 'panel-lifecycle', requestId: 'panel-detach-9' },
      { type: 'detach-ready', requestId: '' },
      { type: 'detach-ready', requestId: '   ' },
      { type: 'detach-ready', requestId: 42 },
      { type: 'detach-ready', requestId: 'x'.repeat(129) },
    ]) {
      expect(isGhostPanelDetachReadyMessage(invalid)).toBe(false);
      expect(parseGhostPanelDetachReadyMessage(invalid)).toBeNull();
    }
  });
});

describe('manifest detachHandshake declaration', () => {
  it.each([
    ['panel', { html: 'panel.html' }],
    ['mainView', { html: 'main.html' }],
    ['taskView', { html: 'task.html' }],
  ] as const)(
    'accepts optional %s.detachHandshake=true, preserves sibling unknown fields, and keeps legacy manifests opted out',
    (view, decl) => {
      const legacy = validateGhostManifest({ ...baseManifest, [view]: decl });
      expect(legacy.ok).toBe(true);
      if (!legacy.ok) return;
      expect(ghostViewSupportsDetachHandshake(legacy.manifest, view)).toBe(false);

      const optedIn = validateGhostManifest({
        ...baseManifest,
        [view]: { ...decl, detachHandshake: true, futureHint: 'kept' },
      });
      expect(optedIn.ok).toBe(true);
      if (!optedIn.ok) return;
      expect(ghostViewSupportsDetachHandshake(optedIn.manifest, view)).toBe(true);
      expect((optedIn.manifest[view] as unknown as Record<string, unknown>).futureHint).toBe('kept');

      for (const bad of [false, 'true', 1, null, {}]) {
        expect(
          validateGhostManifest({
            ...baseManifest,
            [view]: { ...decl, detachHandshake: bad },
          }).ok,
        ).toBe(false);
      }
    },
  );
});
