import { describe, expect, it, vi } from 'vitest';

const logs = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ trace() {}, debug() {}, info() {}, warn: logs.warn, error() {}, fatal() {} }),
}));

import { notePluginTargetFailure, pluginTargetRequestStage } from '../pluginTargetDiagnostics.js';

describe('plugin target diagnostics', () => {
  it('records only fixed stages and mapped reason codes', () => {
    logs.warn.mockReset();
    notePluginTargetFailure('resolve', 'TARGET_UNAVAILABLE');
    notePluginTargetFailure('resolve', 'private /Users/example/session-secret');
    notePluginTargetFailure('unknown-stage' as never, 'PERMISSION_DENIED');
    notePluginTargetFailure('send', { raw: 'sensitive message' });
    expect(logs.warn.mock.calls).toEqual([
      ['plugin target request failed', { stage: 'resolve', code: 'TARGET_UNAVAILABLE' }],
      ['plugin target request failed', { stage: 'resolve', code: 'HOST_NOT_READY' }],
      ['plugin target request failed', { stage: 'send', code: 'HOST_NOT_READY' }],
    ]);
    const logged = JSON.stringify(logs.warn.mock.calls);
    expect(logged).not.toContain('private');
    expect(logged).not.toContain('sensitive');
    expect(logged).not.toContain('unknown-stage');
  });

  it('maps request kinds to fixed stages', () => {
    expect(pluginTargetRequestStage('capabilities')).toBe('capabilities');
    expect(pluginTargetRequestStage('list')).toBe('list');
    expect(pluginTargetRequestStage('resolve')).toBe('resolve');
    expect(pluginTargetRequestStage('send')).toBe('send');
    expect(pluginTargetRequestStage('get')).toBe('get');
    expect(pluginTargetRequestStage('cancel')).toBe('operation');
    expect(pluginTargetRequestStage('private /Users/example')).toBe('request');
    expect(pluginTargetRequestStage(undefined)).toBe('request');
  });
});
