import { beforeEach, describe, expect, it } from 'vitest';
import type { NewMakerDraft } from '@/state/newMakerDraft';
import {
  alternateDraftModelFor,
  applyAlternateDraftModel,
  attachAlternateDraftModelGroup,
  forgetRemoteAlternateDraftModel,
  setAlternateDraftModel,
  type AlternateDraftModel,
} from '../alternateDraftModel';
import { NEW_MAKER_DRAFT_KEY } from '../newMakerDraftKeys';

const remote: AlternateDraftModel = {
  ownerGeneration: 12, pageKey: 'draft-page', vendor: 'cc',
  prefs: { model: 'claude-opus-5-5', providerId: 'anthropic', effort: 'xhigh' },
  fast: false, favoriteUid: null, agentDevice: { deviceId: 'example-device', name: 'Example computer' },
};

describe('alternate draft selection lifetime', () => {
  beforeEach(() => {
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, null, true);
    forgetRemoteAlternateDraftModel(NEW_MAKER_DRAFT_KEY, true);
  });

  it('restores the selection for its owner and draft, and clears it on completion', () => {
    const alternate: AlternateDraftModel = {
      ownerGeneration: 12, pageKey: 'draft-page', vendor: 'pi', prefs: { model: 'auto', providerId: 'xd', effort: 'high' },
      fast: false, favoriteUid: null,
    };
    setAlternateDraftModel('draft-a', alternate, true);
    expect(alternateDraftModelFor('draft-a', 12, true)).toEqual(alternate);
    expect(alternateDraftModelFor('draft-b', 12, true)).toBeNull();
    expect(alternateDraftModelFor('draft-a', 13, true)).toBeNull();
    setAlternateDraftModel('draft-a', null, true);
    expect(alternateDraftModelFor('draft-a', 12, true)).toBeNull();
  });

  it('offers the last remote alternate to the next draft of the same owner until another model is chosen', () => {
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, remote, true);
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, null, true);
    expect(alternateDraftModelFor(NEW_MAKER_DRAFT_KEY, 12, true)).toEqual(remote);
    expect(alternateDraftModelFor(NEW_MAKER_DRAFT_KEY, 13, true)).toBeNull();
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, { ...remote, agentDevice: null, vendor: 'pi' }, true);
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, null, true);
    expect(alternateDraftModelFor(NEW_MAKER_DRAFT_KEY, 12, true)).toBeNull();
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, remote, true);
    forgetRemoteAlternateDraftModel(NEW_MAKER_DRAFT_KEY, true);
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, null, true);
    expect(alternateDraftModelFor(NEW_MAKER_DRAFT_KEY, 12, true)).toBeNull();
  });

  it.each([
    [NEW_MAKER_DRAFT_KEY, false],
    ['remote-create-draft-123', false],
    ['remote-create-draft-123', true],
  ])('isolates the local new-task selection from draft %s (local target: %s)', (otherKey, isLocalDraft) => {
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, remote, true);
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, null, true);

    expect(alternateDraftModelFor(otherKey, 12, isLocalDraft)).toBeNull();
    setAlternateDraftModel(otherKey, { ...remote, agentDevice: null }, isLocalDraft);
    forgetRemoteAlternateDraftModel(otherKey, isLocalDraft);
    setAlternateDraftModel(otherKey, null, isLocalDraft);
    expect(alternateDraftModelFor(NEW_MAKER_DRAFT_KEY, 12, true)).toEqual(remote);
  });

  it('masks saved plugin and model-group modes when applying a one-task alternate model', () => {
    const savedDraft = {
      vendor: 'cc',
      agentDeviceId: null,
      agentDeviceName: null,
      pluginModel: { pluginId: 'router', modelId: 'auto' },
      modelGroup: { type: 'route', id: 'group-1' },
      sourcePinned: false,
      pluginEngine: { providerId: 'acp:remote', deviceId: 'offline-mac', modelId: 'engine-model' },
      lastByVendor: {
        cc: { model: 'claude-sonnet', effort: 'high', permissionMode: 'default', planMode: false, providerId: 'anthropic' },
        codex: { model: 'gpt-5', effort: 'medium', permissionMode: 'default', planMode: false, providerId: 'openai' },
        pi: { model: 'auto', effort: 'medium', permissionMode: 'default', planMode: false, providerId: 'xd' },
        orca: { model: 'auto', effort: 'medium', permissionMode: 'default', planMode: false, providerId: null },
      },
    } as unknown as NewMakerDraft;
    const alternate: AlternateDraftModel = {
      ownerGeneration: 12,
      pageKey: 'draft-page',
      vendor: 'cc',
      prefs: { model: 'claude-opus', providerId: 'anthropic', effort: 'xhigh' },
      fast: false,
      favoriteUid: null,
      agentDevice: { deviceId: 'agent-computer', name: 'Agent Computer' },
    };

    expect(applyAlternateDraftModel(savedDraft, null)).toBe(savedDraft);

    const effective = applyAlternateDraftModel(savedDraft, alternate);
    expect(effective.vendor).toBe('cc');
    expect(effective.agentDeviceId).toBe('agent-computer');
    expect(effective.agentDeviceName).toBe('Agent Computer');
    expect(effective.lastByVendor.cc).toMatchObject({
      model: 'claude-opus',
      providerId: 'anthropic',
      effort: 'xhigh',
      permissionMode: 'default',
    });
    expect(effective.pluginEngine).toBeNull();
    expect(effective.pluginModel).toBeNull();
    expect(effective.modelGroup).toBeNull();
    expect(effective.sourcePinned).toBe(true);
    expect(savedDraft.sourcePinned).toBe(false);
    expect(savedDraft.pluginEngine).toEqual({ providerId: 'acp:remote', deviceId: 'offline-mac', modelId: 'engine-model' });
  });

  it('preserves an explicitly attached merged source route on a temporary alternate draft model', () => {
    const savedDraft = {
      vendor: 'cc',
      agentDeviceId: null,
      agentDeviceName: null,
      pluginModel: null,
      modelGroup: null,
      sourcePinned: true,
      pluginEngine: null,
      lastByVendor: {
        cc: { model: 'claude-sonnet', effort: 'high', permissionMode: 'default', planMode: false, providerId: 'anthropic' },
        codex: { model: 'gpt-5', effort: 'medium', permissionMode: 'default', planMode: false, providerId: 'openai' },
        pi: { model: 'auto', effort: 'medium', permissionMode: 'default', planMode: false, providerId: 'xd' },
        orca: { model: 'auto', effort: 'medium', permissionMode: 'default', planMode: false, providerId: null },
      },
    } as unknown as NewMakerDraft;
    const alternate: AlternateDraftModel = {
      ownerGeneration: 12,
      pageKey: 'draft-page',
      vendor: 'cc',
      prefs: { model: 'claude-opus', providerId: 'anthropic', effort: 'xhigh' },
      fast: false,
      favoriteUid: null,
    };
    const mergedRoute = { type: 'route' as const, id: 'src:opus' };

    expect(attachAlternateDraftModelGroup(NEW_MAKER_DRAFT_KEY, 12, mergedRoute, true)).toBeNull();
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, alternate, true);
    expect(attachAlternateDraftModelGroup(NEW_MAKER_DRAFT_KEY, 99, mergedRoute, true)).toBeNull();

    const attached = attachAlternateDraftModelGroup(NEW_MAKER_DRAFT_KEY, 12, mergedRoute, true);
    expect(attached?.modelGroup).toEqual(mergedRoute);
    const effective = applyAlternateDraftModel(savedDraft, attached);
    expect(effective.modelGroup).toEqual(mergedRoute);
    expect(effective.sourcePinned).toBe(false);
    expect(savedDraft.modelGroup).toBeNull();
    expect(savedDraft.sourcePinned).toBe(true);
  });
});
