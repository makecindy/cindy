import { describe, expect, it, vi } from 'vitest';
import { resolveDraftModelGroup } from '../draftModelGroupRouting';
import { resolveModelGroup } from '../modelGroupsClient';
import { resolveDeviceModelGroup } from '../remoteModelGroups';

vi.mock('../modelGroupsClient', () => ({ resolveModelGroup: vi.fn(async () => null) }));
vi.mock('../remoteModelGroups', () => ({ resolveDeviceModelGroup: vi.fn(async () => null) }));

describe('draft speed and explicit route speed', () => {
  it.each(['custom', 'src:provider'])('only inherits the underlying model speed on a source route (%s)', async id => {
    const selection = { type: 'route', id } as const;
    const options = { draftFastMode: 'ultrafast', context: { taskEffort: true, effort: 'high' } } as const;
    const expected = id === 'custom' ? options.context : { ...options.context, fastMode: 'ultrafast' };
    await resolveDraftModelGroup(selection, options);
    expect(vi.mocked(resolveModelGroup).mock.lastCall?.[1]).toEqual(expected);
    await resolveDraftModelGroup(selection, { ...options, draftDeviceId: 'other' });
    expect(vi.mocked(resolveDeviceModelGroup).mock.lastCall?.[2]).toEqual(expected);
    await resolveDraftModelGroup({ ...selection, deviceId: 'owner' }, {
      ...options, context: { ...options.context, fastMode: true },
    });
    expect(vi.mocked(resolveDeviceModelGroup).mock.lastCall?.[2]).toEqual({ ...options.context, fastMode: true });
  });
});
