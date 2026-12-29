import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8').replace(/\r\n/g, '\n');
}

describe('new task remote Agent wiring', () => {
  it('lists remote and shared providers and creates the task with the Agent there', () => {
    const source = readSource('app/sessions/new.tsx');
    expect(source).toContain('const { catalogs: remoteAgentCatalogs, settled: remoteAgentCatalogsSettled } = useRemoteAgentCatalogsWithStatus({');
    expect(source).toContain('...(remoteAgentSupported && (!collabDraft || workerAgentLocationSupported)');
    expect(source).toContain('catalogs: remoteAgentCatalogs,\n                selectedDeviceId: remoteAgentPick?.deviceId ?? null,');
    expect(source).toContain('hostDeviceId: selectedDeviceId,');
    expect(source).toContain('&& (remoteAgentPick === null || workerAgentLocationSupported);');
    expect(source).toContain('&& capabilities?.supportsOrcaWorkerAgentDevice === true;');
    const select = source.slice(source.indexOf('const selectUnifiedModel = useCallback'), source.indexOf('const selectFlatModel'));
    expect(select).toContain('const remoteDeviceId = source?.deviceId ?? null;');
    expect(select).toContain('setRemoteAgentChoice({');
    expect(select).toContain('setRemoteAgentChoice(null);');
    expect(source.split('applyRemoteAgentPick(draft, remoteAgentPick)')).toHaveLength(3);
    const remoteSourceGuard = 'const runGuard = () => (effectiveDraft.agentDeviceId || effectiveDraft.pluginEngine';
    expect(source).toContain(remoteSourceGuard + ' || resolveModelRoute) ? Promise.resolve({');
    expect(source).toContain(remoteSourceGuard + ') ? Promise.resolve({');
    expect(source).toContain('confirmUnauthenticated: routedDraft.agentDeviceId || routedDraft.pluginEngine');
    expect(source).toContain('confirmUnauthenticated: effectiveDraft.agentDeviceId');
    expect(source).toContain("agentAuthVerdict === 'unauthenticated' || remoteAgentPick");
    expect(source).toMatch(/restoreNewSessionDraft\(\s*\{\s*setRemoteAgentChoice,\s*setPluginEngineChoice,/);
  });
});

describe('session Agent switch UI wiring', () => {
  it('protects both model pickers until their optimistic settings writes settle', () => {
    const source = readSource('app/sessions/[sessionId].tsx');
    const routeControls = source.slice(source.indexOf('const runControlAction = useCallback'),
      source.indexOf('const writeSessionAgentSwitchIntent = useCallback'));
    expect(routeControls).toMatch(/if \(opts\?\.protectModelSelection\) \{\s*releaseModelWrite = sessionPendingWrites\.track\(sessionId, Object\.keys\(optimisticPatch\)\);/);
    expect(routeControls).toMatch(/finally \{\s*if \(releaseModelWrite\?\.\(\)\) \{/);
    for (const [picker, next] of [
      ['selectComposerModelRow', 'selectUnifiedComposerModel'],
      ['selectUnifiedComposerModel', 'selectComposerPluginEngine'],
    ]) {
      const start = source.indexOf(`const ${picker} = useCallback`);
      const end = source.indexOf(`const ${next} = useCallback`, start);
      expect(source.slice(start, end)).toContain("}, { recover: 'refetch', protectModelSelection: true });");
    }
  });

  it('locks guest model controls while preserving message and stop controls', () => {
    const source = readSource('app/sessions/[sessionId].tsx');
    const modelAccessStart = source.indexOf('const canConfigureSessionModel');
    const modelAccessEnd = source.indexOf('const composerDisabledReasonKey = composerDisabledReasonI18nKey(', modelAccessStart);
    expect(modelAccessStart).toBeGreaterThan(-1);
    expect(modelAccessEnd).toBeGreaterThan(modelAccessStart);
    const modelAccess = source.slice(modelAccessStart, modelAccessEnd);
    expect(modelAccess).toContain('canUseRemoteSessionControls');
    expect(modelAccess).toContain('!isSharedTaskPeer(deviceId)');
    expect(source).toContain('disabled={controlBusy || !canConfigureSessionModel}');
    expect(source).toContain('visible={modelSheetOpen && canConfigureSessionModel}');
    expect(source).toContain('if (!canConfigureSessionModel) setModelSheetOpen(false);');
    for (const [start, end] of [
      ['const setComposerModel', 'const selectComposerModelRow = useCallback((row: ProviderModelRow) => {'],
      ['const changeComposerSelectedEffort', 'const changeComposerSelectedFastMode'],
      ['const changeComposerSelectedFastMode', 'const toggleComposerModelPicker'],
      ['const toggleComposerModelPicker', 'const refreshAccountUsage = useCallback(async () => {'],
    ]) {
      const startIdx = source.indexOf(start);
      const endIdx = source.indexOf(end, startIdx);
      expect(startIdx).toBeGreaterThan(-1);
      expect(endIdx).toBeGreaterThan(startIdx);
      const handler = source.slice(startIdx, endIdx);
      expect(handler).toContain('if (!canConfigureSessionModel)');
    }
    const writer = source.slice(source.indexOf('const writeSessionAgentSwitchIntent'), source.indexOf('const setComposerModel'));
    expect(writer).toContain('if (!deviceId || controlBusy || isSharedTaskPeer(deviceId)) return false;');
    const controls = source.slice(source.indexOf('const canUseComposer ='), source.indexOf('const canConfigureSessionModel'));
    expect(controls).not.toContain('isSharedTaskPeer');
  });

  it('keeps pending intent separate from the persisted session fields and rehydrates it', () => {
    const source = readSource('app/sessions/[sessionId].tsx');
    expect(source).toContain('maker.getSessionAgentSwitchIntent(sessionId)');
    expect(source).toContain('maker.switchSessionAgent(');
    expect(source).toContain('remoteSessionStore.applySessionPatch(deviceId, sessionId, sessionAgentSwitchIntentPatch(result))');
    expect(source).toMatch(/const modelSheetAgentSwitch = useMemo\(\s*\(\) => \(sessionAgentSwitchSupported\s*\? \{/);
    expect(source).toContain('agentSwitch={modelSheetAgentSwitch}');
    expect(source).toContain('targetAgentKind: modelSheetAgentKind');
    expect(source).toContain('...(agentSwitchIntent ? { agentSwitchIntent: null } : {})');
  });

  it('lists other computers in the model sheet and stages explicit moves while keeping the host capability gates', () => {
    const source = readSource('app/sessions/[sessionId].tsx');
    const writerStart = source.indexOf('const writeSessionAgentSwitchIntent = useCallback');
    const writerEnd = source.indexOf('const prePlanPermissionModeRef = useRef<string | null>(null);', writerStart);
    expect(writerStart).toBeGreaterThan(-1);
    expect(writerEnd).toBeGreaterThan(writerStart);
    const writer = source.slice(writerStart, writerEnd);
    expect(writer).toContain('nextIntent.agentDeviceId !== undefined');
    expect(writer).toContain('? { agentDeviceId: nextIntent.agentDeviceId }');
    expect(source).toContain('const agentLocationMovable = sessionAgentSwitchSupported');
    const locationGateStart = source.indexOf('const agentLocationMovable =');
    const locationGateEnd = source.indexOf(
      'const currentAgentDeviceId = sessionAgentRunsOnOtherComputer(currentSession)',
      locationGateStart,
    );
    expect(locationGateStart).toBeGreaterThan(-1);
    expect(locationGateEnd).toBeGreaterThan(locationGateStart);
    const locationGate = source.slice(locationGateStart, locationGateEnd);
    expect(locationGate).toContain('&& !orcaAgentLocationLocked');
    expect(locationGate).toContain('&& !orcaRemoteWorkerLocationLocked');
    const expression = locationGate.match(/const agentLocationMovable = ([\s\S]*?);/)?.[1];
    expect(expression).toBeDefined();
    const lockExpression = source.match(/const orcaAgentLocationLocked = ([\s\S]*?);/)?.[1];
    expect(lockExpression).toBeDefined();
    const remoteWorkerLockExpression = source.match(/const orcaRemoteWorkerLocationLocked = ([\s\S]*?);/)?.[1];
    expect(remoteWorkerLockExpression).toBeDefined();
    const movable = new Function('currentSession', 'capabilities',
      `const sessionAgentSwitchSupported = true, deviceId = 'host', isSharedTaskPeer = () => false;
       const orcaAgentLocationLocked = ${lockExpression};
       const orcaRemoteWorkerLocationLocked = ${remoteWorkerLockExpression};
       return !!(${expression});`);
    const worker = { agentDeviceId: null, orcaRole: null,
      orcaRemoteLead: { leadDeviceId: 'lead', leadSessionId: 'lead-s1', workerLabel: 'worker' } };
    const relocation = { supportsOrcaAgentRelocation: true };
    const remoteWorkerRelocation = { supportsOrcaAgentRelocation: true, supportsOrcaRemoteWorkerAgentRelocation: true };
    expect(movable(worker)).toBe(false);
    expect(movable(worker, relocation)).toBe(false);
    expect(movable({ ...worker, orcaRemoteLead: { ...worker.orcaRemoteLead, releasedAt: 1 } })).toBe(false);
    expect(movable(worker, remoteWorkerRelocation)).toBe(true);
    expect(movable({ ...worker, orcaRemoteLead: { ...worker.orcaRemoteLead, releasedAt: 1 } }, remoteWorkerRelocation))
      .toBe(true);
    expect(movable({ ...worker, orcaRemoteLead: null })).toBe(true);
    expect(movable(null)).toBe(false);
    for (const orcaRole of ['lead', 'worker']) {
      const member = { agentDeviceId: null, orcaRole, orcaRemoteLead: null };
      expect(movable(member)).toBe(false);
      expect(movable(member, {})).toBe(false);
      expect(movable(member, relocation)).toBe(true);
    }
    expect(source).toContain("&& !isSharedTaskPeer(deviceId)");
    expect(source).toContain("Object.prototype.hasOwnProperty.call(currentSession, 'agentDeviceId')");
    expect(source).toMatch(
      /catalogs: modelSheetRemoteCatalogs,\s+selectedDeviceId: nextAgentDeviceId,/,
    );
    expect(source).toContain('providerGroup: remoteProviderGroup,');
    expect(source).toContain(
      'enabled: agentLocationMovable && modelSheetOpen && !intentChangesAgentLocation(agentSwitchIntent),',
    );
    expect(source).toContain('running: { deviceId: currentAgentDeviceId, providerId: currentProviderId },');

    const rowSelector = source.slice(
      source.indexOf('const selectComposerModelRow'),
      source.indexOf('const selectUnifiedComposerModel'),
    );
    const unifiedSelector = source.slice(
      source.indexOf('const selectUnifiedComposerModel'),
      source.indexOf('const selectComposerFlatModel'),
    );
    const flatSelector = source.slice(
      source.indexOf('const selectComposerFlatModel'),
      source.indexOf('const browseComposerModelAgent'),
    );
    for (const selector of [rowSelector, unifiedSelector, flatSelector]) {
      expect(selector).toContain('resolveAgentLocationPick({');
      expect(selector).toContain('movable: agentLocationMovable,');
      expect(selector).toContain('if (!location) return');
      expect(selector.indexOf('writeSessionAgentSwitchIntent(')).toBeGreaterThan(-1);
      expect(selector.indexOf('writeSessionAgentSwitchIntent(')).toBeLessThan(
        selector.indexOf('setComposerModel('),
      );
    }
    expect(rowSelector).toContain('catalogDeviceId: null,');
    expect(flatSelector).toContain('catalogDeviceId: null,');
    expect(unifiedSelector).toContain('const catalogDeviceId = source?.deviceId ?? null;');

    const toggles = source.slice(
      source.indexOf('const changeComposerSelectedEffort'),
      source.indexOf('const toggleComposerModelPicker'),
    );
    expect(toggles.match(
      /\(pluginEngineTask \|\| modelSelectionUsesWindowIntent \|\| orcaModelSelectionUsesIntent \|\| modelSheetAgentKind !== sessionAgentKind \|\| intentChangesAgentLocation\(agentSwitchIntent\)\)/g,
    )).toHaveLength(2);

    expect(source).toContain('providers: composerAgentCatalog.providers,');
    expect(source).toContain('remote={Boolean(nextAgentDeviceId)}');
    expect(source).toContain('accessibilityLabel={composerRuntimeAccessibilityLabel}');
  });

  it('uses the browsed Agent capabilities and selection in the shared model sheet', () => {
    const source = readSource('app/sessions/[sessionId].tsx');
    expect(source).toContain('agentKind={modelSheetAgentKind}');
    expect(source).toContain('capabilities={modelSheetCapabilities}');
    expect(source).toContain('const EMPTY_MODEL_OPTIONS: readonly MobileModelOption[] = [];');
    expect(source).toContain('const EMPTY_PROVIDER_VIEWS: readonly ProviderView[] = [];');
    expect(source).toContain('flatOptions={orcaRemoteAgentDeviceId ? EMPTY_MODEL_OPTIONS : modelSheetRuntimeOptions.modelOptions}');
    expect(source).toContain('providers={orcaRemoteAgentDeviceId ? EMPTY_PROVIDER_VIEWS : composerDeviceProviders.providers}');
    expect(source).toContain('providersUnsupported={orcaRemoteAgentDeviceId ? false : composerDeviceProviders.unsupported}');
    expect(source).toMatch(/const modelSheetRemote = useMemo\(\s*\(\) => \(agentLocationMovable \|\| orcaRemoteAgentDeviceId\s*\? \{/);
    expect(source).toContain('remote: modelSheetRemote,');
    expect(source).toContain('remoteAgentCatalogs.filter((catalog) => catalog.deviceId === orcaRemoteAgentDeviceId)');
    expect(source).toContain('selectedProviderId={modelSheetSelection.providerId}');
    expect(source).toContain('agentKind={agentSwitchIntent.targetAgentKind}');
  });

  it('preflights legacy hosts and isolates only rebuild-unsupported preconditions', () => {
    const source = readSource('app/sessions/[sessionId].tsx');
    const rowSelector = source.slice(
      source.indexOf('const selectComposerModelRow'),
      source.indexOf('const selectComposerFlatModel'),
    );
    const flatSelector = source.slice(
      source.indexOf('const selectComposerFlatModel'),
      source.indexOf('const browseComposerModelAgent'),
    );
    const helperStart = source.indexOf('const setComposerModel = useCallback');
    const helperEnd = source.indexOf(
      'const selectComposerModelRow = useCallback((row: ProviderModelRow) => {',
      helperStart,
    );
    expect(helperStart).toBeGreaterThan(-1);
    expect(helperEnd).toBeGreaterThan(helperStart);
    const alertHelper = source.slice(
      source.indexOf('const showRemoteModelWindowUnsupported = useCallback'),
      helperStart,
    );
    const helper = source.slice(helperStart, helperEnd);
    const controlAction = source.slice(
      source.indexOf('const runControlAction = useCallback'),
      source.indexOf('const writeSessionAgentSwitchIntent'),
    );

    const legacyGuard = alertHelper.indexOf('shouldBlockLegacyRemoteModelWindowSwitch({');
    const admission = helper.indexOf('!canStageModelWindowSelection(');
    const setModel = helper.indexOf(
      'await maker.setModel(sessionId, args.model, args.providerId, args.selection)',
    );
    expect(legacyGuard).toBeGreaterThan(-1);
    expect(admission).toBeGreaterThan(-1);
    expect(admission).toBeLessThan(setModel);
    expect(helper.slice(admission, setModel)).toContain('return false;');
    expect(rowSelector).toContain(
      'modelSheetCapabilities?.supportsModelWindowSwitchGuard === true',
    );
    expect(rowSelector).toContain('selection: atomicSelection,');
    expect(rowSelector).toContain('setComposerModel({');
    expect(rowSelector).toContain('if (!applied) return false;');
    expect(rowSelector).toContain('if (!atomicSelection && next.effort');
    expect(rowSelector).toContain('if (!atomicSelection && next.fastMode');
    expect(rowSelector.indexOf('if (!applied) return false;')).toBeLessThan(
      rowSelector.indexOf('await maker.setEffort('),
    );
    expect(rowSelector.indexOf('if (!applied) return false;')).toBeLessThan(
      rowSelector.indexOf('await maker.setFastMode('),
    );
    expect(rowSelector).toContain('targetContextWindow: row.model.contextWindow');
    expect(flatSelector).toContain('reconcileRuntimeDraftWithCapabilities({');
    expect(flatSelector).toContain(
      'modelSheetCapabilities?.supportsModelWindowSwitchGuard === true',
    );
    expect(flatSelector).toContain('targetContextWindow: option.contextWindow');
    expect(flatSelector).toContain('selection: atomicSelection,');
    expect(flatSelector).toContain(
      'atomicSelection?.effort ? { effort: atomicSelection.effort }',
    );
    expect(flatSelector).toContain('{ fastMode: atomicSelection.fastMode }');
    expect(source).not.toContain('confirmMobileModelWindowSwitch');
    expect(source).not.toContain('confirmComposerModelWindowSwitch');
    expect(source).not.toContain('setComposerModelWithFinalWindowConfirmation');
    expect(source).not.toContain('contextWindowConfirmationRequired');
    expect(source).not.toContain('contextTokensForConfirmation');
    expect(source).not.toContain('confirmedContextWindow');
    expect(helper).toContain('const reason = formatRemoteError(err);');
    expect(helper).toContain('const isRemoteModelWindowUnsupported =');
    expect(helper).toContain("reason.includes('remote model-window rebuild is unsupported') ||");
    expect(helper).toContain("reason.includes('remote model-window confirmation is unsupported')");
    expect(helper).toContain('!isPreconditionFailedRemoteError(err) ||');
    expect(helper).toContain('!isRemoteModelWindowUnsupported');
    expect(helper).toContain('throw err;');
    expect(helper).not.toContain('Alert.alert(reason);');
    expect(helper).toContain(
      'showRemoteModelWindowUnsupported(args.targetContextWindow, reason);',
    );
    expect(alertHelper).toContain("t('models.contextWindowSwitch.remoteTitle')");
    expect(alertHelper).toContain("t('models.contextWindowSwitch.remoteDescription', {");
    expect(alertHelper).toContain('used: formatModelWindowTokens(contextTokens)');
    expect(alertHelper).toContain('total: formatModelWindowTokens(targetContextWindow)');
    expect(alertHelper).toContain('pct: Math.round((contextTokens / targetContextWindow) * 100)');
    expect(alertHelper).toContain(': fallbackDescription;');
    expect(alertHelper).toContain(
      "{ text: t('models.contextWindowSwitch.cancel'), style: 'cancel' }",
    );
    expect(helper.match(/return false;/g)).toHaveLength(3);
    expect(helper).not.toContain('setError(');
    expect(controlAction).toContain('applied === false && rollbackPatch && deviceId');
    expect(controlAction).toContain('setError(formatRemoteError(err));');
  });

  it('passes presence snapshots to the session model sheet regardless of pending switch location', () => {
    const source = readSource('app/sessions/[sessionId].tsx');
    const marker = "getPresenceSnapshots: currentSession?.sdkSessionId && sessionAgentKind === 'claude-code'";
    const start = source.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const endMarker = '? getPresenceSnapshots : undefined';
    const end = source.indexOf(endMarker, start);
    expect(end).toBeGreaterThan(start);
    const expression = source.slice(start, end + endMarker.length);
    expect(expression).not.toContain('currentAgentDeviceId === nextAgentDeviceId');
    expect(expression).toContain('!isScopedPeer(deviceId)');
  });
});

describe("hostManagedSession.test.ts call-site contracts", () => {
it('hides host-owned settings while preserving permission controls and the composer', () => {
    const source = readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
    expect(source).toContain('const sessionManagedByHost = useHostManagedSession(');
    expect(source).toContain('messageOnly={sessionManagedByHost}');
    const details = readFileSync(resolve(process.cwd(), 'src/session/SessionMenuSheet.tsx'), 'utf8');
    expect(details).toContain('visible && !messageOnly');
    expect(details).toContain('const mainActions = messageOnly ? []');
    expect(details).toContain('const deleteAction = messageOnly ? undefined');
    expect(details).toContain("!messageOnly && view === 'info'");
    expect(source).toContain('{renderSessionPermissionButton()}');
    expect(source).toContain('currentSession && runtimeOptions ? (');
    expect(source).not.toContain('!sessionManagedByHost ? renderSessionPermissionButton() : null');
    expect(source).toContain('{composerRuntimeSummary ? (');
    const modelAccessStart = source.indexOf('const canConfigureSessionModel');
    const modelAccessEnd = source.indexOf('const composerDisabledReasonKey = composerDisabledReasonI18nKey(', modelAccessStart);
    expect(modelAccessStart).toBeGreaterThan(-1);
    expect(modelAccessEnd).toBeGreaterThan(modelAccessStart);
    const modelAccess = source.slice(modelAccessStart, modelAccessEnd);
    expect(modelAccess).toContain('canUseRemoteSessionControls');
    expect(modelAccess).toContain('!isSharedTaskPeer(deviceId)');
    const modelPickerStart = source.indexOf('const toggleComposerModelPicker');
    const modelPickerEnd = source.indexOf('const refreshAccountUsage = useCallback(async () => {', modelPickerStart);
    expect(modelPickerStart).toBeGreaterThan(-1);
    expect(modelPickerEnd).toBeGreaterThan(modelPickerStart);
    const modelPicker = source.slice(modelPickerStart, modelPickerEnd);
    expect(modelPicker).toContain('if (!canConfigureSessionModel)');
    expect(modelPicker).toContain('setModelSheetOpen(false);');
    expect(source).toContain('{renderComposerAttachmentButton()}');
    expect(source).toContain('{renderComposerInlineStop()}');
  });
});

it('does not advertise unimplemented model-window confirmations across context and transport', () => {
const contextSource = readFileSync(
      resolve(process.cwd(), "src/device-link/DeviceLinkContext.tsx"),
      "utf8",
    );
const transportSource = readFileSync(
      resolve(process.cwd(), "src/device-link/mobileMakerTransport.ts"),
      "utf8",
    );
expect(contextSource).not.toContain(
      "CONTROLLER_CAPABILITY_MODEL_WINDOW_CONFIRMATION_V1",
    );
expect(contextSource).not.toContain("model-window-confirmation-v1");
expect(transportSource).not.toContain("confirmedOverflow");
expect(transportSource).not.toContain("confirmedContextWindow");
});
