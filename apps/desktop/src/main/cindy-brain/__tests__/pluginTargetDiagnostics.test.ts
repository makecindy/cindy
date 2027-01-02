import { describe, expect, it, vi } from 'vitest';

const logs = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ trace() {}, debug() {}, info() {}, warn: logs.warn, error() {}, fatal() {} }),
}));

import { PluginTaskError } from '../../maker-ipc/pluginTaskError.js';
import { notePluginTargetFailure, pluginTargetErrorResponse, pluginTargetRequestStage } from '../pluginTargetDiagnostics.js';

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

  it('never hands a plugin the raw message of an error that is not a controlled plugin task error', () => {
    const path = '/Users/someone/Library/Application Support/Cindy/cindy.db';
    const leaked = Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: 'ROUTE_UNAVAILABLE' });
    expect(pluginTargetErrorResponse(leaked)).toEqual({ code: 'ROUTE_UNAVAILABLE', message: 'ROUTE_UNAVAILABLE', retryable: false });
    const unknownCode = Object.assign(new Error(`failed at ${path}`), { code: 'ENOENT' });
    expect(pluginTargetErrorResponse(unknownCode)).toEqual({ code: 'HOST_NOT_READY', message: 'HOST_NOT_READY', retryable: false });
    expect(JSON.stringify([pluginTargetErrorResponse(leaked), pluginTargetErrorResponse(unknownCode)])).not.toContain(path);
  });

  it('keeps the message of a controlled plugin task error and the retry hint of a busy task', () => {
    expect(pluginTargetErrorResponse(new PluginTaskError('ROUTE_UNAVAILABLE', '任务模型不可用，请重新选择')))
      .toEqual({ code: 'ROUTE_UNAVAILABLE', message: '任务模型不可用，请重新选择', retryable: false });
    expect(pluginTargetErrorResponse(new PluginTaskError('TASK_BUSY', '任务模型切换已被更新的选择覆盖，请重试')))
      .toEqual({ code: 'TASK_BUSY', message: '任务模型切换已被更新的选择覆盖，请重试', retryable: true });
    expect(pluginTargetErrorResponse(Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' })))
      .toEqual({ code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false });
  });
});
