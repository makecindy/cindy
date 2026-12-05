/**
 * Unit: when a route pick in a task does not take, the toast names the real cause — why each
 * source in the route was skipped, or why the request was refused — instead of always saying
 * the route has no usable source (#15910).
 */
import { describe, expect, it } from 'vitest';
import { createIpcError } from '../../../../shared/ipc-errors';
import type { ModelGroupResolveResult, ModelGroupTraceEntry } from '../../../../shared/modelGroups';
import { modelGroupSwitchFailedText, modelGroupSwitchUnavailableText } from '../modelGroupSwitchFailure';

const t = (key: string, values?: Record<string, unknown>) => (values ? `${key}${JSON.stringify(values)}` : key);
const locationName = (agentDeviceId: string) => `Device(${agentDeviceId})`;
const entry = (overrides: Partial<ModelGroupTraceEntry>): ModelGroupTraceEntry => ({
  agentKind: 'cc', providerId: 'anthropic', model: 'opus', modelName: 'Opus', sourceName: 'Anthropic',
  state: 'skipped', why: 'limited', quota: null, ...overrides,
});

describe('modelGroupSwitchUnavailableText', () => {
  it('lists why each skipped source could not be used', () => {
    const result: ModelGroupResolveResult = {
      outcome: 'unavailable', groupName: 'Expert', trace: [
        entry({}),
        entry({ modelName: 'GPT', sourceName: 'OpenAI', agentDeviceId: 'studio', why: 'unavailable' }),
        entry({ modelName: 'Kept', state: 'standby', why: 'standby' }),
      ],
    };
    const text = modelGroupSwitchUnavailableText(result, 'Fallback', t, 'en', locationName);
    expect(text.startsWith('modelGroups.picker.switchUnavailableWhy')).toBe(true);
    const { name, reasons } = JSON.parse(text.slice('modelGroups.picker.switchUnavailableWhy'.length)) as { name: string; reasons: string };
    expect(name).toBe('Expert');
    const parts = reasons.split('modelGroups.why.separator');
    expect(parts).toHaveLength(2);
    expect(parts[0]).toContain('Opus · Anthropic');
    expect(parts[0]).toContain('modelGroups.why.limited');
    expect(parts[1]).toContain('Device(studio)');
    expect(parts[1]).toContain('modelGroups.why.unavailable');
    expect(reasons).not.toContain('Kept');
  });

  it('falls back to the route name alone when nothing says why', () => {
    expect(modelGroupSwitchUnavailableText({ outcome: 'unavailable', groupName: '', trace: [] }, 'Fallback', t, 'en', locationName))
      .toBe('modelGroups.picker.switchUnavailable{"name":"Fallback"}');
    expect(modelGroupSwitchUnavailableText(null, 'Fallback', t, 'en', locationName))
      .toBe('modelGroups.picker.switchUnavailable{"name":"Fallback"}');
  });
});

describe('modelGroupSwitchFailedText', () => {
  const reasonOf = (text: string) => (JSON.parse(text.slice('modelGroups.picker.switchFailedWhy'.length)) as { reason: string }).reason;

  it('says the task is gone only when staging finds no task', () => {
    const missing = createIpcError('NOT_FOUND', 'Task not found');
    expect(reasonOf(modelGroupSwitchFailedText(missing, 'Expert', t, 'stage'))).toBe('modelGroups.picker.taskGone');
    expect(reasonOf(modelGroupSwitchFailedText(missing, 'Expert', t, 'resolve'))).toBe('ipcError.NOT_FOUND');
    const olderPeer = new Error("[NOT_FOUND] no local IPC handler for channel 'model-groups:bind-session'");
    expect(reasonOf(modelGroupSwitchFailedText(olderPeer, 'Expert', t, 'stage'))).toBe('ipcError.NOT_FOUND');
  });

  it('keeps the refusal code instead of calling it an unavailable route', () => {
    const stale = createIpcError('HARNESS_SWITCH_NOT_READY', 'Model selection changed');
    expect(modelGroupSwitchFailedText(stale, 'Expert', t, 'stage'))
      .toBe('modelGroups.picker.switchFailedWhy{"name":"Expert","reason":"ipcError.HARNESS_SWITCH_NOT_READY"}');
    expect(reasonOf(modelGroupSwitchFailedText(new Error('socket closed'), 'Expert', t, 'resolve'))).toBe('ipcError.INTERNAL');
  });
});
