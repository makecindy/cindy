import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import { throwOrcaServiceFailure } from '../../main/maker-ipc/orcaServiceFailure';
import { getCollaborationStartErrorMessage, getWorkerCreationErrorMessage } from '../features/cc-agent/collaborationErrors';
import { deviceLinkDisplayName } from '../hooks/useControllableDevices';

const source = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'NewMakerDraftRoute.tsx'),
  'utf8',
);

const sessionViewSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSessionView.tsx'),
  'utf8',
);

const pendingHandoffSource = readFileSync(
  resolve(__dirname, '..', 'state', 'pendingFirstMessage.ts'),
  'utf8',
);

const remoteCollabHandoffSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'remoteCollabHandoff.ts'),
  'utf8',
);

describe('NewMakerDraftRoute Orca worker create order', () => {
  it.each([
    ['REMOTE_WORKDIR_NOT_FOUND', 'dirRejected'],
    ['REMOTE_WORKDIR_NOT_DIRECTORY', 'dirRejected'],
    ['REMOTE_WORKDIR_INVALID', 'dirRejected'],
    ['REMOTE_WORKDIR_UNAVAILABLE', 'dirUnavailable'],
  ])('explains %s from the service and preserves draft continuation', (code, key) => {
    const translate = ((name: string, options?: { device?: string }) =>
      options?.device ? `${name}:${options.device}` : name) as unknown as TFunction;
    let failure: unknown;
    try {
      throwOrcaServiceFailure({ ok: false, errorCode: code, message: 'unavailable' });
    } catch (error) {
      failure = error;
    }
    expect(getWorkerCreationErrorMessage(failure, translate, {
      executionDeviceId: 'work-pc', executionDeviceName: 'Work PC', workingDir: '/gone',
    }, false)).toBe(`orca.createWorker.errors.${key}:Work PC`);
    expect(getCollaborationStartErrorMessage(failure, translate, {
      executionDeviceName: 'Work PC', continueAsSingleSession: true,
    })).toBe(`orca.createWorker.errors.${key}:Work PC` + 'newChat.collaboration.remoteContinueNotice');
  });
  it('delegates worker creation to enableOrca and defers tab reveal until the new route is current', () => {
    const collabBranch = source.indexOf('if (shouldEnableCollab)');
    const enableOrca = source.indexOf(
      'const result = await window.electronAPI.maker.enableOrca',
      collabBranch,
    );
    const revealState = source.indexOf(
      'orcaWorkersRevealState = { focusWorkerSessionId: result.workerSessionId };',
      enableOrca,
    );
    const navigate = source.indexOf(
      'navigate(orcaNavTarget ?? `/cc-agent/${newSession.id}`',
      revealState,
    );

    expect(collabBranch).toBeGreaterThan(-1);
    expect(enableOrca).toBeGreaterThan(collabBranch);
    expect(revealState).toBeGreaterThan(enableOrca);
    expect(navigate).toBeGreaterThan(revealState);
    expect(source).toContain('state: orcaWorkersRevealState');
    expect(source).toContain('orcaWorkersReveal: orcaWorkersRevealState');
    expect(source).not.toContain('/cc-agent/orca/${newSession.id}');
    expect(source).not.toContain('workerAgent=${workerAgent}');
    expect(source).not.toContain('window.electronAPI.localDb.orcaWorkflows.addWorker');
    expect(source).not.toContain('markOrcaRole(worker.sessionId');
  });

  it('uses the shared collaboration error i18n mapper for every draft enable path', () => {
    const mappedFallbacks =
      source.match(
        /getCollaborationStartErrorMessage\(err, t, \{\s*continueAsSingleSession: true,\s*executionDeviceName:/g,
      ) ?? [];
    expect(mappedFallbacks).toHaveLength(4);

    expect(source).not.toContain(
      'selectableDevices.find((device) => device.deviceId === effectiveCollab.workerConfig?.executionDeviceId)',
    );
    expect(source.match(/deviceLinkDisplayName\(\s*deviceDirectory,/g) ?? []).toHaveLength(4);
    expect(sessionViewSource).not.toContain('.find((device) => device.deviceId === pending');
    expect(sessionViewSource.match(/deviceLinkDisplayName\(\s*deviceDirectoryRef\.current/g) ?? []).toHaveLength(2);

    expect(source).not.toContain('remoteDevice: true');
    expect(source).not.toContain("toast.error(t('newChat.collaboration.startFailed'");
  });

  it('hands the collab intent to the session view instead of awaiting it before navigation', () => {
    expect(source).not.toContain('enableRemoteCollabForSession');

    const sendBranch = source.slice(
      source.indexOf('if (isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {'),
    );
    const sendPending = sendBranch.indexOf('setPending(remoteSessionId, {');
    const sendCollab = sendBranch.indexOf('remoteCollab: {', sendPending);
    const sendNavigate = sendBranch.indexOf('navigate(`/cc-agent/${remoteSessionId}`', sendPending);
    expect(sendPending).toBeGreaterThan(-1);
    expect(sendCollab).toBeGreaterThan(sendPending);
    expect(sendNavigate).toBeGreaterThan(sendCollab);

    const goalHandler = source.slice(source.indexOf('const handleCreateGoal = useCallback('));
    const goalPayload = goalHandler.indexOf('const remoteGoal:');
    const goalCollab = goalHandler.indexOf('remoteCollab: {', goalPayload);
    const goalPending = goalHandler.indexOf('setPendingGoal(remoteSessionId, remoteGoal);');
    const goalNavigate = goalHandler.indexOf('navigate(`/cc-agent/${remoteSessionId}`', goalPending);
    expect(goalPayload).toBeGreaterThan(-1);
    expect(goalCollab).toBeGreaterThan(goalPayload);
    expect(goalPending).toBeGreaterThan(goalCollab);
    expect(goalNavigate).toBeGreaterThan(goalPending);
  });

  it('keeps both device-link enable paths on the shared remote collab helper', () => {
    expect(sessionViewSource.match(/consumePendingRemoteCollab\(/g)).toHaveLength(2);
    expect(source).not.toContain('refreshRemoteDeviceSessions');
    expect(remoteCollabHandoffSource).toContain('void refreshRemoteDeviceSessions(p.deviceId)');
    expect(remoteCollabHandoffSource).not.toContain('await refreshRemoteDeviceSessions(');
  });

  it('tells the user the turn still goes out when remote collab fails', () => {
    expect(
      sessionViewSource.match(/remoteDevice: true,\s*\n\s*continueAsSingleSession: true,/g),
    ).toHaveLength(2);
  });

  it('locks the composer for the whole remote handoff, not just the collab wait', () => {
    expect(sessionViewSource).toContain('const [remoteHandoffPreparingSessionIds, setRemoteHandoffPreparingSessionIds]');
    expect(sessionViewSource).toContain(
      'const remoteHandoffPreparing = !!sessionId && remoteHandoffPreparingSessionIds.has(sessionId);',
    );
    expect(sessionViewSource.match(/setRemoteHandoffPreparing\(sessionId, true\)/g)).toHaveLength(2);
    expect(sessionViewSource.match(/setRemoteHandoffPreparing\(sessionId, false\)/g)).toHaveLength(2);
    const finallyUnlocks = sessionViewSource.match(
      /\} finally \{\s*\n\s*(?:if \(holdComposer\) )?setRemoteHandoffPreparing\(sessionId, false\);/g,
    );
    expect(finallyUnlocks).toHaveLength(2);

    expect(sessionViewSource).toContain(
      'const sessionHandoffPreparing = worktreePreparing || remoteHandoffPreparing || !!creationPreview;',
    );
    expect(sessionViewSource).toContain('if (sessionHandoffPreparing) return false;');
    expect(sessionViewSource).not.toContain('if (worktreePreparing) return false;');
    expect(sessionViewSource).toContain(
      "disabled={readOnly || remoteHandoffPreparing || session?.source === 'review'}",
    );
  });

  it('rebases delayed-create inline metadata after rewriting a Pi skill alias', () => {
    const pendingBranch = sessionViewSource
      .slice(
        sessionViewSource.indexOf('const pending = consumePending(sessionId);'),
        sessionViewSource.indexOf('const pendingGoalConsumedRef'),
      )
      .replace(/\r\n/g, '\n');

    expect(pendingBranch).toContain(
      'rebaseInlineRangesAfterSlashCommandRewrite(\n              pending.agentReferences,',
    );
    expect(pendingBranch).toContain(
      'rebaseInlineRangesAfterSlashCommandRewrite(\n              pending.pastedTextRanges,',
    );
    expect(pendingBranch).toMatch(
      /rebaseInlineRangesAfterSlashCommandRewrite\(\s*\n\s*pending\.slashCommandRanges,/,
    );
    expect(pendingBranch).toContain('agentReferences: pendingAgentReferences');
    expect(pendingBranch).toContain('pastedTextRanges: pendingPastedTextRanges');
    expect(pendingBranch).toContain('slashCommandRanges: pendingSlashCommandRanges');
    expect(pendingBranch).toContain('PI_RUNTIME_SKILL_RETRY_DELAYS_MS');
  });

  it('uses bounded Pi runtime reconciliation for ordinary sends and steering', () => {
    const slashDispatchBranch = sessionViewSource
      .slice(
        sessionViewSource.indexOf('const originalMessage = message;'),
        sessionViewSource.indexOf('if (slashDispatch.handled) return slashDispatch.accepted;'),
      )
      .replace(/\r\n/g, '\n');

    expect(
      slashDispatchBranch.match(/piRuntimeRetryDelaysMs: PI_RUNTIME_SKILL_RETRY_DELAYS_MS/g),
    ).toHaveLength(2);
  });

  it('refreshes the remote mirror even when the remote enableOrca reports failure', () => {
    const body = remoteCollabHandoffSource.slice(
      remoteCollabHandoffSource.indexOf('export async function enableRemoteCollabForSession('),
    );
    const returnAt = body.indexOf('return withDeferredAssignment(');
    const finallyAt = body.indexOf('} finally {');
    expect(returnAt).toBeGreaterThan(-1);
    expect(finallyAt).toBeGreaterThan(returnAt);
    expect(body.indexOf('void refreshRemoteDeviceSessions(')).toBeGreaterThan(finallyAt);
  });

  it('narrows the device-link worker source against the controlled device catalog', () => {
    const collapsed = source.replace(/\s+/g, ' ');
    expect(collapsed).toContain(
      'const agentCatalogProviders = useMemo( () => (effectiveAgentDeviceId ? remoteAgentProviders(deviceProviders) : deviceProviders), [effectiveAgentDeviceId, deviceProviders], );',
    );
    expect(
      collapsed.match(
        /draftEnableOrcaOptions\( effectiveCollab, agentCatalogProviders, !deviceProvidersLoading, true, effectiveAgentDeviceId \?\? null, \)/g,
      ) ?? [],
    ).toHaveLength(2);
    expect(
      collapsed.match(
        /draftEnableOrcaOptions\( effectiveCollab, localProviders, !localProvidersLoading, true, \)/g,
      ) ?? [],
    ).toHaveLength(3);
    expect(
      collapsed.match(
        /draftEnableOrcaOptions\(\s*effectiveCollab, localProviders, !localProvidersLoading\)/g,
      ) ?? [],
    ).toHaveLength(1);
  });

  it('re-validates the worker agent against the target device catalog', () => {
    const fn = source.slice(
      source.indexOf('function draftEnableOrcaOptions('),
      source.indexOf('async function rehomeDraftAttachments('),
    );
    expect(fn).toContain('const preferredAgent');
    expect(fn).toContain('connectedProvidersForAgent(providers, preferredAgent).length > 0');
    expect(fn).toContain("(['claude-code', 'codex', 'pi'] as const).find(");
    expect(fn).toContain(
      'agent !== preferredAgent && connectedProvidersForAgent(providers, agent).length > 0',
    );
    expect(fn).toContain('if (!providersReady) return preferredAgent;');
    expect(fn).toContain('if (workerAgent !== preferredAgent)');
  });

  it('blocks new-goal creation until a selected collaboration policy is available', () => {
    const goalHandler = source.slice(source.indexOf('const handleCreateGoal = useCallback('));
    expect(goalHandler).toContain('let policyEnabled = collabPolicy.enabled');
    expect(goalHandler).toContain('if (collabPolicy.loading)');
    expect(goalHandler).toContain('if (collabPolicy.unavailable)');
    expect(goalHandler).toContain('collabPolicy.refresh()');
    expect(goalHandler).toContain('policyEnabled = refreshed.enabled');
    expect(goalHandler).toContain('if (!policyEnabled)');
    expect(goalHandler.indexOf('if (collabPolicy.loading)')).toBeLessThan(
      goalHandler.indexOf('const newSession = await createSession'),
    );
  });

  it('treats an out-of-date controlled device as a terminal reason, not a retryable one', () => {
    expect(source).toContain("t('newChat.collaboration.unsupportedRemoteHint')");
    expect(source).toContain('collabPolicy.unsupported');
    expect(source).not.toContain('onDisabledActivate: collabPolicy.unsupported');
    const disabledReason = source.slice(source.indexOf('disabledReason:'));
    expect(disabledReason.indexOf('collabPolicy.unsupported')).toBeLessThan(
      disabledReason.indexOf('collabPolicy.unavailable'),
    );
  });

  it('surfaces initial policy loading and retries an unavailable draft toggle', () => {
    expect(source).toContain("toast.warning(t('newChat.collaboration.loadingHint'))");
    expect(source).toContain('onDisabledActivate: collabPolicy.unavailable');
    expect(source).toContain('void collabPolicy.refresh().then((policy) => {');
    expect(source).toContain('if (policy.enabled && !policy.unavailable) {');
  });

  describe('远程交接的可恢复副本', () => {
    const messageBranch = () => {
      const start = sessionViewSource.indexOf('const pending = consumePending(sessionId);');
      const end = sessionViewSource.indexOf('const pendingGoalConsumedRef', start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return sessionViewSource.slice(start, end);
    };
    const goalBranch = () => {
      const start = sessionViewSource.indexOf('const pendingGoal = consumePendingGoal(sessionId);');
      expect(start).toBeGreaterThan(-1);
      return sessionViewSource.slice(start, start + 4000);
    };

    it('副本在草稿路由登记 pending 的同一刻落下,不等会话视图消费', () => {
      const pluginSendRemember = source.indexOf(
        "rememberRecoverableHandoff(remoteSessionId, 'message', message, undefined, { ...submittedDraft, attachments: [] })",
      );
      const sendRemember = source.indexOf(
        "rememberRecoverableHandoff(remoteSessionId, 'message', message, currentBuiltInSkillIntent(), { ...submittedDraft, attachments: [] })",
      );
      const goalRemember = source.indexOf(
        "rememberRecoverableHandoff(remoteSessionId, 'goal', objective)",
      );
      expect(pluginSendRemember).toBeGreaterThan(-1);
      expect(sendRemember).toBeGreaterThan(-1);
      expect(goalRemember).toBeGreaterThan(-1);
      const pluginSendCommit = source.lastIndexOf(
        "logTag: 'draft send plugin engine',",
        pluginSendRemember,
      );
      const pluginRehome = source.indexOf('await attachmentCopy', pluginSendCommit);
      expect(pluginSendCommit).toBeGreaterThan(-1);
      expect(pluginSendCommit).toBeLessThan(pluginSendRemember);
      expect(pluginSendRemember).toBeLessThan(pluginRehome);

      const sendCommit = source.lastIndexOf("logTag: 'draft send',", sendRemember);
      const rehome = source.indexOf('await attachmentCopy', sendCommit);
      expect(sendCommit).toBeGreaterThan(-1);
      expect(sendCommit).toBeLessThan(sendRemember);
      expect(sendRemember).toBeLessThan(rehome);
      const goalPending = source.lastIndexOf('setPendingGoal(remoteSessionId, remoteGoal);', goalRemember);
      expect(goalPending).toBeGreaterThan(-1);
      expect(source.slice(goalPending, goalRemember)).not.toContain('await ');
      expect(source.indexOf('await deliverRecoverableHandoff(remoteSessionId', goalRemember)).toBeGreaterThan(goalRemember);
      expect(source.match(/rememberRecoverableHandoff\(remoteSessionId, 'message'/g)).toHaveLength(
        2,
      );
      expect(sessionViewSource).not.toContain('rememberRecoverableHandoff(');
    });

    it('首条消息:等协同 → 经 deliver 发送 → 锁覆盖整条交接', () => {
      const branch = messageBranch();
      const lock = branch.indexOf('if (holdComposer) setRemoteHandoffPreparing(sessionId, true)');
      const awaitCollab = branch.indexOf('await consumePendingRemoteCollab(pending.remoteCollab');
      const send = branch.indexOf('sendMessage(');
      const unlock = branch.indexOf('if (holdComposer) setRemoteHandoffPreparing(sessionId, false)');

      expect(lock).toBeGreaterThan(-1);
      expect(awaitCollab).toBeLessThan(send);
      expect(lock).toBeLessThan(awaitCollab);
      expect(send).toBeLessThan(unlock);
      expect(branch).toContain('const delivered = await deliverRecoverableHandoff(sessionId, () =>');
      expect(branch).toContain('sendMessage(');
      expect(branch.indexOf('if (delivered) {')).toBeGreaterThan(send);
      expect(branch).toContain('dispatchDeferredUiAssignment(sessionId, deferredUiAssignment)');
    });

    it('新建目标:锁从消费一路盖到 setGoal 结束,setGoal 成功后才清副本', () => {
      const branch = goalBranch();
      const lock = branch.indexOf('setRemoteHandoffPreparing(sessionId, true)');
      const hold = branch.indexOf('worktreeCreationStore.holdFirstInputHandoff(sessionId)');
      const awaitSubscribe = branch.indexOf('await goalSubscription.subscribe(');
      expect(branch).toContain('const deviceId = getStickySessionDeviceId(sessionId);');
      expect(branch).toContain('createRemoteSessionSubscription(deviceId, sessionId)');
      expect(branch).toContain('goalSubscription?.release()');
      const awaitCollab = branch.indexOf(
        'await consumePendingRemoteCollab(pendingGoal.remoteCollab',
      );
      const setGoal = branch.indexOf('await goalApiFor(sessionId).setGoal(');
      const forget = branch.indexOf('deliverRecoverableHandoff(sessionId, async () => {');
      const unlock = branch.indexOf('setRemoteHandoffPreparing(sessionId, false)');
      const release = branch.indexOf('releaseGoalHandoff()');

      expect(lock).toBeGreaterThan(-1);
      expect(hold).toBeGreaterThan(-1);
      expect(lock).toBeLessThan(awaitSubscribe);
      expect(hold).toBeLessThan(awaitSubscribe);
      expect(lock).toBeLessThan(awaitCollab);
      expect(awaitCollab).toBeLessThan(setGoal);
      expect(forget).toBeLessThan(setGoal);
      expect(branch.indexOf('if (delivered) {')).toBeGreaterThan(setGoal);
      expect(branch).toContain('dispatchDeferredUiAssignment(sessionId, deferredUiAssignment)');
      expect(setGoal).toBeLessThan(unlock);
      expect(setGoal).toBeLessThan(release);
    });

    it('删除副本只有一条路:deliverRecoverableHandoff', () => {
      expect(sessionViewSource).not.toContain('forgetRecoverableHandoff(');
      expect(pendingHandoffSource).toContain('function forgetRecoverableHandoff(');
      expect(pendingHandoffSource).not.toContain('export function forgetRecoverableHandoff(');
      expect(sessionViewSource.match(/deliverRecoverableHandoff\(sessionId,/g)).toHaveLength(4);
    });

    it('内存里没有 pending 时才走恢复,且只回填输入框、不自动补发', () => {
      expect(sessionViewSource).toContain("restoreRecoverableHandoff('message')");
      expect(sessionViewSource).toContain("restoreRecoverableHandoff('goal')");
      const restore = sessionViewSource.slice(
        sessionViewSource.indexOf('const restoreRecoverableHandoff = useCallback('),
      );
      const body = restore.slice(0, restore.indexOf('[sessionId, t]'));
      expect(body).toContain('saveComposerDraft(sessionId,');
      expect(body).not.toContain('sendMessage(');
      expect(body.indexOf('getComposerDraftPresence(sessionId)')).toBeLessThan(
        body.indexOf('takeRecoverableHandoffPayload(sessionId, kind)'),
      );
    });
  });
});

describe('deviceLinkDisplayName resolves names from the self-inclusive device directory', () => {
  const directory = [
    { deviceId: 'work-pc', name: 'Work PC', selfName: null, isSelf: false },
    { deviceId: 'studio', name: 'Studio Mac', selfName: 'Michael 的电脑', isSelf: true },
    { deviceId: 'laptop', name: 'Old Laptop', selfName: undefined, isSelf: true },
  ] as unknown as Parameters<typeof deviceLinkDisplayName>[0];

  it('uses the device name for remote devices', () => {
    expect(deviceLinkDisplayName(directory, 'work-pc')).toBe('Work PC');
  });

  it('prefers selfName for the current computer', () => {
    expect(deviceLinkDisplayName(directory, 'studio')).toBe('Michael 的电脑');
  });

  it('falls back to the device name when selfName is missing', () => {
    expect(deviceLinkDisplayName(directory, 'laptop')).toBe('Old Laptop');
  });

  it('returns undefined for unknown, missing id or unloaded directory', () => {
    expect(deviceLinkDisplayName(directory, 'nope')).toBeUndefined();
    expect(deviceLinkDisplayName(directory, undefined)).toBeUndefined();
    expect(deviceLinkDisplayName(null, 'work-pc')).toBeUndefined();
  });
});
