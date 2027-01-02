import { describe, expect, it, vi } from 'vitest';

import { PluginTaskError } from '../pluginTaskError.js';
import { PLUGIN_TASK_ROUTE_FALLBACK_MESSAGE, pluginTaskRouteFailure } from '../pluginTaskRouteFailure.js';
import { SessionEffortUnsupportedError, SessionModelUnavailableError } from '../sessionExecutionSelection.js';

const LOCAL_PATH = '/Users/someone/Library/Application Support/Cindy/cindy.db';

describe('pluginTaskRouteFailure', () => {
  it.each([
    ['database error', new Error(`SQLITE_CANTOPEN: unable to open database file ${LOCAL_PATH}`)],
    ['file error', Object.assign(new Error(`ENOENT: no such file or directory, open '${LOCAL_PATH}'`), { code: 'ENOENT' })],
    ['non-error throw', `failed at ${LOCAL_PATH}`],
  ])('hands the plugin only the fixed message for an unexpected %s and keeps the original for the local log', (_name, error) => {
    const recordFailure = vi.fn();
    const failure = pluginTaskRouteFailure(error, recordFailure);
    expect(failure).toBeInstanceOf(PluginTaskError);
    expect(failure.code).toBe('ROUTE_UNAVAILABLE');
    expect(failure.message).toBe(PLUGIN_TASK_ROUTE_FALLBACK_MESSAGE);
    expect(failure.message).not.toContain(LOCAL_PATH);
    expect(recordFailure).toHaveBeenCalledExactlyOnceWith(error);
  });

  it.each([
    ['model unavailable', new SessionModelUnavailableError('所选模型当前不可用。请重新选择模型。')],
    ['effort unsupported', new SessionEffortUnsupportedError('所选模型不支持这个思考强度。')],
    ['plugin task error', new PluginTaskError('PERMISSION_DENIED', 'Account changed')],
  ])('keeps the controlled, user-readable message of a %s', (_name, error) => {
    const recordFailure = vi.fn();
    const failure = pluginTaskRouteFailure(error, recordFailure);
    expect(failure.code).toBe('ROUTE_UNAVAILABLE');
    expect(failure.message).toBe(error.message);
    expect(recordFailure).not.toHaveBeenCalled();
  });
});
