// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceShareHostPeer } from '@cindy/device-link';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  NEW_MAKER_DRAFT_KEY,
  newMakerDraftKeyForDevice,
  remoteNewMakerDraftKey,
} from '@/features/cc-agent/newMakerDraftKeys';
import {
  consumeNewMakerWorkspaceTargetRequest,
  makeExplicitDialogueWorkspaceRouteState,
  makeProjectNewMakerRouteState,
  readNewMakerWorkspaceTargetRequest,
  shouldPrefillDefaultNewTaskWorkingDir,
} from '@/features/cc-agent/lib/newMakerRouteState';
import {
  NEW_TASK_ROUTE,
  openNewTaskEntry,
  openNewTaskInProject,
  openNewTaskLocalDialogue,
  resolveContextualDialogueTarget,
  resolveGenericNewTaskNavigation,
} from '@/features/cc-agent/lib/newTaskEntry';
import { resolveDirectLocalSessionDefaults } from '@/features/cc-agent/lib/directLocalSessionDefaults';
import {
  clearDraft,
  getDraft as getComposerDraft,
  plainTextToTiptapDoc,
  saveDraft,
} from '@/lib/composerDraftStore';
import { prefillErrorDiagnosisDraft } from '@/lib/errorDiagnosisPrompt';
import {
  rememberCreatedTaskWorkspace,
  resetPendingCreatedTaskWorkspacesForTests,
} from '@/state/lastCreatedTaskWorkspace';
import {
  __resetForTest as resetNewMakerDraft,
  getDraft,
  patchDraft,
  rebaseDraftFromStorage,
  setNewMakerDraftOwner,
} from '@/state/newMakerDraft';

const OWNER_ID = 'new-task-entry-test-owner';

function catalogModel(id: string, over: Partial<CatalogModel> = {}): CatalogModel {
  return {
    id,
    name: id,
    group: 'test',
    sortOrder: 0,
    contextWindow: 200_000,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    supportsFastMode: false,
    status: 'active',
    ...over,
  } as CatalogModel;
}

function makeProvider(
  id: string,
  models: Record<string, CatalogModel[]>,
  access: 'subscription' | 'managed' | 'api' = 'managed',
  authNative?: 'claude' | 'codex' | 'xai',
): ProviderView {
  const agents = Object.keys(models);
  return {
    id,
    name: id,
    source: 'builtin',
    agents,
    models,
    routing: Object.fromEntries(
      agents.map((agent) => [
        agent,
        { upstream: 'https://provider.test', authStrategy: 'none' },
      ]),
    ),
    auth: { method: access === 'subscription' ? 'oauth' : 'api-key', ...(authNative ? { native: authNative } : {}) },
    access: access === 'subscription' ? { kind: 'subscription', product: id } : { kind: access },
    connected: true,
  } as unknown as ProviderView;
}

describe('unified new-task route state and entry helpers', () => {
  beforeEach(() => {
    localStorage.clear();
    setDataOwnerGeneration(OWNER_ID);
    setNewMakerDraftOwner(OWNER_ID);
    rebaseDraftFromStorage();
    resetPendingCreatedTaskWorkspacesForTests();
    vi.spyOn(remoteProjectsStore, 'getDeviceList').mockReturnValue([]);
    clearDraft(NEW_MAKER_DRAFT_KEY);
    clearDraft(remoteNewMakerDraftKey('remote-1'));
    clearDraft(remoteNewMakerDraftKey('remote-2'));
  });

  afterEach(() => {
    clearDraft(NEW_MAKER_DRAFT_KEY);
    clearDraft(remoteNewMakerDraftKey('remote-1'));
    clearDraft(remoteNewMakerDraftKey('remote-2'));
    resetPendingCreatedTaskWorkspacesForTests();
    vi.restoreAllMocks();
    setDataOwnerGeneration(null);
  });

  it.each([deviceShareHostPeer('share', 'pc'), ' pc ', 'bad id'])('does not restore or retarget an invalid task computer %s', deviceId => {
    const target = { deviceId, deviceName: 'Studio', workingDir: '/srv/repo', remoteHostId: null };
    localStorage.setItem('cindy:lastCreatedTaskWorkspace:v1:' + encodeURIComponent(OWNER_ID), JSON.stringify(target));
    expect(resolveGenericNewTaskNavigation('/settings', OWNER_ID).deviceId).toBeNull();
    expect(readNewMakerWorkspaceTargetRequest(makeProjectNewMakerRouteState(target))).toBeNull();
    expect(readNewMakerWorkspaceTargetRequest(makeExplicitDialogueWorkspaceRouteState(target))).toBeNull();
    const navigate = vi.fn();
    openNewTaskInProject(navigate, target);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('round-trips project and dialogue workspaceTargetRequest states and rejects malformed inputs', () => {
    const projectState = makeProjectNewMakerRouteState({
      deviceId: 'remote-1',
      deviceName: 'Studio',
      workingDir: '/srv/repo',
    });
    expect(projectState.workspacePrompt).toBe('project');
    expect(readNewMakerWorkspaceTargetRequest(projectState)).toEqual({
      requestId: projectState.workspaceTargetRequest.requestId,
      deviceId: 'remote-1',
      deviceName: 'Studio',
      workingDir: '/srv/repo',
      explicitNoProject: false,
      rememberDeviceWorkspace: true,
    });
    expect(
      shouldPrefillDefaultNewTaskWorkingDir(
        { ...projectState, workspacePrompt: 'generic' },
        { workingDir: null },
      ),
    ).toBe(false);
    expect(consumeNewMakerWorkspaceTargetRequest(projectState)).toEqual({
      workspacePrompt: 'project',
    });

    const sshState = makeProjectNewMakerRouteState({
      deviceId: null,
      remoteHostId: 'ssh-prod',
      workingDir: '/home/dev/app',
    });
    expect(readNewMakerWorkspaceTargetRequest(sshState)).toMatchObject({
      deviceId: null,
      deviceName: null,
      remoteHostId: 'ssh-prod',
      workingDir: '/home/dev/app',
      explicitNoProject: false,
      rememberDeviceWorkspace: true,
    });

    const dialogueState = makeExplicitDialogueWorkspaceRouteState({
      deviceId: 'remote-1',
      deviceName: 'Studio',
      preserveWorkspaceIfSameDevice: true,
    });
    expect(readNewMakerWorkspaceTargetRequest(dialogueState)).toEqual({
      requestId: dialogueState.workspaceTargetRequest.requestId,
      deviceId: 'remote-1',
      deviceName: 'Studio',
      workingDir: null,
      explicitNoProject: true,
      preserveWorkspaceIfSameDevice: true,
    });

    expect(
      readNewMakerWorkspaceTargetRequest({
        workspaceTargetRequest: {
          requestId: 'bad-1',
          deviceId: null,
          deviceName: 'Unexpected',
          workingDir: null,
          explicitNoProject: true,
        },
      }),
    ).toBeNull();
    expect(
      readNewMakerWorkspaceTargetRequest({
        workspaceTargetRequest: {
          requestId: 'bad-2',
          deviceId: null,
          deviceName: null,
          workingDir: '/tmp/a',
          explicitNoProject: true,
        },
      }),
    ).toBeNull();
    expect(
      readNewMakerWorkspaceTargetRequest({
        workspaceTargetRequest: {
          requestId: 'bad-3',
          deviceId: 'remote-1',
          deviceName: 'Studio',
          remoteHostId: 'ssh-prod',
          workingDir: '/tmp/a',
          explicitNoProject: false,
        },
      }),
    ).toBeNull();
  });

  it('resolves contextual dialogue target from explicit source device, explicit local, or last created remote workspace', () => {
    vi.spyOn(remoteProjectsStore, 'getDeviceList').mockReturnValue([
      { deviceId: 'remote-1', deviceName: 'Build Server', online: true } as never,
    ]);
    rememberCreatedTaskWorkspace(OWNER_ID, {
      deviceId: 'remote-2',
      deviceName: 'Last Created Host',
      remoteHostId: null,
      workingDir: '/srv/last',
    });

    const fromSource = resolveContextualDialogueTarget({ deviceId: 'remote-1' });
    expect(fromSource.deviceId).toBe('remote-1');
    expect(fromSource.deviceName).toBe('Build Server');
    expect(fromSource.draftKey).toBe(remoteNewMakerDraftKey('remote-1'));
    expect(fromSource.routeState).toMatchObject({
      workspacePrompt: 'dialogue',
      workspaceTargetRequest: {
        deviceId: 'remote-1',
        deviceName: 'Build Server',
        workingDir: null,
        explicitNoProject: true,
      },
    });
    expect(fromSource.routeState.workspaceTargetRequest?.rememberDeviceWorkspace).toBeUndefined();

    const explicitLocal = resolveContextualDialogueTarget({ deviceId: null });
    expect(explicitLocal.deviceId).toBeNull();
    expect(explicitLocal.deviceName).toBeNull();
    expect(explicitLocal.draftKey).toBe(NEW_MAKER_DRAFT_KEY);

    const fromLastCreated = resolveContextualDialogueTarget();
    expect(fromLastCreated.deviceId).toBe('remote-2');
    expect(fromLastCreated.deviceName).toBe('Last Created Host');
    expect(fromLastCreated.draftKey).toBe(remoteNewMakerDraftKey('remote-2'));
    expect(fromLastCreated.routeState.workspaceTargetRequest).toMatchObject({
      deviceId: 'remote-2',
      workingDir: null,
      explicitNoProject: true,
    });
  });

  it('derives the remote draft key for generic new-task navigation when last created workspace is remote', () => {
    rememberCreatedTaskWorkspace(OWNER_ID, {
      deviceId: 'remote-1',
      deviceName: 'Remote Studio',
      remoteHostId: null,
      workingDir: '/srv/proj',
    });

    const resolved = resolveGenericNewTaskNavigation('/cc-agent/sess-1', OWNER_ID);
    expect(resolved.deviceId).toBe('remote-1');
    expect(resolved.draftKey).toBe(newMakerDraftKeyForDevice('remote-1'));
    expect(resolved.routeState).toEqual({
      workspacePrompt: 'generic',
      restoreLastCreatedWorkspace: true,
    });

    localStorage.clear();
    patchDraft({ deviceLinkDeviceId: 'remote-2', deviceLinkDeviceName: 'Other' });
    const onNewRoute = resolveGenericNewTaskNavigation('/cc-agent/new', OWNER_ID);
    expect(onNewRoute.deviceId).toBe('remote-2');
    expect(onNewRoute.draftKey).toBe(remoteNewMakerDraftKey('remote-2'));
  });

  it('isolates remote error-diagnosis drafts per device and preserves same-device workspace when appending', () => {
    const remoteKey = remoteNewMakerDraftKey('remote-1');
    const firstState = prefillErrorDiagnosisDraft('Diagnose remote failure', {
      deviceId: 'remote-1',
      deviceName: 'Studio',
    });
    expect(JSON.stringify(getComposerDraft(remoteKey)?.text)).toContain('Diagnose remote failure');
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
    expect(firstState.workspaceTargetRequest).toMatchObject({
      deviceId: 'remote-1',
      deviceName: 'Studio',
      workingDir: null,
      explicitNoProject: true,
    });
    expect(firstState.workspaceTargetRequest?.preserveWorkspaceIfSameDevice).toBeUndefined();

    saveDraft(remoteKey, {
      text: plainTextToTiptapDoc('Existing remote notes'),
      attachments: [],
    });
    const appendState = prefillErrorDiagnosisDraft('Second failure detail', {
      deviceId: 'remote-1',
      deviceName: 'Studio',
    });
    const combined = JSON.stringify(getComposerDraft(remoteKey)?.text);
    expect(combined).toContain('Existing remote notes');
    expect(combined).toContain('Second failure detail');
    expect(appendState.workspaceTargetRequest?.preserveWorkspaceIfSameDevice).toBe(true);
  });

  it('dispatches unified route states from openNewTask helpers', () => {
    const navigate = vi.fn();
    openNewTaskInProject(navigate, { deviceId: 'remote-1', deviceName: 'Studio', workingDir: '/srv/app' });
    expect(navigate).toHaveBeenLastCalledWith(NEW_TASK_ROUTE, {
      state: expect.objectContaining({
        workspacePrompt: 'project',
        workspaceTargetRequest: expect.objectContaining({
          deviceId: 'remote-1',
          deviceName: 'Studio',
          workingDir: '/srv/app',
          explicitNoProject: false,
          rememberDeviceWorkspace: true,
        }),
      }),
    });

    openNewTaskLocalDialogue(navigate);
    expect(navigate).toHaveBeenLastCalledWith(NEW_TASK_ROUTE, {
      state: expect.objectContaining({
        workspacePrompt: 'dialogue',
        workspaceTargetRequest: expect.objectContaining({
          deviceId: null,
          deviceName: null,
          workingDir: null,
          explicitNoProject: true,
        }),
      }),
    });

    rememberCreatedTaskWorkspace(OWNER_ID, {
      deviceId: 'remote-1',
      deviceName: 'Studio',
      remoteHostId: null,
      workingDir: '/srv/app',
    });
    openNewTaskEntry(navigate, { replace: true });
    expect(navigate).toHaveBeenLastCalledWith(NEW_TASK_ROUTE, {
      replace: true,
      state: { workspacePrompt: 'generic', restoreLastCreatedWorkspace: true },
    });
  });

  it.each([null, 'xai'])('calibrates direct local session defaults with automatic Grok provider %s', (providerId) => {
    const draft = getDraft();
    patchDraft({ defaultTupleCustomized: true, lastByVendor: { ...draft.lastByVendor, cc: {
      ...draft.lastByVendor.cc, model: 'grok-4.6', providerId,
    } } });
    const xai = makeProvider(
      'xai',
      {
        'claude-code': [
          catalogModel('grok-4.6', { sortOrder: 2, defaultEffort: 'medium' }),
          catalogModel('grok-4.7', { sortOrder: 1, defaultEffort: 'high' }),
        ],
      },
      'subscription',
      'xai',
    );
    const gateway = makeProvider(
      'xd',
      {
        'claude-code': [
          catalogModel('claude-sonnet-4-6', {
            sortOrder: 1,
            efforts: ['high', 'max'],
            defaultEffort: 'high',
          }),
        ],
      },
      'managed',
    );

    const withBoth = resolveDirectLocalSessionDefaults('cc', { providers: [xai, gateway] });
    expect(withBoth.providerId).toBeNull();
    expect(withBoth.model).toBe('claude-sonnet-4-6');
    expect(withBoth.effort).toBe('high');

    const customProvider = {
      ...makeProvider(
        'custom-api',
        {
          'claude-code': [
            catalogModel('custom-claude', {
              sortOrder: 1,
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'high',
            }),
          ],
        },
        'api',
      ),
      source: 'user',
    } as unknown as ProviderView;
    const withCustom = resolveDirectLocalSessionDefaults('cc', { providers: [xai, customProvider] });
    expect(withCustom.providerId).toBe('custom-api');
    expect(withCustom.model).toBe('custom-claude');
    expect(withCustom.effort).toBe('medium');

    const xaiOnly = resolveDirectLocalSessionDefaults('cc', { providers: [xai] });
    expect(xaiOnly.providerId).toBe(providerId);
    expect(xaiOnly.model).toBe('grok-4.7');
    expect(xaiOnly.effort).toBe('medium');
  });

  it('uses the catalog effort of the sole Claude API connection for a fresh local draft', () => {
    resetNewMakerDraft();
    localStorage.clear();
    setNewMakerDraftOwner(OWNER_ID);
    const model = catalogModel('claude-sonnet-5-5');
    const customProvider: ProviderView = {
      ...makeProvider('custom:claude-api', { 'claude-code': [model] }, 'api'),
      source: 'user',
    };
    const options = { providers: [customProvider] };
    expect(getDraft().lastByVendor.cc.effort).toBe('medium');
    expect(resolveDirectLocalSessionDefaults('cc', options))
      .toMatchObject({ providerId: customProvider.id, model: model.id, effort: 'high' });
    patchDraft({ defaultTupleCustomized: true });
    expect(resolveDirectLocalSessionDefaults('cc', options).effort).toBe('medium');
  });
});
