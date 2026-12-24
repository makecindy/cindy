import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

function readSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8').replace(/\r\n/g, '\n');
}

const SCREEN = 'app/sessions/[sessionId].tsx';

describe('mobile optimistic composer while session is not ready', () => {
  it('uses the shared unsent proof to cancel locally before requiring a remote receipt', () => {
    const source = readSource('src/session/usePendingSendActions.ts');
    const remove = source.slice(source.indexOf('const removeOutboxItem ='), source.indexOf('return { findDurableOutboxRecord'));
    expect(remove).toContain('const latest = findDurableOutboxRecord(clientId)');
    expect(remove).toContain('if (isDurableOutboxUnsent(latest))');
    expect(remove).toContain("cleanupOutcome: 'cancelled'");
    expect(remove).toContain('if (unconfirmed) {');
    expect(remove).toContain('await mobileDurableOutbox.discardUnconfirmed(latest)');
    expect(remove).toContain("const cancellation = { cancelRequested: true, state: 'confirming' } as const");
    expect(remove).toContain('await mobileDurableOutbox.update(latest, cancellation)');
    expect(remove).toContain("error.message !== 'OUTBOX_STALE_WRITE' || !isCurrentScreen()");
    expect(remove).toContain('await mobileDurableOutbox.update(current, cancellation)');
  });

  it('waits for committed draft ownership recovery before submitting the visible draft', () => {
    const source = readSource(SCREEN);
    const send = source.slice(source.indexOf('  async function send(options:'));
    expect(send.indexOf('if (!composerDraftHydrated) return;')).toBeGreaterThan(0);
    expect(send.indexOf('if (!composerDraftHydrated) return;')).toBeLessThan(send.indexOf('const documentAtSend ='));
    const recovery = source.match(/void reconcileMobileOutboxDrafts[^\n]*/)?.[0];
    expect(recovery).toBe("void reconcileMobileOutboxDrafts(sessionId, deviceId, t('session.screen.operationFailed')).then((recoveredSendAt) => Promise.all([");
  });

  it('keeps the composer out of the read-only slot while gating remote controls separately', () => {
    const source = readSource(SCREEN);

    expect(source).not.toContain('readOnlyReason: cacheSeededReason');
    expect(source).toContain('remoteUnavailableReason: composerRemoteUnavailableReason,');
    expect(source).toContain('describeRemoteComposerBlockingError(connectionError)');
    expect(source).toContain('const queueAvailabilityReason = cacheSeededReason\n    ?? pendingCreationReason');
    expect(source).toContain('readOnlyReason={queueAvailabilityReason}');
  });

  it('matches Desktop control behavior during a transient disconnect', () => {
    const source = readSource(SCREEN);
    const queueGateStart = source.indexOf('const queueAvailabilityReason =');
    const queueGateEnd = source.indexOf(';', queueGateStart);
    const queueGate = source.slice(queueGateStart, queueGateEnd);
    const stopStart = source.indexOf('const stopSession = () => {');
    const stopEnd = source.indexOf('\n  };', stopStart);
    const stop = source.slice(stopStart, stopEnd);
    const stopButtonStart = source.indexOf('const renderComposerStopButton = () => (');
    const stopButtonEnd = source.indexOf('\n  );', stopButtonStart);
    const stopButton = source.slice(stopButtonStart, stopButtonEnd);

    expect(source).toContain('const sessionSettingsLocked = isRemoteSessionMissing(currentSession);');
    expect(source).toContain("const remoteRealtimeControlsUnavailable = status !== 'online'");
    expect(source).toContain('const canUseRemoteSessionControls = canUseComposer\n    && !sessionSettingsLocked\n    && !remoteRealtimeControlsUnavailable;');
    expect(source).toContain('const [outboxTransportHold, setOutboxTransportHold] = useState<');
    expect(source).toContain(
      'const activeOutboxTransportError = connectionError === null\n'
      + '    ? heldOutboxTransportError\n'
      + '    : screenAutoRecoveringError;',
    );
    expect(source).toContain('error: string | null;');
    expect(source).toContain('const latchOutboxTransportHold = useCallback(');
    expect(source).toContain('const outboxRecoverySyncHeld = hasLatchedOutboxTransportHold');
    expect(source).toContain('autoRecoveringError: outboxRecoverySyncHeld || !companionEntry.ready,');
    expect(source).toContain('setOutboxTransportHold((current) => current?.deviceId === deviceId ? null : current);');
    expect(source).not.toContain('autoRecoveringError: isAutoRecoveringRemoteError(connectionError),');
    expect(queueGate).not.toContain('remoteUnavailableReason');
    expect(queueGate).not.toContain('outboxConnectionDispatchBlocked');
    expect(source).toContain("const remoteRealtimeControlsUnavailable = status !== 'online'");
    const dispatchPresenceStart = source.indexOf('const targetAvailableForDispatch =');
    const dispatchPresenceEnd = source.indexOf(';', dispatchPresenceStart);
    const dispatchPresence = source.slice(dispatchPresenceStart, dispatchPresenceEnd);
    expect(dispatchPresence).toContain('getPresenceAvailability(deviceId)');
    expect(dispatchPresence).not.toContain('lastPresenceSnapshot');
    expect(dispatchPresence).not.toContain('targetAvailableRef');
    expect(source).toContain('canStop: canStopComposer,');
    expect(source).toContain(
      'const composerStopDisabled = composerLayout.stop.disabled || !canUseRemoteSessionControls;',
    );
    expect(stopButton).toContain('disabled={composerStopDisabled}');
    expect(stop).toContain('if (remoteStopUnavailable) {');
    expect(stop).toContain("'[DEVICE_OFFLINE]'");
    expect(stop).toContain("'[NOT_CONNECTED]'");
    expect(stop).not.toContain('target device unavailable');
    expect(stop).not.toContain('relay reconnecting');
    const runtimePillStart = source.indexOf('function ComposerRuntimePill({');
    const runtimePillEnd = source.indexOf('\nfunction ComposerActivityStatus', runtimePillStart);
    const runtimePill = source.slice(runtimePillStart, runtimePillEnd);
    expect(runtimePill).toContain('disabled = false,');
    expect(runtimePill).toContain('disabled={disabled}');
  });

  it('publishes every transport-side presence availability transition to context consumers', () => {
    const source = readSource('src/device-link/DeviceLinkContext.tsx');
    const helperStart = source.indexOf('const publishPresenceAvailabilityMutation =');
    const helperEnd = source.indexOf('\n\n  const sendOpenLinkOnce', helperStart);
    const helper = source.slice(helperStart, helperEnd);

    expect(helper).toContain('const before = availabilityByDevice.get(deviceId) ?? null;');
    expect(helper).toContain('const after = availabilityByDevice.get(deviceId) ?? null;');
    expect(source).not.toContain('presenceAvailableByDeviceRef.current.set');
    expect(source).toContain('connectionEpochRef.current = ++nextDeviceLinkConnectionEpoch;');
    expect(source).toContain('setConnectionEpoch(connectionEpochRef.current);');
  });

  it('lets the app owner obtain authoritative parameters before dispatch, independently of the page', () => {
    const bridge = readSource('src/session/MobileOutboxBridge.tsx');
    expect(bridge).toContain('= createOutboxSessionAccess({');
    expect(bridge).toContain('hasCreationTask: (sessionId) => getNewSessionCreationTask(sessionId) !== null');
    expect(bridge).toContain('isCreationHeld: isDurableOutboxCreationHeld');
    expect(bridge).toContain('readSession: (record) => maker(record).getSession(record.item.sessionId)');
    expect(bridge).toContain('const session = prefetchedSession ?? await readSessionOnce(r)');
    expect(bridge).toContain("if (!session?.workingDir && r.creation?.draft.workspaceKind !== 'dialogue')");
    expect(bridge).toContain('}, [link.status, link.connectionEpoch, link.presenceVersion, link.getConnectionState])');
  });

  it('latches every connection recovery edge until authoritative sync succeeds', () => {
    const source = readSource(SCREEN);
    const latchStart = source.indexOf('const activeOutboxTransportError = connectionError === null');
    const latchEnd = source.indexOf("const remoteRealtimeControlsUnavailable = status !== 'online'", latchStart);
    expect(latchStart).toBeGreaterThan(-1);
    expect(latchEnd).toBeGreaterThan(latchStart);
    const latch = source.slice(latchStart, latchEnd);
    const syncStart = source.indexOf('const syncSession = useCallback(async');
    const syncCatchStart = source.indexOf('    } catch (err) {', syncStart);
    const syncCatchEnd = source.indexOf('    } finally {', syncCatchStart);
    const syncCatch = source.slice(syncCatchStart, syncCatchEnd);
    const epochEffectStart = source.indexOf("if (status !== 'online') return;", syncCatchEnd);
    const epochEffect = source.slice(epochEffectStart, source.indexOf('\n  },', epochEffectStart));
    const presenceEffectStart = source.indexOf(
      'const sameDevice = targetAvailableDeviceRef.current === deviceId',
      epochEffectStart,
    );
    const presenceEffect = source.slice(
      presenceEffectStart,
      source.indexOf('\n  },', presenceEffectStart),
    );
    const syncIdentityStart = source.indexOf('const remoteSyncContextKey = JSON.stringify([');
    const syncIdentity = source.slice(syncIdentityStart, source.indexOf(']);', syncIdentityStart));

    expect(latch).toContain('useLayoutEffect(() => {');
    expect(latch).toContain("status !== 'online'");
    expect(latch).toContain('targetAvailableForDispatch === false');
    expect(latch).toContain('|| isDeviceUnresponsive');
    expect(latch).toContain('|| screenAutoRecoveringError !== null');
    expect(latch).toContain('latchOutboxTransportHold(screenAutoRecoveringError);');
    expect(latch).toContain('syncedConnectionEpochRef.current !== connectionEpoch');
    expect(latch).toContain('targetAvailableRef.current !== true');
    expect(syncIdentity).toMatch(
      /deviceId[\s\S]*sessionId[\s\S]*connectionEpoch[\s\S]*status[\s\S]*targetAvailableForDispatch[\s\S]*isDeviceUnresponsive/,
    );
    expect(source).toContain('(run) => syncSession(run),\n    remoteSyncContextKey,');
    expect(epochEffect.indexOf('latchOutboxTransportHold(null);'))
      .toBeLessThan(epochEffect.indexOf('void load();'));
    expect(presenceEffect.indexOf('latchOutboxTransportHold(null);'))
      .toBeLessThan(presenceEffect.indexOf('void load();'));
    expect(presenceEffect).toContain('wasAvailable !== true');
    expect(presenceEffect).toContain('if (sameDevice) void load();');
    expect(source).not.toContain('lastPresenceSnapshot');
    expect((source.match(
      /setOutboxTransportHold\(\(current\) => current\?\.deviceId === deviceId \? null : current\);/g,
    ) ?? [])).toHaveLength(1);
    expect(syncCatch).toContain('latchOutboxTransportHold(formatted);');
    expect(syncCatch).not.toContain('if (isAutoRecoveringRemoteError(err))');
    expect(syncCatch).not.toContain('setOutboxTransportHold(');
    expect(syncCatch).not.toContain('? null : current');
  });

  it('routes ordinary online and offline messages through durable acceptance before clearing the composer', () => {
    const source = readSource(SCREEN);
    expect(source).toContain('const useDurableOutbox = outboxEligible && !earlyLocalCommand && !earlyDesktopCommand && !legacyPlanRequiresLiveDispatch');
    expect(source).toContain('if (!dispatchBlockedAtSend && !currentSession.workingDir) {');
    const branch = source.slice(source.indexOf('if (useLocalOutbox) {'));
    expect(branch.indexOf('await mobileDurableOutbox.add(record)')).toBeLessThan(branch.indexOf('applyComposerDocument(documentAfterOptimisticClear)'));
  });

  it('keeps legacy Plan out of deferred delivery without affecting the modern Plan path', () => {
    const source = readSource(SCREEN);
    const guardStart = source.indexOf('const legacyPlanRequiresLiveDispatch =');
    const optimisticClearStart = source.indexOf('applyComposerDocument(documentAfterOptimisticClear);');
    const outboxStart = source.indexOf('if (useLocalOutbox) {', guardStart);
    const guard = source.slice(guardStart, outboxStart);

    expect(guardStart).toBeGreaterThan(-1);
    expect(optimisticClearStart).toBeGreaterThan(-1);
    expect(guardStart).toBeLessThan(optimisticClearStart);
    expect(guard).toContain("runtimeOptions?.planModeSupported !== true");
    expect(guard).toContain('const useLocalOutbox = useDurableOutbox;');
    expect(guard).toContain('dispatchBlockedAtSend || outboxRef.current.length > 0');
    expect(guard).not.toContain("setError(t('session.menu.aiRenameOffline'));");
    expect(source).toContain(
      'const recovery = recoverOutboxItemsToComposerDraft([capturedDraftRecoveryItem()], {',
    );
    expect(source).toContain('applyComposerDocument(recovery.document);');
    expect((source.match(/restoreDirectSendDraftAfterFailure\(\)/g) ?? [])).toHaveLength(4);
    expect(source).not.toContain('shouldWaitForOutboxEnqueueRecovery');
    expect(source).toContain('maker.setPlanMode(sessionId, next)');
    expect(source).not.toContain('restoreOnly');
    expect(source).not.toContain('legacyPlanRecovery');
    expect(source).not.toContain('legacyPlanRestore');
  });

  it('preserves a new-session legacy Plan draft until live dispatch is available', () => {
    const source = readSource('app/sessions/new.tsx');

    expect(source).toContain('!planModeCapability');
    expect(source).toContain("draft.permissionMode === 'plan'");
    expect(source).toContain("deviceLinkStatus !== 'online'");
    expect(source).toContain('getPresenceAvailability(selectedDeviceId) === false');
    expect(source).toContain("setError(t('session.menu.aiRenameOffline'));");
  });

  it('keeps uncertain enqueue ownership in the persistent app ledger', () => {
    const source = readSource(SCREEN);
    const bridge = readSource('src/session/MobileOutboxBridge.tsx');
    const delivery = readSource('src/session/durableOutboxDelivery.ts');
    expect(source).not.toContain('const dispatchOutboxItem =');
    expect(bridge).toContain('invoke: invokeOwned(r, options),');
    const sendingFence = delivery.search(/await update\(\{\s*\.\.\.preparation,\s*state: ["']sending["'],\s*enqueueStarted: true,\s*error: undefined/);
    expect(sendingFence).toBeGreaterThan(-1);
    expect(delivery.indexOf('deps.enqueue(record')).toBeGreaterThan(sendingFence);
    expect(delivery).toContain('record.retrySafe && projection.inputDeliveryVersion === 1');
    expect(delivery).not.toContain('createOutboxClientId');
  });

  it('keeps retrying authoritative recovery syncs with bounded backoff', () => {
    const source = readSource(SCREEN);
    const retryStart = source.indexOf('const shouldAutoRetryConnectionSync =');
    const retryEnd = source.indexOf('const hasPendingRefresh = useSyncExternalStore(', retryStart);
    expect(retryStart).toBeGreaterThan(-1);
    expect(retryEnd).toBeGreaterThan(retryStart);
    const retry = source.slice(retryStart, retryEnd);
    const syncCatchStart = source.indexOf('    } catch (err) {', source.indexOf('const syncSession ='));
    const syncCatchEnd = source.indexOf('    } finally {', syncCatchStart);
    const syncCatch = source.slice(syncCatchStart, syncCatchEnd);

    expect(source).toContain("useRef<{ identity: string; attempt: number } | null>(null)");
    expect(retry).toContain('isAutoRecoveringRemoteError(connectionRecoveryError)');
    expect(retry).toContain('const retryIdentity = `${deviceId}:${sessionId}:${connectionEpoch}`;');
    expect(retry).not.toContain('${connectionRecoveryError}');
    expect(retry).toContain('attempt: retryState.attempt + 1,');
    expect(retry).toContain('connectionRecoverySyncRetryDelayMs(retryState.attempt)');
    expect(retry).toContain('return () => clearTimeout(timer);');
    expect(retry).toContain('targetAvailableForDispatch === false');
    expect(retry).toContain('|| isDeviceUnresponsive');
    expect(syncCatch).toContain('latchOutboxTransportHold(formatted);');
    expect(syncCatch).not.toContain('? null : current');
    expect(source).toContain('error={bannerError}');
    expect(source).toContain('const bannerError = connectionRecoveryError ?? historyError;');
    expect(source).toContain('requestErrorAutoRecovering={bannerRetriesHistory ? false : undefined}');
  });

  it('separates the interrupted metadata fence from the full read-ack sync gate', () => {
    const source = readSource(SCREEN);
    const metadataReadStart = source.indexOf('const fetchSessionMetadata = () => {');
    const metadataReadEnd = source.indexOf('const storedMessagesAtStart =', metadataReadStart);
    expect(metadataReadStart).toBeGreaterThan(-1);
    expect(metadataReadEnd).toBeGreaterThan(metadataReadStart);
    const metadataRead = source.slice(metadataReadStart, metadataReadEnd);

    expect(source).toContain('const [sessionMetadataSyncedKey, setSessionMetadataSyncedKey]');
    expect(metadataRead).toContain('const modelReadFence = sessionMetaWriteGuard.captureSnapshot(sessionId, SESSION_MODEL_SELECTION_FIELDS);');
    expect(metadataRead).toContain('return runConnectionScopedSessionMetadataRead(');
    expect(metadataRead).toContain('setSessionMetadataSyncedKey(`${sessionId}:${readAckEpochAtStart}`);');
    expect(source).toContain(
      'sessionMetadataSyncedForConnection: sessionMetadataSyncedKey === `${sessionId}:${connectionEpoch}`',
    );
    expect(source).toContain('setReadAckSyncedKey(`${sessionId}:${readAckEpochAtStart}`);');
  });

  it('fences every pre-outbox await against an in-place session switch', () => {
    const source = readSource(SCREEN);

    expect(source).toContain('const recoverCapturedDraftForScopeExit = () => {');
    expect(source).toContain('restoreRecoverableItemsToDraft(sessionId, [capturedDraftRecoveryItem()]);');
    expect(source).toContain('? await hydrateComposerMessageReferenceBodies(documentAtSend, resolvePastedSessionLinkLabel)');
    expect(source).toContain('if (!sendScopeStillAlive()) {\n      recoverCapturedDraftForScopeExit();');
    expect(source).toContain('await waitForPastePlaceholdersSettled();\n          if (!sendScopeStillAlive()) {');
    expect(source).toContain('const { failedCount } = independent ? { failedCount: 0 } : await waitForPendingUploads();\n      if (!sendScopeStillAlive()) {');
    expect(source).toContain('if (!sendScopeStillAlive() || !isMobileAuthOwnerCurrent(ownerAtSend)) return;');
  });

  it('persists the creation head before allowing follow-ups, preserving message identities on failure', () => {
    const creation = readSource('app/sessions/new.tsx');
    const pipeline = readSource('src/session/newSessionCreation.ts');
    expect(creation.indexOf('await mobileDurableOutbox.add(firstRecord)')).toBeLessThan(creation.indexOf('startNewSessionCreation({'));
    expect(creation).toContain('firstMessageClientId,');
    expect(pipeline).toContain('const firstMessageClientId = params.firstMessageClientId ?? createUuid()');
    const handoff = pipeline.slice(pipeline.indexOf('if (params.transport.handoffFirstMessage) {'), pipeline.indexOf('let queued = queuedDraft'));
    expect(handoff.indexOf('await params.transport.handoffFirstMessage(queuedDraft)')).toBeLessThan(handoff.indexOf('finishTask(task)'));
    expect(handoff).not.toContain('input.enqueue');
  });

  it('copies attachment bytes before committing the ownership handoff', () => {
    const source = readSource(SCREEN);
    const handoffStart = source.indexOf('const handoff = requiresAttachmentHandoff ? await beginOutboxAttachmentHandoff() : null;');
    expect(handoffStart).toBeGreaterThan(-1);
    const branch = source.slice(handoffStart);
    expect(branch).toContain('const pendingSources = handoff ? await handoff.prepare() : [];');
    expect(branch).toContain('const readyAttachments = independent ? [] : [...attachmentsRef.current];');
    const commit = 'await mobileDurableOutbox.add(saved, () => handoff.release(true, {';
    for (const step of ['await handoff.prepare()', 'await retainOutboxFile', commit]) {
      expect(branch.indexOf(step)).toBeGreaterThan(-1);
    }
    expect(branch.indexOf('await handoff.prepare()')).toBeLessThan(branch.indexOf('await retainOutboxFile'));
    expect(branch.indexOf('await retainOutboxFile')).toBeLessThan(branch.indexOf(commit));
    expect(branch).toContain('handoff?.release(committed)');
  });

  it.each([
    ['keeps a pending picker warning alone', 'memory', '', '', false, false],
    ['carries the in-memory text and unsent attachments', 'memory', 'live note', 'live note', true, false],
    ['carries durable attachments without storing the same text again', 'durable', 'saved note', '', true, false],
    ['leaves the incoming device tray untouched after a concurrent switch', 'durable', 'saved note', '', true, true],
  ] as const)('returns a failed creation to edit: %s', async (
    _case, readyForEdit, draft, forwardedText, hasFile, switchDevice,
  ) => {
    const source = readSource(SCREEN);
    const backToEditStart = source.indexOf("useFailedCreationReturnToEdit({");
    const backToEditEnd = source.indexOf("const prevCreationStatusRef", backToEditStart);
    const branch = source.slice(backToEditStart, backToEditEnd);
    expect(branch).toContain("takeOutboxForSession(sessionId, 'cancel')");
    expect(branch).toContain('useFailedCreationReturnToEdit({');
    expect(branch).not.toContain('Alert.alert');
    expect(branch).toContain('stashDraft: prepared => {');
    const recovery = readSource('src/session/returnNewSessionToEdit.ts');
    const stash = recovery.indexOf('stashDraft(prepared);');
    expect(stash).toBeGreaterThanOrEqual(0);
    expect(recovery).toContain('editSessionId: sessionId');
    expect(recovery).not.toContain('dismissNewSessionCreation(sessionId, { removeSyntheticRow: true })');
    const creation = readSource('src/session/newSessionCreation.ts');
    const claim = creation.slice(creation.indexOf('export function drainStashedNewSessionDraft'));
    expect(claim).toContain('dismissNewSessionCreation(sessionId, { removeSyntheticRow: true })');
    expect(branch).toContain('outboxItemDraftText');
    expect(branch).toContain('discardRecoveredAttachments(dropped);');
    expect(branch).toContain('const unrecoveredCount = dropped.length + cancelledUploadCount;');
    expect(branch).toContain("notice: unrecoveredCount > 0");

    const ast = ts.createSourceFile(SCREEN, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let beforeNavigate: ts.Expression | undefined;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useFailedCreationReturnToEdit') {
        const options = node.arguments[0] as ts.ObjectLiteralExpression;
        beforeNavigate = options.properties.find((p): p is ts.PropertyAssignment =>
          ts.isPropertyAssignment(p) && p.name.getText(ast) === 'beforeNavigate')?.initializer;
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    expect(beforeNavigate).toBeDefined();
    const file = { id: 'picked', kind: 'image', name: 'picked.png', path: 'cindy-oss-attach://picked', size: 3 };
    const attachments = hasFile ? [file] : [];
    const incoming = { ...file, id: 'incoming' };
    const dropped = hasFile ? [file] : [];
    let finishSave: ((droppedFiles: typeof dropped) => void) | undefined;
    const save = vi.fn(() => new Promise<typeof dropped>(resolveSave => { finishSave = resolveSave; }));
    const warning = vi.fn();
    const deviceIdRef = { current: 'mac' };
    const context = {
      getMobileAuthOwner: () => 'owner', isMobileAuthOwnerCurrent: () => true,
      outboxSessionAliveRef: { current: 'task' }, sessionId: 'task', deviceId: 'mac',
      deviceIdRef, creationTask: { readyForEdit }, hasAttachmentInput: () => true,
      t: (key: string) => key, attachmentError: null, setAttachmentError: warning,
      discardAllPendingUploadsForScopeChange: vi.fn(), draftRef: { current: draft },
      attachmentsRef: { current: attachments }, appendNewSessionEditComposer: save,
      getUploadedSource: vi.fn(),
      releaseUploadedSources: vi.fn(), setAttachments: vi.fn(), replaceComposerDraft: vi.fn(),
      discardRecoveredAttachments: vi.fn(),
    };
    const code = ts.transpileModule(`const callback = ${beforeNavigate!.getText(ast)};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const returning = new Function(...Object.keys(context), `${code}; return callback();`)(...Object.values(context));
    expect(save).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith('task', 'mac', {
      text: forwardedText, attachments, notice: 'session.screen.pendingAttachmentsNotCarriedBack',
      getUploadedSource: context.getUploadedSource,
    });
    expect(warning).toHaveBeenCalledWith('session.screen.pendingAttachmentsNotCarriedBack');
    expect(context.discardAllPendingUploadsForScopeChange).toHaveBeenCalledOnce();
    expect(context.setAttachments).not.toHaveBeenCalled();
    if (switchDevice) {
      deviceIdRef.current = 'windows';
      context.attachmentsRef.current = [incoming];
    }
    finishSave!(dropped);
    await returning;
    if (switchDevice) {
      expect(context.attachmentsRef.current).toEqual([incoming]);
      expect(context.setAttachments).not.toHaveBeenCalled();
      expect(context.releaseUploadedSources).not.toHaveBeenCalled();
      expect(context.replaceComposerDraft).not.toHaveBeenCalled();
      expect(context.discardRecoveredAttachments).not.toHaveBeenCalled();
    } else {
      expect(context.attachmentsRef.current).toEqual([]);
      expect(context.setAttachments).toHaveBeenCalledWith([]);
      expect(context.releaseUploadedSources).toHaveBeenCalledWith(attachments.map(item => item.id));
      expect(context.discardRecoveredAttachments).toHaveBeenCalledWith(dropped);
      if (forwardedText) expect(context.replaceComposerDraft).toHaveBeenCalledWith('');
      else expect(context.replaceComposerDraft).not.toHaveBeenCalled();
    }
  });

  it('never silently drops recovered attachments, and never discards live tray ones', () => {
    const source = readSource(SCREEN);
    const fnStart = source.indexOf('const adoptRecoveredAttachments = (');
    const fnEnd = source.indexOf('\n  };', fnStart);
    const fn = source.slice(fnStart, fnEnd);
    expect(fn).toContain('mergeAttachmentsWithinLimit(attachmentsRef.current, firstMessageAttachments)');
    expect(fn).toContain('mergeAttachmentsWithinLimit(withFirst.merged, followUpAttachments)');
    expect(fn).toContain('const dropped = [...withFirst.dropped, ...withFollowUps.dropped];');
    expect(fn).toContain('discardRecoveredAttachments(dropped);');
    expect(fn).toContain("setAttachmentError(t('session.screen.attachmentsNotCarriedBack'");
    expect(source).not.toContain('if (merged.length >= MOBILE_MAX_ATTACHMENTS) break;');
  });

  it('keeps every input of the settling derivation visible to its memo', () => {
    const screen = readSource(SCREEN);
    expect(screen).toContain('const [settlingBaselineState, setSettlingBaseline] = useState<{');
    expect(screen).toContain('const [locallyRemovedQueueClientIds, setLocallyRemovedQueueClientIds]');
    expect(screen).not.toContain('prevPendingQueueRef');
    expect(screen).not.toContain('locallyRemovedQueueClientIdsRef');
    const excludedStart = screen.indexOf('const inputsThatDidNotDispatch = useMemo(');
    const excludedEnd = screen.indexOf('\n  useLayoutEffect(() => {', excludedStart);
    expect(excludedStart).toBeGreaterThan(-1);
    expect(excludedEnd).toBeGreaterThan(excludedStart);
    const excluded = screen.slice(excludedStart, excludedEnd);
    const excludedDeps = excluded.slice(excluded.indexOf(']), [') + 3);
    expect(excluded).toContain('...locallyRemovedQueueClientIds,');
    expect(excluded).toContain('...(inputProjection.withdrawnQueueClientIds ?? []),');
    expect(excluded).toContain('...(inputProjection.unsentInputs ?? []).map(({ item }) => item.clientId),');
    for (const dep of ['locallyRemovedQueueClientIds', 'inputProjection.withdrawnQueueClientIds', 'inputProjection.unsentInputs']) {
      expect(excludedDeps).toContain(dep);
    }
    const memoStart = screen.indexOf('const derivedSettlingItems = useMemo(');
    const memoEnd = screen.indexOf('\n  );', memoStart);
    const memo = screen.slice(memoStart, memoEnd);
    expect(memo).toContain('previous: settlingBaseline.queue,');
    expect(memo).toContain('locallyRemovedClientIds: inputsThatDidNotDispatch,');
    const deps = memo.slice(memo.indexOf('}),') + 3);
    expect(memo).toContain('hiddenClientIds: confirmedUserClientIds,');
    for (const dep of ['settlingBaseline', 'inputsThatDidNotDispatch', 'confirmedUserClientIds']) {
      expect(deps).toContain(dep);
    }
    expect(screen).toContain('settlingBaseline.queue === inputProjection.pendingQueue');
    expect(screen).toContain('() => new Set([...confirmedUserClientIds, ...inputsThatDidNotDispatch]),');
    expect(screen).toContain('const next = current.filter((item) => !settledClientIds.has(item.clientId));');
    expect(screen).toContain('settlingQueueItems.filter((item) => !settledClientIds.has(item.clientId)),');
  });

  it('never renders the previous session\'s settling bubbles after an in-place switch', () => {
    const screen = readSource(SCREEN);
    expect(screen).toContain('const [settlingState, setSettlingState] = useState<{\n    sessionId: string;');
    expect(screen).toContain('const [settlingBaselineState, setSettlingBaseline] = useState<{\n    sessionId: string;');
    expect(screen).toContain('const settlingQueueItems = settlingState.sessionId === sessionId ? settlingState.items : EMPTY_SETTLING_ITEMS;');
    expect(screen).toContain('const settlingBaseline = settlingBaselineState.sessionId === sessionId\n    ? settlingBaselineState\n    : EMPTY_SETTLING_BASELINE;');
    expect(screen).toContain('const base = current.sessionId === sessionId ? current.items : EMPTY_SETTLING_ITEMS;');
    expect(screen).toContain('const EMPTY_SETTLING_ITEMS: readonly QueuedRemoteMessage[] = [];');
    const writerDeps = screen.split('setSettlingQueueItems,').length - 1;
    expect(writerDeps).toBeGreaterThanOrEqual(3);
  });

  it('locks the agent-switch writer, not just the runControlAction callers', () => {
    const screen = readSource(SCREEN);
    const fnStart = screen.indexOf('const writeSessionAgentSwitchIntent = useCallback(async (');
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = screen.indexOf('const prePlanPermissionModeRef = useRef<string | null>(null);', fnStart);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const fn = screen.slice(fnStart, fnEnd);
    expect(fn).toContain('if (!canUseRemoteSessionControls) return false;');
    expect(fn).toContain('outboxConnectionDispatchBlocked,');
    expect(fn).toContain('canUseRemoteSessionControls,');
  });

  it('binds sticky/locked derived state to the thing it belongs to', () => {
    const screen = readSource(SCREEN);
    expect(screen).toContain('const showComposerActivity = composerActivitySignal || streamingSticky === sessionId;');

    const bubble = readSource('src/session/PendingSendBubble.tsx');
    expect(bubble).toContain('const identity = thumb.uri ?? thumb.ossRef ?? thumb.key;');
    expect(bubble).toContain('shownRef.current?.identity === identity && !failedUris.includes(shownRef.current.uri)');
    expect(bubble).toContain('remoteState?.identity === identity && !failedUris.includes(remoteState.uri)');
  });

  it('routes every remote-session-dependent entry through one judgement', () => {
    const source = readSource(SCREEN);

    expect(source).toContain('function isRemoteSessionMissing(row: RemoteSession | null | undefined): boolean {');
    expect(source).toContain('return !row || row.pendingLocalCreation === true;');
    expect(source).toContain('const sessionSettingsLocked = isRemoteSessionMissing(currentSession);');
    expect(source).toContain('disabled={controlBusy || !canUseRemoteSessionControls}');
    expect(source).toContain('if (!canUseRemoteSessionControls) return false;\n    setControlBusy(true);');
    expect(source).toContain('outboxConnectionBlockedNow() || isRemoteSessionMissing(row)');
    expect(source).not.toContain('const sessionSettingsLocked = currentSession?.pendingLocalCreation === true;');
  });

  it('blocks remote-backed slash commands before the draft is consumed', () => {
    const source = readSource(SCREEN);
    const gate = source.indexOf('commandNeedsRemoteSession(earlyLocalCommand, earlyDesktopCommand)');
    expect(gate).toBeGreaterThan(-1);
    const clear = source.indexOf('applyComposerDocument(documentAfterOptimisticClear);');
    expect(clear).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(clear);
    const branch = source.slice(gate, clear);
    expect(branch).toContain('isRemoteSessionMissing(readSessionRowNow())');
    expect(branch).toContain('sendInFlightRef.current = false;');
    expect(branch).toContain('setSending(false);');

    const screen = ts.createSourceFile(SCREEN, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let guard: ts.IfStatement | undefined;
    const visit = (node: ts.Node) => {
      if (ts.isIfStatement(node) && node.expression.getText(screen).includes('commandNeedsRemoteSession(')) guard = node;
      ts.forEachChild(node, visit);
    };
    visit(screen);
    expect(guard).toBeDefined();
    const run = new Function('args', `
      const { missing, companionEntry, connectionDispatchBlockedAtSend, setError, setSending, sendInFlightRef, consume } = args;
      const earlyLocalCommand = {}, earlyDesktopCommand = null;
      const commandNeedsRemoteSession = () => true;
      const readSessionRowNow = () => missing ? null : { id: 'existing' };
      const isRemoteSessionMissing = row => row === null;
      const t = key => key;
      ${guard!.getText(screen)}
      consume();
    `);
    for (const [missing, ready, blocked] of [[true, true, false], [false, false, false], [false, true, true], [false, true, false]]) {
      const setError = vi.fn(), setSending = vi.fn(), consume = vi.fn();
      const sendInFlightRef = { current: true };
      run({ missing, companionEntry: { ready }, connectionDispatchBlockedAtSend: blocked,
        setError, setSending, sendInFlightRef, consume });
      if (missing || !ready || blocked) {
        expect(setError).toHaveBeenCalledExactlyOnceWith(missing
          ? 'session.screen.commandWaitsForSession' : 'session.screen.sessionNotSyncedRetry');
        expect(consume).not.toHaveBeenCalled();
        expect(sendInFlightRef.current).toBe(false);
        expect(setSending).toHaveBeenCalledExactlyOnceWith(false);
      } else {
        expect(setError).not.toHaveBeenCalled();
        expect(consume).toHaveBeenCalledOnce();
      }
    }
  });
});
