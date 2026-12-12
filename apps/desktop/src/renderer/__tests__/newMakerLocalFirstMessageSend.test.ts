import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const source = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'NewMakerDraftRoute.tsx'),
  'utf8',
);

const pendingSource = readFileSync(
  resolve(__dirname, '..', 'state', 'pendingFirstMessage.ts'),
  'utf8',
);

const sessionViewSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSessionView.tsx'),
  'utf8',
);

describe('NewMakerDraftRoute local first-message send', () => {
  const localFence = source.indexOf(
    'if (!sendWorkingDir) {',
    source.indexOf('const handOffDraftToSession = () => {'),
  );
  const sendMessage = source.indexOf('const sendFirstMessage = () => makerChatStore.sendMessage(', localFence);
  const startSend = source.indexOf(
    'const sendPromise = newTaskTeam ? deliverRecoverableHandoff(newSession.id, sendFirstMessage) : sendFirstMessage();',
    sendMessage,
  );

  it('starts the ordinary local first send before navigating from the draft route', () => {
    const navigate = source.indexOf('navigateToSession();', startSend);

    expect(localFence).toBeGreaterThan(-1);
    expect(sendMessage).toBeGreaterThan(localFence);
    expect(startSend).toBeGreaterThan(sendMessage);
    expect(navigate).toBeGreaterThan(startSend);
    expect(source.slice(startSend, navigate)).toContain('if (!navigatedWithTeam)');
  });

  it('seeds remoteHostId into chat store before the draft-route first send', () => {
    const seed = source.indexOf(
      'makerChatStore.setSessionRuntime(newSession.id, {',
      source.indexOf("workspaceKind: workingDir ? 'project' : 'dialogue'"),
    );
    const seedBlock = source.slice(seed, source.indexOf('});', seed) + 3);

    expect(seed).toBeGreaterThan(-1);
    expect(seed).toBeLessThan(localFence);
    expect(seedBlock).toContain('remoteHostId: workingDir ? (effectiveRemoteHostId ?? null) : null');
  });

  it('does not register a memory-only pending payload for ordinary local text', () => {
    const slashHandoff = source.indexOf('if (needsSlashHandoff) {', localFence);
    const pendingBeforeSend = source.indexOf('setPending(newSession.id', localFence);
    const pendingAfterSend = source.indexOf('setPending(newSession.id', sendMessage);
    expect(source).toContain('setPending(remoteSessionId, {');
    expect(slashHandoff).toBeGreaterThan(localFence);
    expect(pendingBeforeSend).toBeGreaterThan(slashHandoff);
    expect(pendingBeforeSend).toBeLessThan(sendMessage);
    expect(pendingSource).toContain('export function setPending(');
    expect(pendingSource).toContain('export function consumePending(');
    expect(pendingAfterSend).toBe(-1);
  });

  it('restores a rejected or thrown first send onto the created task without clobbering newer input', () => {
    const localSend = source.indexOf('const sendWorkingDir = workingDir ?? newSession.workingDir;');
    const restore = source.indexOf('const restoreFirstMessageDraft = () => {', localSend);
    const fifoRestore = source.indexOf('restoreRemoteOptimisticDraft(newSession.id, {', restore);
    const saveDraft = source.indexOf('saveComposerDraft(newSession.id, {', restore);
    const catchRestore = source.indexOf(
      'restoreFirstMessageDraft();',
      source.indexOf("log.error('[draft send]', err);", localFence),
    );
    const falseRestore = source.indexOf(
      'restoreFirstMessageDraft();',
      source.indexOf('} else {', source.indexOf('(accepted) => {', localFence)),
    );

    expect(restore).toBeGreaterThan(localSend);
    expect(fifoRestore).toBeGreaterThan(restore);
    expect(fifoRestore).toBeLessThan(catchRestore);
    expect(saveDraft).toBe(-1);
    expect(source.slice(localSend, fifoRestore)).toContain(
      'const preNavDraftDoc = opts?.recoveryDraftDoc ?? preNavDraft?.text ?? null;',
    );
    expect(source.slice(fifoRestore, catchRestore)).toContain(
      'text: preNavDraftDoc ?? plainTextToTiptapDoc(builtInSkillIntent ? builtInSkillDraftMessage : message)',
    );
    expect(source.slice(localSend, fifoRestore)).toContain(
      'rewriteBrowserCommentsFromRehomedFiles(',
    );
    expect(source.slice(fifoRestore, catchRestore)).toContain(
      'excludeCommentScreenshots(rehydratedFiles, preNavBrowserComments)',
    );
    expect(source.slice(fifoRestore, catchRestore)).toContain(
      'browserComments: preNavBrowserComments',
    );
    expect(source.slice(fifoRestore, catchRestore)).not.toContain('browserComments: []');
    expect(catchRestore).toBeGreaterThan(fifoRestore);
    expect(falseRestore).toBeGreaterThan(fifoRestore);
    expect(falseRestore).not.toBe(catchRestore);
  });

  it('hands slash-looking first messages to SessionView instead of copying desktop dispatch', () => {
    const classification = source.lastIndexOf('const needsSlashHandoff = ', localFence);
    const optimisticBranch = source.indexOf('&& !needsSlashHandoff) {', classification);
    const optimisticPreview = source.indexOf('sessionsStore.setCreationPreview(', optimisticBranch);
    const handoffBranch = source.indexOf('if (needsSlashHandoff) {', localFence);
    const handoffEnd = source.indexOf('\n            }', handoffBranch);
    const pendingHandoff = source.indexOf('setPending(newSession.id, {', handoffBranch);
    const navigate = source.indexOf('navigateToSession();', pendingHandoff);
    const reviewStart = source.indexOf('window.electronAPI.maker.startReview({', classification);

    expect(classification).toBeGreaterThan(-1);
    expect(optimisticBranch).toBeGreaterThan(classification);
    expect(optimisticPreview).toBeGreaterThan(optimisticBranch);
    expect(optimisticPreview).toBeLessThan(localFence);
    expect(handoffBranch).toBeGreaterThan(localFence);
    expect(pendingHandoff).toBeGreaterThan(handoffBranch);
    expect(navigate).toBeGreaterThan(pendingHandoff);
    expect(navigate).toBeLessThan(handoffEnd);
    expect(handoffEnd).toBeLessThan(sendMessage);
    expect(reviewStart).toBe(-1);
    const classificationSource = source.slice(classification, optimisticBranch);
    expect(classificationSource).toContain('.test(message)');
    expect(classificationSource).toContain("capabilityAgentKind === 'pi' && !!leadingSlashInvocation(message)");
    const guard = sessionViewSource.indexOf('const pendingConsumedRef = useSessionConsumedGuard(sessionId);');
    const check = sessionViewSource.indexOf('if (pendingConsumedRef.current) return;');
    const consume = sessionViewSource.indexOf('const pending = consumePending(sessionId);');
    expect(guard).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(guard);
    expect(consume).toBeGreaterThan(check);
    expect(sessionViewSource.indexOf('pendingConsumedRef.current = true;', consume)).toBeGreaterThan(consume);
    expect(sessionViewSource).toContain('maybeDispatchDesktopSlashCommand');
    expect(sessionViewSource).toContain('leadingSlashInvocation(message)');
  });
});
