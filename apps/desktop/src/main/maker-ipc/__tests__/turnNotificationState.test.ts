import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import {
  buildSilentTurnWireNote,
  createTurnNotificationRegistry,
  isEventMarkedSilentCompletion,
  isPresetSilentTurn,
  isSilencedTurnEvent,
  setTurnSilenceProbe,
  stampTurnCompletionPolicy,
} from '../turnNotificationState.js';

afterEach(() => {
  setTurnSilenceProbe(null);
});

describe('createTurnNotificationRegistry', () => {
  it('wakes only a preset-silent turn on interaction, without unmuting its completion or quietly archiving it', () => {
    const registry = createTurnNotificationRegistry();
    expect(registry.noteUserInteraction('task')).toBe(false);
    registry.beginTurn('task', { mode: 'notify' });
    expect(registry.noteUserInteraction('task')).toBe(false);
    registry.beginTurn('task', {
      mode: 'silent', presetSilent: true,
      quietArchive: { startedAtMs: 1_000, createdForSilentDispatch: true },
    });
    expect(registry.noteUserInteraction('task')).toBe(true);
    expect(registry.settleTurn('task', 'done')).toEqual({
      silenced: true, presetSilent: true, turnToken: expect.any(String),
    });
    expect(registry.getActiveRecord('task')).toBeUndefined();
  });

  it('does not settle a newer record on a stale terminal', () => {
    const registry = createTurnNotificationRegistry();
    const record = registry.beginTurn('task', { mode: 'silent', turnGeneration: 2 });
    expect(registry.settleTurn('task', 'done', 1)).toEqual({ silenced: false, presetSilent: false });
    expect(registry.getActiveRecord('task')).toBe(record);
    expect(registry.settleTurn('task', 'done', 2).turnToken).toBe(record.turnToken);
  });

  it('publishes explicit inbox decisions only for the matching turn and not for the project default', () => {
    const registry = createTurnNotificationRegistry({ isProjectKeyMuted: () => true });
    const done = { type: 'done' as const, data: {}, sessionTurnGeneration: 2 };
    registry.beginTurn('task', { mode: 'notify', projectKey: 'local:/repo', turnGeneration: 2 });
    expect(stampTurnCompletionPolicy(registry, 'task', done).agentMeta).toEqual({ silentCompletion: true });
    registry.setMode('task', 'notify');
    expect(stampTurnCompletionPolicy(registry, 'task', done).agentMeta).toEqual({ turnInboxPolicy: 'notify' });
    const previous = { ...done, sessionTurnGeneration: 1 };
    expect(stampTurnCompletionPolicy(registry, 'task', previous)).toBe(previous);
    registry.setMode('task', 'silent');
    expect(stampTurnCompletionPolicy(registry, 'task', done).agentMeta)
      .toEqual({ silentCompletion: true, turnInboxPolicy: 'silent' });
  });
  it('tracks preset-silent turns with quiet archive and settles cleanly on done', () => {
    const events: string[] = [];
    const reg = createTurnNotificationRegistry(() => 'tok-1');
    const unsub = reg.subscribe((ev) => events.push(`${ev.type}:${ev.sessionId}`));

    reg.beginTurn('s-1', {
      mode: 'silent',
      presetSilent: true,
      clientId: 'c-1',
      quietArchive: { startedAtMs: 1000, createdForSilentDispatch: true },
    });

    expect(reg.isSilenced('s-1')).toBe(true);
    expect(reg.hasQuietArchivePending('s-1')).toBe(true);
    expect(reg.getInflightSilentToken('s-1')).toBe('tok-1');

    const settled = reg.settleTurn('s-1', 'done');
    expect(settled).toEqual({
      silenced: true,
      presetSilent: true,
      turnToken: 'tok-1',
      quietArchive: { startedAtMs: 1000, createdForSilentDispatch: true },
    });
    expect(reg.isSilenced('s-1')).toBe(false);
    expect(reg.hasQuietArchivePending('s-1')).toBe(false);
    expect(events).toEqual(['silenced:s-1', 'settled:s-1']);
    unsub();
  });

  it('supports mid-turn silence_current_turn / notify_current_turn and cancels quietArchive on notify', () => {
    const reg = createTurnNotificationRegistry(() => 'tok-2');
    reg.beginTurn('s-2', {
      mode: 'silent',
      presetSilent: true,
      quietArchive: { startedAtMs: 2000, createdForSilentDispatch: true },
    });

    reg.setMode('s-2', 'notify');
    expect(reg.isSilenced('s-2')).toBe(false);
    expect(reg.hasQuietArchivePending('s-2')).toBe(false);

    const settled = reg.settleTurn('s-2', 'done');
    expect(settled).toEqual({
      silenced: false,
      presetSilent: true,
      turnToken: 'tok-2',
    });

    reg.beginTurn('s-3', { mode: 'notify', presetSilent: false });
    expect(reg.isSilenced('s-3')).toBe(false);
    reg.setMode('s-3', 'silent');
    expect(reg.isSilenced('s-3')).toBe(true);
    expect(reg.settleTurn('s-3', 'done')).toEqual({
      silenced: true,
      presetSilent: false,
      turnToken: 'tok-2',
    });
  });

  it('enforces fail-safe on error/aborted and cancels silence on human intervention', () => {
    const reg = createTurnNotificationRegistry(() => 'tok-3');
    reg.beginTurn('s-err', {
      mode: 'silent',
      presetSilent: true,
      quietArchive: { startedAtMs: 3000, createdForSilentDispatch: true },
    });
    const failed = reg.settleTurn('s-err', 'error');
    expect(failed).toEqual({
      silenced: false,
      presetSilent: true,
      turnToken: 'tok-3',
    });

    reg.beginTurn('s-human', {
      mode: 'silent',
      presetSilent: true,
      quietArchive: { startedAtMs: 4000, createdForSilentDispatch: true },
    });
    reg.onUserAction('s-human');
    expect(reg.isSilenced('s-human')).toBe(false);
    expect(reg.hasQuietArchivePending('s-human')).toBe(false);
    expect(reg.settleTurn('s-human', 'done')).toMatchObject({
      silenced: false,
      presetSilent: true,
    });
  });

  it('preserves active silence across auto-resume continuations and fences mismatched turn generations', () => {
    const reg = createTurnNotificationRegistry(() => 'tok-4');
    reg.beginTurn('s-ar', {
      mode: 'silent',
      presetSilent: true,
      clientId: 'orig',
      quietArchive: { startedAtMs: 5000, createdForSilentDispatch: true },
    });
    reg.beginTurn('s-ar', {
      mode: 'notify',
      clientId: 'resume-1',
      preserveExistingForAutoResume: true,
    });
    expect(reg.isSilenced('s-ar')).toBe(true);
    expect(reg.hasQuietArchivePending('s-ar')).toBe(true);
    expect(reg.getActiveRecord('s-ar')?.clientId).toBe('resume-1');

    reg.bindTurnGeneration('s-ar', 7);
    expect(reg.isSilenced('s-ar', { sessionTurnGeneration: 7 })).toBe(true);
    expect(reg.isSilenced('s-ar', { sessionTurnGeneration: 6 })).toBe(false);
  });

  it('enforces project-level Do-Not-Disturb dynamically, allows one-turn notify override, and preserves error fail-safe', () => {
    const mutedProjects = new Set<string>(['local:/quiet']);
    const reg = createTurnNotificationRegistry({
      createToken: () => 'tok-proj',
      isProjectKeyMuted: (key) => mutedProjects.has(key),
    });

    reg.beginTurn('s-proj', { mode: 'notify', presetSilent: false, projectKey: 'local:/quiet' });
    expect(reg.isSilenced('s-proj')).toBe(true);

    mutedProjects.delete('local:/quiet');
    expect(reg.isSilenced('s-proj')).toBe(false);
    mutedProjects.add('local:/quiet');
    expect(reg.isSilenced('s-proj')).toBe(true);
    expect(reg.settleTurn('s-proj', 'done')).toEqual({
      silenced: true,
      presetSilent: false,
      turnToken: 'tok-proj',
    });

    reg.beginTurn('s-proj-err', { mode: 'notify', projectKey: 'local:/quiet' });
    expect(reg.settleTurn('s-proj-err', 'error')).toEqual({
      silenced: false,
      presetSilent: false,
      turnToken: 'tok-proj',
    });
    reg.beginTurn('s-proj-abort', { mode: 'notify', projectKey: 'local:/quiet' });
    expect(reg.settleTurn('s-proj-abort', 'aborted')).toEqual({
      silenced: false,
      presetSilent: false,
      turnToken: 'tok-proj',
    });

    reg.beginTurn('s-proj-notify', { mode: 'notify', projectKey: 'local:/quiet' });
    reg.setMode('s-proj-notify', 'notify');
    expect(reg.isSilenced('s-proj-notify')).toBe(false);
    expect(reg.settleTurn('s-proj-notify', 'done')).toEqual({
      silenced: false,
      presetSilent: false,
      turnToken: 'tok-proj',
    });

    reg.beginTurn('s-proj-human', {
      mode: 'silent',
      presetSilent: true,
      quietArchive: { startedAtMs: 6000, createdForSilentDispatch: true },
    });
    reg.bindProjectKey('s-proj-human', 'local:/quiet');
    reg.onUserAction('s-proj-human');
    expect(reg.hasQuietArchivePending('s-proj-human')).toBe(false);
    expect(reg.isSilenced('s-proj-human')).toBe(true);
    expect(reg.settleTurn('s-proj-human', 'done')).toEqual({
      silenced: true,
      presetSilent: true,
      turnToken: 'tok-proj',
    });
  });
});

describe('quiet archive deferred by Orca collaboration', () => {
  const lead = 'lead';
  const silentHandoff = {
    mode: 'silent', presetSilent: true,
    queuedInput: { origin: { kind: 'session', senderSessionId: 'dispatcher', displayText: 'quiet handoff' } },
  } as const;
  const policy = { startedAtMs: 1000, createdForSilentDispatch: true };
  type Queued = Pick<AgentInputQueuedMessage, 'clientId' | 'silent' | 'origin' | 'orcaReportDelivery'>;
  const trustedReport = {
    clientId: 'report-1',
    origin: { kind: 'orca', senderLabel: 'worker', senderSessionId: 'worker-session' },
    orcaReportDelivery: { workerId: 'worker' },
  } satisfies Queued;
  const workerReportInput = {
    origin: trustedReport.origin,
    orcaReportDelivery: trustedReport.orcaReportDelivery,
  };

  it('reuses the original clock after a Worker report and successive ordinary handoffs', () => {
    const registry = createTurnNotificationRegistry();
    registry.beginTurn(lead, { ...silentHandoff, quietArchive: policy });
    const first = registry.settleTurn(lead, 'done').quietArchiveAttempt!;
    expect(first.isCurrent()).toBe(true);
    first.finish('collaboration');

    const report = registry.beginTurn(lead, {
      mode: 'notify',
      queuedInput: { origin: { kind: 'orca', senderLabel: 'worker' }, orcaReportDelivery: { workerId: 'worker' } },
    });
    expect(report.quietArchive).toBeUndefined();
    expect(registry.settleTurn(lead, 'done').quietArchiveAttempt).toBeUndefined();

    registry.beginTurn(lead, silentHandoff);
    const deferred = registry.settleTurn(lead, 'done');
    expect(deferred.quietArchive).toEqual(policy);
    deferred.quietArchiveAttempt!.finish();
    registry.beginTurn(lead, silentHandoff);
    const archived = registry.settleTurn(lead, 'done');
    expect(archived.quietArchive).toEqual(policy);
    archived.quietArchiveAttempt!.finish('archived');
    expect(registry.beginTurn(lead, silentHandoff).quietArchive).toBeUndefined();
  });

  it.each(['user', 'interaction', 'notify', 'visible handoff', 'terminal status', 'owner switch', 'failed turn'])(
    'discards original eligibility on %s',
    reason => {
      const registry = createTurnNotificationRegistry();
      registry.beginTurn(lead, { ...silentHandoff, quietArchive: policy });
      const first = registry.settleTurn(lead, 'done').quietArchiveAttempt!;
      first.finish('collaboration');
      if (reason === 'user') registry.onUserAction(lead);
      if (reason === 'interaction') registry.noteUserInteraction(lead);
      if (reason === 'notify') registry.setMode(lead, 'notify');
      if (reason === 'visible handoff') registry.beginTurn(lead, { ...silentHandoff, mode: 'notify' });
      if (reason === 'terminal status') registry.cancelDeferredQuietArchive(lead);
      if (reason === 'owner switch') registry.clearAll();
      if (reason === 'failed turn') {
        registry.beginTurn(lead, silentHandoff);
        registry.settleTurn(lead, 'error');
      }
      expect(first.isCurrent()).toBe(false);
      first.finish('collaboration');
      expect(registry.beginTurn(lead, silentHandoff).quietArchive).toBeUndefined();
    },
  );

  it('preserves a confirmed deferral across a transient runtime close while fencing the previous attempt', () => {
    const registry = createTurnNotificationRegistry();
    registry.beginTurn(lead, { ...silentHandoff, quietArchive: policy });
    const initialAttempt = registry.settleTurn(lead, 'done').quietArchiveAttempt!;
    initialAttempt.finish('collaboration');
    registry.clearSession(lead, { preserveDeferredQuietArchive: true });
    expect(initialAttempt.isCurrent()).toBe(false);
    initialAttempt.finish('archived');
    expect(registry.beginTurn(lead, silentHandoff).quietArchive).toEqual(policy);

    const secondAttempt = registry.settleTurn(lead, 'done').quietArchiveAttempt!;
    expect(secondAttempt.afterCollaboration).toBe(true);
    registry.clearSession(lead, { preserveDeferredQuietArchive: true });
    expect(secondAttempt.isCurrent()).toBe(false);
  });

  it('keeps the deferral when a trusted Worker report is already queued at the first silent settle', () => {
    const queue: Queued[] = [trustedReport];
    const registry = createTurnNotificationRegistry({ pendingQueue: () => queue });
    registry.beginTurn(lead, { ...silentHandoff, quietArchive: policy });
    const first = registry.settleTurn(lead, 'done');
    expect(first.quietArchive).toBeUndefined();
    expect(first.quietArchiveAttempt).toBeUndefined();

    queue.length = 0;
    const report = registry.beginTurn(lead, { mode: 'notify', queuedInput: workerReportInput });
    expect(report.quietArchive).toBeUndefined();
    expect(registry.settleTurn(lead, 'done').quietArchiveAttempt).toBeUndefined();

    registry.beginTurn(lead, silentHandoff);
    const deferred = registry.settleTurn(lead, 'done');
    expect(deferred.quietArchive).toEqual(policy);
    expect(deferred.quietArchiveAttempt?.afterCollaboration).toBe(true);
    deferred.quietArchiveAttempt!.finish();

    registry.beginTurn(lead, silentHandoff);
    const archived = registry.settleTurn(lead, 'done');
    expect(archived.quietArchive).toEqual(policy);
    archived.quietArchiveAttempt!.finish('archived');
    expect(registry.beginTurn(lead, silentHandoff).quietArchive).toBeUndefined();
  });

  it('preserves the original user-action baseline when a trusted Worker report is queued', () => {
    const baseline = () => true;
    const guardedPolicy = { ...policy, userActionsUnchanged: baseline };
    const queue: Queued[] = [trustedReport];
    const registry = createTurnNotificationRegistry({ pendingQueue: () => queue });
    registry.beginTurn(lead, { ...silentHandoff, quietArchive: guardedPolicy });
    expect(registry.settleTurn(lead, 'done').quietArchive).toBeUndefined();

    queue.length = 0;
    registry.beginTurn(lead, { mode: 'notify', queuedInput: workerReportInput });
    registry.settleTurn(lead, 'done');
    registry.beginTurn(lead, silentHandoff);
    const deferred = registry.settleTurn(lead, 'done');
    expect(deferred.quietArchive).toEqual(guardedPolicy);
    expect(deferred.quietArchiveAttempt?.userActionsUnchanged).toBe(baseline);
  });

  it.each([
    ['an Orca message without Worker report delivery', {
      clientId: 'orca-other',
      origin: { kind: 'orca', senderLabel: 'lead', senderSessionId: 'other-session' },
    } satisfies Queued],
    ['a Worker report without sender session', {
      clientId: 'report-no-sender',
      origin: { kind: 'orca', senderLabel: 'worker' },
      orcaReportDelivery: { workerId: 'worker' },
    } satisfies Queued],
    ['a mixed queue with an ordinary message', {
      clientId: 'user-follow-up',
    } satisfies Queued],
  ])('does not carry the deferral when the first queue holds %s', (_label, queued) => {
    const queue: Queued[] = [trustedReport, queued];
    const registry = createTurnNotificationRegistry({ pendingQueue: () => queue });
    registry.beginTurn(lead, { ...silentHandoff, quietArchive: policy });
    expect(registry.settleTurn(lead, 'done').quietArchive).toBeUndefined();
    queue.length = 0;
    registry.beginTurn(lead, silentHandoff);
    const settled = registry.settleTurn(lead, 'done');
    expect(settled.quietArchive).toBeUndefined();
    expect(settled.quietArchiveAttempt).toBeUndefined();
  });

  it('requires confirmation on the original turn and never reconstructs it from a restored input', () => {
    const registry = createTurnNotificationRegistry();
    registry.beginTurn(lead, { ...silentHandoff, quietArchive: policy });
    const pending = registry.settleTurn(lead, 'done').quietArchiveAttempt!;
    expect(registry.beginTurn(lead, silentHandoff).quietArchive).toBeUndefined();
    expect(pending.isCurrent()).toBe(false);
    pending.finish('collaboration');
    expect(registry.settleTurn(lead, 'done').quietArchive).toBeUndefined();

    registry.beginTurn(lead, { ...silentHandoff, quietArchive: policy });
    const beforeClose = registry.settleTurn(lead, 'done').quietArchiveAttempt!;
    registry.clearSession(lead, { preserveDeferredQuietArchive: true });
    expect(beforeClose.isCurrent()).toBe(false);
    beforeClose.finish('collaboration');
    expect(registry.beginTurn(lead, silentHandoff).quietArchive).toBeUndefined();

    const restarted = createTurnNotificationRegistry();
    restarted.beginTurn(lead, { ...silentHandoff, queuedInput: undefined, quietArchive: policy });
    expect(restarted.settleTurn(lead, 'done').quietArchiveAttempt).toBeUndefined();
    expect(restarted.beginTurn(lead, silentHandoff).quietArchive).toBeUndefined();
  });
});

describe('turn silence probes and wire note', () => {
  it('detects stamped silentCompletion and live turn probe', () => {
    expect(isEventMarkedSilentCompletion({ agentMeta: { silentCompletion: true } })).toBe(true);
    expect(isEventMarkedSilentCompletion({ agentMeta: {} })).toBe(false);

    const probe = vi.fn((sessionId: string) => sessionId === 's-live');
    setTurnSilenceProbe(probe);
    expect(isSilencedTurnEvent('s-live', {})).toBe(true);
    expect(isSilencedTurnEvent('s-other', {})).toBe(false);
    expect(isSilencedTurnEvent('s-other', { agentMeta: { silentCompletion: true } })).toBe(true);
  });

  it('builds a concise per-turn silent wire note tailored to the engine tool syntax', () => {
    const ccNote = buildSilentTurnWireNote({ agentKind: 'claude-code' });
    expect(ccNote).toContain('[静默轮次]');
    expect(ccNote).toContain('cindy_helper');
    expect(ccNote).toContain('notify_current_turn');

    const piNote = buildSilentTurnWireNote({ agentKind: 'pi' });
    expect(piNote).toContain('[静默轮次]');
    expect(piNote).toContain('cindy_mcp_call_tool');
    expect(piNote).toContain('notify_current_turn');
  });
});

describe('queued silent script delivery', () => {
  const silent = { mode: 'silent', presetSilent: true } as const;
  const origin = { kind: 'scheduler', scheduleId: 'weekly', scheduleName: 'Weekly' } as const;
  const next = { clientId: 'second', silent: true, origin } as const;
  const policy = { startedAtMs: 100, createdForSilentDispatch: false, priorArchivedAt: 50 };

  it.each([policy, { startedAtMs: 100, createdForSilentDispatch: true }])('archives once after the last successful dispatch with %o', quietArchive => {
    const queue = [next, { ...next, clientId: 'third' }];
    const registry = createTurnNotificationRegistry({ pendingQueue: () => queue });
    registry.beginTurn('task', { ...silent, quietArchive });
    while (queue.length) {
      expect(registry.settleTurn('task', 'done').quietArchive).toBeUndefined();
      registry.cancelDeferredQuietArchive('task');
      registry.beginTurn('task', { ...silent, clientId: queue.shift()!.clientId });
      expect(registry.hasQuietArchivePending('task')).toBe(true);
    }
    expect(registry.settleTurn('task', 'done').quietArchive).toEqual(quietArchive);
  });

  it.each(['error', 'aborted', 'interaction', 'user', 'notify', 'mixed', 'replaced', 'clear', 'between'])('keeps the task open on %s', reason => {
    const queue: { clientId: string; silent?: true; origin: typeof origin }[] = [next];
    if (reason === 'mixed') queue.push({ ...next, silent: undefined, clientId: 'visible' });
    const registry = createTurnNotificationRegistry({ pendingQueue: () => queue });
    registry.beginTurn('task', { ...silent, quietArchive: policy });
    if (reason === 'interaction') registry.noteUserInteraction('task');
    if (reason === 'user') registry.onUserAction('task');
    if (reason === 'notify') registry.setMode('task', 'notify');
    expect(registry.settleTurn('task', reason === 'error' || reason === 'aborted' ? reason : 'done').quietArchive).toBeUndefined();
    if (reason === 'clear') registry.clearAll();
    if (reason === 'between') registry.onUserAction('task');
    queue.length = 0;
    registry.beginTurn('task', { ...silent, clientId: reason === 'replaced' ? 'replacement' : next.clientId });
    expect(registry.settleTurn('task', 'done').quietArchive).toBeUndefined();
  });

  it('identifies preset-silent turns without false positives from muted projects or leaks after user view', () => {
    const registry = createTurnNotificationRegistry({ isProjectKeyMuted: () => true });
    registry.beginTurn('public-task', { mode: 'notify', projectKey: 'local:/work', turnGeneration: 1 });
    expect(registry.isSilenced('public-task', { sessionTurnGeneration: 1 })).toBe(true);
    expect(isPresetSilentTurn(registry, 'public-task', { sessionTurnGeneration: 1 })).toBe(false);

    registry.beginTurn('silent-task', { mode: 'silent', presetSilent: true, turnGeneration: 2 });
    expect(isPresetSilentTurn(registry, 'silent-task', { sessionTurnGeneration: 2 })).toBe(true);
    registry.onUserAction('silent-task');
    expect(registry.isSilenced('silent-task', { sessionTurnGeneration: 2 })).toBe(false);
    expect(isPresetSilentTurn(registry, 'silent-task', { sessionTurnGeneration: 2 })).toBe(true);
    expect(isPresetSilentTurn(registry, 'silent-task', { sessionTurnGeneration: 3 })).toBe(false);
  });
});
