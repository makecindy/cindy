import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('completed unread handoff wiring', () => {
  it('hands off on a normal quit before the scheduler, account and badge are torn down', () => {
    const source = readFileSync(new URL('../../bootstrap-electron.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const at = (name: string) => source.indexOf(`'${name}'`);
    const handoff = source.indexOf("onQuit('completed-unread-handoff', handOffCompletedUnread, 'sync')");
    expect(handoff).toBeGreaterThan(0);
    for (const later of ['plugin-market-periodic-sync', 'session-active-turn-freeze', 'auth-manager', 'app-badge-clear']) {
      expect(at(later)).toBeGreaterThan(handoff);
    }
  });

  it('adds publishable activity rows only to the complete active-session list', () => {
    const source = readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const handler = source.slice(source.indexOf('ipcMain.handle(MAKER_INVOKE.LIST_ACTIVE'));
    const complete = handler.indexOf('snapshotVersion === 2');
    const publishable = handler.indexOf('listPublishableActiveSessions()');
    const legacy = handler.indexOf('return sessionsList;');
    expect(complete).toBeGreaterThan(0);
    expect(publishable).toBeGreaterThan(complete);
    expect(publishable).toBeLessThan(handler.indexOf("format: 'active-sessions-v2'"));
    expect(legacy).toBeGreaterThan(publishable);
    expect(handler.indexOf('listPublishableActiveSessions()', publishable + 1)).toBe(-1);
  });

  it('tracks only the user\'s own input at the entry and clears it only once the input is accepted', () => {
    const source = readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const start = source.indexOf('function noteStartupUserInput(sessionId: string, text: string, clientId?: unknown): void {');
    const body = source.slice(start, source.indexOf('\n}\n', start));
    expect(start).toBeGreaterThan(0);
    expect(body.split('\n').slice(1, 3).join('\n')).toBe(
      "  if (typeof clientId === 'string' && clientId && !isSyntheticTriggerText(text) && !isRemoteExecBackgroundWakeupClientId(clientId)\n"
      + '    && !getDeviceLinkInvokeContext()?.sharedTask) trackRestoredQuestionInput(sessionId, clientId);',
    );
    expect(body).toContain('const runner = activeStartupAutoResumeRunner;');
    for (const hook of ['onSteerAccepted: async (sessionId, item) => {', 'onDispatchedUserTurn: async (sessionId, item, preVendorDispatchAt, queueHeadAttemptToken): Promise<void> => {']) {
      const at = source.indexOf(hook);
      expect(at, hook).toBeGreaterThan(0);
      expect(source.slice(at).split('\n')[1]).toBe(
        '      if (!item.sharedTaskAuthor && !item.channelGuestInput) noteRestoredQuestionInputAccepted(sessionId, item.clientId);',
      );
    }
    expect(source).toContain('noteAsyncQuestionReplyClientId, noteUserAnswer: trackRestoredQuestionInput,');
    expect(source.match(/trackRestoredQuestionInput\(/g)).toHaveLength(2);
    expect(source.match(/noteRestoredQuestionInputAccepted\(/g)).toHaveLength(3);
    expect(source).not.toContain('noteAskUserFollowUp');
  });

  it('tracks a card answer only when the owner gives it, before it is delivered', () => {
    const dispatcher = readFileSync(new URL('../../maker-ipc/asyncQuestionInput.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(dispatcher).toContain("const ownDevice = rendererInput || readDeviceLinkModelSelectionOrigin() === 'owner';");
    const track = dispatcher.indexOf("if (!sharedTask && (ownDevice || (channelAnswer ? isOwnerChannelQuestionAnswer(origin)\n      : origin?.surface !== 'im' || isOwnerDirectImOrigin(origin)))) noteUserAnswer(session.id, item.clientId);");
    expect(track).toBeGreaterThan(0);
    expect(track).toBeLessThan(dispatcher.indexOf('inputCoordinator.steerControlInput('));
    expect(dispatcher.match(/noteUserAnswer\(/g)).toHaveLength(2);
  });

  it('clears when the user, not a shared-task guest, answers a blocking card on any device', () => {
    const source = readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const handler = source.slice(source.indexOf('MAKER_INVOKE.RESOLVE_INTERACTION,'));
    const resolved = handler.indexOf('if (resolvePendingInteraction(requestId, submitted.decision, false, submitted.planSource)) {');
    expect(resolved).toBeGreaterThan(0);
    expect(handler.slice(resolved).split('\n').slice(1, 4).join('\n')).toBe([
      "        if (pendingQuestion?.request.kind === 'ask_user_question' && pendingQuestion.request.delivery !== 'async' && !sharedTask) {",
      "          try { getAgentIslandService()?.noteAcceptedUserInput(pendingQuestion.sessionId); } catch (error) { log.warn('restored question reminder update failed', { error: String(error) }); }",
      '        }',
    ].join('\n'));
  });

  it('clears on the owner\'s messages and card answers on the official Feishu route', () => {
    const runner = readFileSync(new URL('../../hook-control/session-runner.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(runner).toContain("const answerOrigin = channelQuestionAnswerOrigin(origin, activate, ownerHookSource === 'feishu' && req.laneKind !== 'group');");
    const dispatched = runner.indexOf("if (outcome.dispatched && ownerHookSource === 'feishu' && req.laneKind !== 'group' && !req.worktreeContinuation) {");
    expect(dispatched).toBeGreaterThan(runner.indexOf('readImRuntimePorts().pendingHandoff.consume(session.id);'));
    expect(runner.indexOf('getAgentIslandService()?.noteAcceptedUserInput(session.id)')).toBeGreaterThan(dispatched);
  });

  it('clears on an accepted IM message only when the owner sends it in a private chat', () => {
    const runner = readFileSync(new URL('../../im/shared/turnRunner.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const accepted = runner.indexOf('      if (sendResult.accepted) {');
    const owner = runner.indexOf("if ((item.channelToolScope?.chatKind ?? 'group') === 'direct' && resolveTurnRequesterIsOwner(item.requesterIsOwner, item.channelToolScope)) {", accepted);
    expect(accepted).toBeGreaterThan(0);
    expect(owner - accepted).toBeLessThan(200);
    expect(runner.indexOf('getAgentIslandService()?.noteAcceptedUserInput(rowId)')).toBeGreaterThan(owner);
    expect(runner.match(/noteAcceptedUserInput\(/g)).toHaveLength(1);
  });

  it('claims a restored card answer before tracking the input on both send paths, and releases it when the send is not accepted', () => {
    const source = readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const claim = '        if (userInput) claimRestoredQuestionFollowUp(sid, parsed.clientId, opts);\n        if (userInput) noteStartupUserInput(sid, parsed.text, parsed.clientId);';
    expect(source.split(claim)).toHaveLength(3);
    for (const handler of ['MAKER_INVOKE.INPUT_ENQUEUE,', 'MAKER_INVOKE.INPUT_STEER,']) {
      const body = source.slice(source.indexOf(handler), source.indexOf('\n  );\n', source.indexOf(handler)));
      expect(body, handler).toContain('async (event, sessionId: unknown, item: unknown, opts?: unknown) => {');
      expect(body, handler).toContain('releaseRestoredQuestionFollowUp(sid, parsed.clientId);');
      expect(body.indexOf('claimRestoredQuestionFollowUp(sid, parsed.clientId, opts)'), handler).toBeLessThan(body.indexOf('releaseRestoredQuestionFollowUp(sid, parsed.clientId)'));
      expect(body, handler).toContain('      } finally {\n        settleRestoredQuestionFollowUp(sid, parsed.clientId);\n      }\n    },');
      expect(body.split('settleRestoredQuestionFollowUp(sid, parsed.clientId);'), handler).toHaveLength(3);
    }
    expect(source).toContain("if (typeof clientId === 'string' && !getDeviceLinkInvokeContext()?.sharedTask) {\n      getAgentIslandService()?.claimRestoredQuestionFollowUp(sessionId, clientId, (other) => inputCoordinator.hasKnownClientId(sessionId, other),\n        (opts as { restoredQuestion?: unknown } | undefined)?.restoredQuestion === true,\n        (requestId, exclude) => inputCoordinator.hasKnownFollowUp(sessionId, requestId, exclude));");
    expect(source).toContain('getAgentIslandService()?.setQueuedFollowUpChecker((sessionId, requestId) =>\n    inputCoordinator.hasKnownFollowUp(sessionId, requestId),\n  );');
    expect(source).toContain('getAgentIslandService()?.settleRestoredQuestionFollowUp(sessionId, clientId, (other) => inputCoordinator.hasKnownClientId(sessionId, other));');
  });

  it('gives owners the restored card ids in the task detail read and every projection push, and records card ids at quit', () => {
    const source = readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const handler = source.slice(source.indexOf('ipcMain.handle(MAKER_INVOKE.INPUT_GET_PROJECTION'), source.indexOf('MAKER_INVOKE.INPUT_ENQUEUE,'));
    expect(handler.indexOf('refreshRestoredQuestions(sid)')).toBeLessThan(handler.indexOf('...restoredQuestionProjection(sid),'));
    expect(handler.indexOf('if (summaryOnly) {')).toBeGreaterThan(handler.indexOf('refreshRestoredQuestions(sid)'));
    expect(source).toContain('broadcastToAllWindows(MAKER_PUSH.INPUT_PROJECTION, { ...projection, ...restoredQuestionProjection(projection.sessionId) });');
    expect(source).toContain('setRestoredQuestionsNotifier((sessionId) => {');
    expect(source).toContain('}, pendingAsyncQuestionPersistId));');
    const redact = readFileSync(new URL('../../device-link/sharedTaskMessageOrigin.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(redact).toContain("delete next.restoredQuestionClientIds;");
  });
});
