import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const normalizeSourceText = (source: string): string => source.replace(/\r\n?/g, '\n');
const chatInputSource = normalizeSourceText(
  readFileSync(resolve(__dirname, '..', 'components', 'new-chat', 'ChatInput.tsx'), 'utf8'),
);

describe('ChatInput model source switching wiring', () => {
  it('preserves an explicit connection for submission even when its catalog row is unavailable', () => {
    expect(chatInputSource).toContain('const sendProviderId = (sendCurrentSelection ? composerSelection.current.providerId : activeProviderId) || null;');
    expect(chatInputSource).toContain('providerId: sendProviderId');
    expect(chatInputSource).not.toContain('effectiveSourceIdForModel(sendProviders, activeProviderId');
  });

  it('fills an omitted composer snapshot provider from the resolved local source', () => {
    const snapshot = chatInputSource.slice(
      chatInputSource.indexOf('<PluginComposerSnapshot'),
      chatInputSource.indexOf('permissionMode: activePermissionMode,', chatInputSource.indexOf('<PluginComposerSnapshot')),
    );
    expect(snapshot).toMatch(
      /providerId: pluginEngineSwitchIntent\s*\? pluginEngineSwitchIntent\.providerId\s*:\s*composerSelection\.display\.providerId\s*\?\?\s*\(!catalogDeviceId \|\| catalogDeviceId === selfDeviceId \? effectiveSourceId : null\)/,
    );
  });
  it('normalizes Windows checkout line endings before matching guard order', () => {
    const windowsCheckoutSource = chatInputSource.replace(/\n/g, '\r\n');
    expect(normalizeSourceText(windowsCheckoutSource)).toBe(chatInputSource);
  });

  it('only the serialized unified panel skips the remote effort selector lock', () => {
    const modelSelectorSource = normalizeSourceText(
      readFileSync(resolve(__dirname, '..', 'components', 'new-chat', 'ModelSelector.tsx'), 'utf8'),
    );
    expect(modelSelectorSource).toContain('onEffortChange(effort, { serializedByPanel: true })');
    const start = chatInputSource.indexOf('const handleEffortChange = useCallback(');
    const body = chatInputSource.slice(start, chatInputSource.indexOf('\n  );\n', start));
    expect(body).toContain('const lockSelector = options?.serializedByPanel !== true;');
    expect(body).toContain('if (lockSelector) setRemoteSwitchInFlight(true);');
    expect(body).toContain(
      'if (lockSelector && isSessionScopeCurrent(sessionId, currentSessionIdRef.current))',
    );
  });

  it('uses the unified 90% switch-rebuild line instead of a harness compaction setting', () => {
    const start = chatInputSource.indexOf('const confirmModelSwitchContextGuard = useCallback(');
    const end = chatInputSource.indexOf('// session-agent-switch', start);
    const guard = chatInputSource.slice(start, end);
    expect(guard).toContain('autoCompactThresholdPct: MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT');
    expect(guard).not.toContain('compactionGetState');
  });

  it('guards same-model provider route changes with the target provider window', () => {
    const guardStart = chatInputSource.indexOf(
      'const confirmModelSwitchContextGuard = useCallback(',
    );
    const guardEnd = chatInputSource.indexOf('// session-agent-switch', guardStart);
    const guard = chatInputSource.slice(guardStart, guardEnd);
    expect(guard).toContain('resolveProviderModelContextWindow({');
    expect(guard).toContain('providerId: targetRouteProviderId');

    const providerStart = chatInputSource.indexOf('const performProviderChange = useCallback(');
    const providerEnd = chatInputSource.indexOf(
      'const handleProviderChange = useCallback(',
      providerStart,
    );
    const providerChange = chatInputSource.slice(providerStart, providerEnd);
    expect(providerChange).toContain(
      '(reconciledModelId !== activeModel || newProviderId !== effectiveSourceId)',
    );
    expect(providerChange).toMatch(
      /confirmModelSwitchContextGuard\(\s*reconciledModelId,\s*sourceRemoteDeviceId,\s*newProviderId/,
    );
  });

  it('guards model-only duplicate ids with the provider preserved by the final route', () => {
    const modelStart = chatInputSource.indexOf('const performModelChange = useCallback(');
    const providerStart = chatInputSource.indexOf('const performProviderChange = useCallback(');
    const modelChange = chatInputSource.slice(modelStart, providerStart);

    expect(modelChange).toMatch(
      /confirmModelSwitchContextGuard\(\s*newModelId,\s*sourceRemoteDeviceId,\s*effectiveSourceId,/,
    );
    expect(modelChange).toContain(
      'const { efforts, defaultEffort } = resolveModelEfforts(newModelId, effectiveSourceId);',
    );
    expect(modelChange).toMatch(
      /setModelWithFinalWindowConfirmation\(\s*newModelId,\s*effectiveSourceId,/,
    );
    expect(modelChange).toMatch(/maker\.setModel\(\s*sessionId,\s*newModelId,\s*undefined,/);
  });

  it('snapshots the target model thinking intent into the atomic selection', () => {
    const modelStart = chatInputSource.indexOf('const performModelChange = useCallback(');
    const providerStart = chatInputSource.indexOf('const performProviderChange = useCallback(');
    const handleStart = chatInputSource.indexOf(
      'const handleProviderChange = useCallback(',
      providerStart,
    );
    const modelChange = chatInputSource.slice(modelStart, providerStart);
    const providerChange = chatInputSource.slice(providerStart, handleStart);

    expect(chatInputSource).toMatch(
      /function resolveModelThinkingIntent\([\s\S]*?getThinking[\s\S]*?\?\?\s*true[\s\S]*?\n\}/,
    );
    expect(modelChange).toMatch(/const nextThinking = resolveModelThinkingIntent\(\{/);
    expect(modelChange.match(/thinking: nextThinking/g)).toHaveLength(2);
    expect(modelChange).toMatch(/const rollbackThinking = resolveModelThinkingIntent\(\{/);
    expect(modelChange.match(/thinking: rollbackThinking/g)).toHaveLength(1);
    expect(
      providerChange.match(/const targetThinking = resolveModelThinkingIntent\(\{/g),
    ).toHaveLength(2);
    expect(providerChange).toMatch(/const rollbackThinking = resolveModelThinkingIntent\(\{/);
    expect(providerChange.match(/thinking: targetThinking/g)).toHaveLength(2);
    expect(providerChange.match(/thinking: rollbackThinking/g)).toHaveLength(1);
  });

  it('replays the thinking intent through agent-switch staging and thinking toggles', () => {
    const agentSwitchStart = chatInputSource.indexOf('const performAgentSwitch = useCallback(');
    const agentSwitchEnd = chatInputSource.indexOf(
      'const handleUnifiedDraftSelect = useCallback(',
      agentSwitchStart,
    );
    const agentSwitch = chatInputSource.slice(agentSwitchStart, agentSwitchEnd);
    expect(agentSwitch).toMatch(/const targetThinking =[\s\S]*?getThinking/);
    expect(agentSwitch).toMatch(/switchSessionAgent\([\s\S]*?targetThinking,\s*\);/);

    const toggleStart = chatInputSource.indexOf('onThinkingChange={async (enabled) => {');
    const toggleEnd = chatInputSource.indexOf('modelMemory={modelMemory}', toggleStart);
    const toggle = chatInputSource.slice(toggleStart, toggleEnd);
    expect(toggle).toContain('getAgentSwitchIntent(sessionId)');
    expect(toggle).toContain('thinking: enabled');
  });

  it('keeps exact-window confirmation local and removes it from device-link calls', () => {
    const guardStart = chatInputSource.indexOf(
      'const confirmModelSwitchContextGuard = useCallback(',
    );
    const guardEnd = chatInputSource.indexOf(
      'const setModelWithFinalWindowConfirmation',
      guardStart,
    );
    const guard = chatInputSource.slice(guardStart, guardEnd);
    expect(guard).toContain(
      'return targetContextWindow ?? true;',
    );

    const modelStart = chatInputSource.indexOf('const performModelChange = useCallback(');
    const providerStart = chatInputSource.indexOf('const performProviderChange = useCallback(');
    const modelChange = chatInputSource.slice(modelStart, providerStart);
    const providerChange = chatInputSource.slice(providerStart);
    for (const route of [modelChange, providerChange]) {
      const remoteSet = route.indexOf('const remoteSetModelResult = await remoteMaker.setModel(');
      const localSet = route.indexOf('await setModelWithFinalWindowConfirmation(', remoteSet);
      expect(remoteSet).toBeGreaterThan(-1);
      expect(localSet).toBeGreaterThan(remoteSet);
      const remoteRoute = route.slice(remoteSet, localSet);
      expect(remoteRoute).not.toContain('setModelWithFinalWindowConfirmation');
      expect(remoteRoute).not.toContain('confirmedContextWindow');
      expect(route.slice(localSet)).toContain(
        'confirmedFinalWindow ?? confirmedGuardContextWindow',
      );
    }
    expect(chatInputSource).not.toContain('CONTROLLER_CAPABILITY_MODEL_WINDOW_CONFIRMATION_V1');
  });

  it('passes the guard-confirmed window into both initial trusted local set-model calls', () => {
    const modelStart = chatInputSource.indexOf('const performModelChange = useCallback(');
    const providerStart = chatInputSource.indexOf('const performProviderChange = useCallback(');
    const providerEnd = chatInputSource.indexOf(
      'const handleProviderChange = useCallback(',
      providerStart,
    );
    const modelChange = chatInputSource.slice(modelStart, providerStart);
    const providerChange = chatInputSource.slice(providerStart, providerEnd);

    for (const route of [modelChange, providerChange]) {
      expect(route).toContain(
        "if (typeof proceed === 'number') confirmedGuardContextWindow = proceed;",
      );
      expect(route).toMatch(
        /const confirmedContextWindow =\s*confirmedFinalWindow \?\? confirmedGuardContextWindow;\s*return window\.electronAPI\.maker\.setModel/,
      );
      expect(route.indexOf('if (!proceed ||')).toBeLessThan(
        route.indexOf('window.electronAPI.maker.setModel('),
      );
    }
  });

  it('confirms pressure first revealed by Pi final-window verification before retrying', () => {
    const helperStart = chatInputSource.indexOf(
      'const setModelWithFinalWindowConfirmation = useCallback(',
    );
    const helperEnd = chatInputSource.indexOf('// session-agent-switch', helperStart);
    const helper = chatInputSource.slice(helperStart, helperEnd);

    expect(helper).toContain('contextWindowConfirmationRequired');
    expect(helper).toContain('contextTokensForConfirmation');
    expect(helper).toMatch(
      /confirmModelSwitchContextGuard\(\s*modelId,\s*undefined,\s*providerId,\s*requiredWindow,/,
    );
    expect(helper).toContain('if (accepted !== requiredWindow) return { accepted: false };');
    expect(helper).toContain('result = await invoke(accepted)');
    expect(helper).not.toContain('result = await invoke(requiredWindow)');
    expect(chatInputSource.split('await setModelWithFinalWindowConfirmation(')).toHaveLength(3);
    expect(chatInputSource).toContain('? { confirmedContextWindow }');
  });

  it('keeps authoritative final-window confirmation ahead of stale snapshot shortcuts', () => {
    const guardStart = chatInputSource.indexOf(
      'const confirmModelSwitchContextGuard = useCallback(',
    );
    const helperStart = chatInputSource.indexOf(
      'const setModelWithFinalWindowConfirmation = useCallback(',
      guardStart,
    );
    const helperEnd = chatInputSource.indexOf('// session-agent-switch', helperStart);
    const guard = chatInputSource.slice(guardStart, helperStart);
    const helper = chatInputSource.slice(helperStart, helperEnd);
    const piBypass = guard.indexOf("runtimeAgentKind === 'pi' &&");
    const sameOrExpand = guard.indexOf('targetContextWindow >= currentContextWindow');
    const localVerdictShortcut = guard.indexOf("verdict.level === 'ok'");
    const confirmation = guard.indexOf('modelSwitchContextGuard.condensedToast');

    expect(guard).toContain(
      'const contextTokens = requireDestructiveConfirmation\n        ? verifiedContextTokens',
    );
    expect(guard.slice(0, piBypass)).toContain('!requireDestructiveConfirmation &&');
    expect(guard.slice(piBypass, sameOrExpand)).toContain(
      '!requireDestructiveConfirmation &&\n        hasVerifiedWindows',
    );
    expect(guard.slice(0, sameOrExpand)).toContain(
      'requireDestructiveConfirmation && (!hasVerifiedTargetWindow || !hasVerifiedUsage)',
    );
    expect(guard.slice(sameOrExpand, localVerdictShortcut)).toMatch(
      /!requireDestructiveConfirmation\s*&&\s*\(!trustedContextTokens \|\| trustedContextTokens <= 0\)/,
    );
    expect(guard.slice(localVerdictShortcut - 40, confirmation)).toContain(
      '!requireDestructiveConfirmation && verdict.level',
    );
    expect(confirmation).toBeGreaterThan(localVerdictShortcut);
    expect(helper).toContain('if (accepted !== requiredWindow) return { accepted: false };');
    expect(helper).toContain('result = await invoke(accepted);');
  });

  it('gates the device-link Pi estimate bypass on the controlled host window guard', () => {
    const start = chatInputSource.indexOf('const confirmModelSwitchContextGuard = useCallback(');
    const end = chatInputSource.indexOf('// session-agent-switch', start);
    const guard = chatInputSource.slice(start, end);
    const piCapability = guard.indexOf('const remotePiWindowGuardSupported =');
    const piRuntimeBypass = guard.indexOf("runtimeAgentKind === 'pi' &&");
    const catalogTargetResolution = guard.indexOf('const targetRouteProviderId =');
    const remoteGuard = guard.indexOf('const hasVerifiedWindows =');
    const legacyPiGuard = guard.indexOf('shouldBlockLegacyRemotePiModelWindowSwitch({');
    const sshHostGuard = guard.indexOf("if (remoteHostId && runtimeAgentKind === 'codex' && !requireDestructiveConfirmation) return true;");
    const zeroUsagePass = guard.indexOf(
      'if (!requireDestructiveConfirmation && (!trustedContextTokens || trustedContextTokens <= 0))',
    );
    const remoteBlock = guard.indexOf("verdict.level === 'danger' || verdict.level === 'overflow'");
    const warningPath = guard.indexOf("verdict.level === 'warn'");
    const confirmPath = guard.indexOf('modelSwitchContextGuard.condensedToast');

    expect(piCapability).toBeGreaterThan(-1);
    expect(piCapability).toBeLessThan(piRuntimeBypass);
    expect(piRuntimeBypass).toBeLessThan(catalogTargetResolution);
    expect(guard).toContain('remoteDeviceId === deviceLinkDeviceId');
    expect(guard).toContain('supportsModelWindowSwitchGuard === true');
    expect(guard).not.toContain("if (remoteDeviceId && runtimeAgentKind === 'pi') return true;");
    expect(guard.slice(piCapability, piRuntimeBypass)).toContain(
      '!requireDestructiveConfirmation &&',
    );
    expect(remoteGuard).toBeGreaterThan(catalogTargetResolution);
    expect(legacyPiGuard).toBeGreaterThan(remoteGuard);
    expect(legacyPiGuard).toBeLessThan(zeroUsagePass);
    expect(guard.slice(legacyPiGuard, zeroUsagePass)).toContain('return false;');
    expect(sshHostGuard).toBeGreaterThan(-1);
    expect(sshHostGuard).toBeLessThan(catalogTargetResolution);
    expect(guard).toContain('if (remoteHostId && (!hasVerifiedWindows || !hasVerifiedUsage)) return false;');
    expect(remoteGuard).toBeLessThan(remoteBlock);
    const shrinkGate = guard.slice(remoteGuard, remoteBlock);
    expect(shrinkGate).toContain('targetContextWindow >= currentContextWindow');
    expect(shrinkGate).toMatch(/!requireDestructiveConfirmation\s*&&\s*hasVerifiedWindows/);
    expect(shrinkGate).toContain(
      'requireDestructiveConfirmation && (!hasVerifiedTargetWindow || !hasVerifiedUsage)',
    );
    expect(shrinkGate).toContain("typeof contextTokens === 'number'");
    expect(shrinkGate).toContain('const hasVerifiedUsage = trustedContextTokens !== undefined;');
    expect(zeroUsagePass).toBeGreaterThan(legacyPiGuard);
    expect(shrinkGate).toContain('return acceptedWindow;');
    expect(shrinkGate).toContain('stagingSameAgentSelection && hasVerifiedTargetWindow && hasVerifiedUsage');
    expect(guard).toContain(
      "if (!requireDestructiveConfirmation && verdict.level === 'ok') return acceptedWindow;",
    );
    expect(remoteBlock).toBeLessThan(warningPath);
    expect(remoteBlock).toBeLessThan(confirmPath);
    const blocked = guard.slice(remoteBlock, warningPath);
    expect(guard).toContain('(remoteHostId || remoteDeviceId)');
    expect(guard.indexOf('(remoteHostId || remoteDeviceId)')).toBeLessThan(remoteBlock);
    expect(blocked).toContain("verdict.level === 'danger' || verdict.level === 'overflow'");
    expect(blocked).toContain('overflowDescriptionRemote');
    expect(blocked).toContain('toast.error(');
    expect(blocked).toContain('return false;');
    expect(guard.slice(confirmPath)).toContain('return targetContextWindow ?? true;');
  });

  it('lets a disconnected session or unavailable draft explicitly reselect the highlighted provider', () => {
    const selectorStart = chatInputSource.lastIndexOf('<ModelSelector');
    expect(selectorStart).toBeGreaterThanOrEqual(0);

    const selectorEnd = chatInputSource.indexOf('/>', selectorStart);
    expect(selectorEnd).toBeGreaterThan(selectorStart);

    const selectorBlock = chatInputSource.slice(selectorStart, selectorEnd + 2);

    expect(selectorBlock).toContain('sourceDisconnected={selectedSourceDisconnected}');
    expect(selectorBlock).toContain("reselectEmitsChange={selectedSourceDisconnected || draftModelUnavailable || storedAgentSwitchIntent?.preparation === 'failed'}");
  });

  it('routes unknown target-window failures through the provider-aware settings action', () => {
    expect(chatInputSource).toContain('buildModelWindowRecoveryToast({');
    expect(chatInputSource).toContain('onClick: () => navigate(recovery.settingsPath)');
    expect(chatInputSource).toContain(
      'showModelSwitchFailure(err, effectiveSourceId, newModelId);',
    );
    expect(chatInputSource).toContain(
      'showModelSwitchFailure(err, newProviderId, reconciledModelId ?? activeModel);',
    );
  });

  it('wires the unified model panel into both composer entries', () => {
    const selectorStart = chatInputSource.lastIndexOf('<ModelSelector');
    const selectorBlock = chatInputSource.slice(
      selectorStart,
      chatInputSource.indexOf('/>', selectorStart) + 2,
    );

    expect(selectorBlock).toContain('unifiedPanel={unifiedPanelActive}');
    expect(selectorBlock).toContain('sessionEngineFilter={sessionEngineFilter}');
    expect(selectorBlock).toContain('!sessionId && unifiedPanelActive && onUnifiedDraftSelect');
    expect(selectorBlock).toContain('selectedFavoriteUid={effectiveSelectedFavoriteUid}');
    expect(selectorBlock).toContain('onSessionFavoriteAnchorChange={');
  });

  it('does not render the legacy two-step agent segments under the unified panel', () => {
    const selectorStart = chatInputSource.lastIndexOf('<ModelSelector');
    const selectorBlock = chatInputSource.slice(
      selectorStart,
      chatInputSource.indexOf('/>', selectorStart) + 2,
    );
    expect(selectorBlock).toContain('!unifiedPanelActive &&');
  });

  it('locks the union list to the current engine when no cross-engine transaction exists', () => {
    expect(chatInputSource).toContain(
      'const inSessionEngineLocked = Boolean(sessionId) && !sessionEngineFilter;',
    );
    expect(chatInputSource).toContain(
      'unifiedModelPanelEnabled && (!inSessionEngineLocked || lockedSessionAgentKind !== null)',
    );
    expect(chatInputSource).toContain(
      'lockedSessionAgentKind ? [lockedSessionAgentKind] : unifiedAgents',
    );
  });

  it('never locks the union list to a guessed engine before session identity resolves', () => {
    expect(chatInputSource).toContain(
      'const sessionEngineConfirmed = !sessionId || runtimeAgentKind != null;',
    );
    expect(chatInputSource).toContain(
      'inSessionEngineLocked && sessionEngineConfirmed ? (runtimeAgentKind ?? agentKind) : null',
    );
    expect(chatInputSource).not.toContain(
      'inSessionEngineLocked && agentKind ? [agentKind] : unifiedAgents',
    );
    expect(chatInputSource).not.toContain('(!inSessionEngineLocked || agentKind !== null)');
  });

  it('renders the composer pill engine as a mark sourced from the confirmed identity', () => {
    const selectorStart = chatInputSource.lastIndexOf('<ModelSelector');
    const selectorBlock = chatInputSource.slice(
      selectorStart,
      chatInputSource.indexOf('/>', selectorStart) + 2,
    );
    expect(selectorBlock).toContain(
      'engineMarkVendor={unifiedPanelActive ? composerEngineMarkVendor : null}',
    );
    expect(chatInputSource.includes('runtimeAgentKind ? composerSelection.current.agentKind : runtimeAgentKind')).toBe(true);
    expect(chatInputSource.includes('composerSelection.pending ? composerSelection.display.agentKind : null')).toBe(true);
    expect(chatInputSource.includes('composerAgentIdentity?.vendorKey ?? null')).toBe(true);
    expect(selectorBlock).toContain('? composerAgentIdentity');
    expect(chatInputSource).toContain(': (vendorKey ?? null);');
  });

  it('falls back to the legacy panel only when the controlled device has no provider catalog', () => {
    expect(chatInputSource).toContain(
      'const unifiedModelPanelEnabled = !catalogDeviceId || !remoteProviders.unsupported || hasRemoteAgentRail;',
    );
    expect(chatInputSource).toContain(
      'const catalogDeviceId = modelCatalogKey(effectiveAgentDeviceId ?? deviceLinkDeviceId ?? undefined, catalogHostDeviceId);',
    );
  });

  it('passes only the panel-resolved target fast into the cross-engine switch payload', () => {
    const start = chatInputSource.indexOf('const sessionEngineFilter = useMemo(');
    expect(start).toBeGreaterThan(-1);
    const block = chatInputSource.slice(start, chatInputSource.indexOf('}, [', start));
    expect(block).toContain('performAgentSwitchRef.current(');
    expect(block).toContain('...(effort ? { effort } : {})');
    expect(block).toContain('...(fast !== undefined ? { fastMode: fast } : {})');
    expect(block).not.toMatch(/fastMode(?!: fast\b)/);
  });

  it('passes unresolved runtime identity through instead of falling back to the intent target', () => {
    const start = chatInputSource.indexOf('const sessionEngineFilter = useMemo(');
    expect(start).toBeGreaterThan(-1);
    const block = chatInputSource.slice(start, chatInputSource.indexOf('}, [', start));
    expect(block).toContain('runtimeAgent: runtimeAgentKind ?? undefined');
    expect(block).not.toContain('runtimeAgentKind ?? currentAgent');
    expect(block).not.toContain('runtimeAgent: runtimeAgentKind ?? vendorKeyToAgentKind');
  });

  it('keeps the unified panel session agent on the live runtime, not the pending intent', () => {
    expect(chatInputSource).toContain(
      'const intentTargetAgent = agentSwitchIntent?.target ?? null;',
    );
    expect(chatInputSource).toContain(
      'const currentAgent = runtimeAgentKind ?? vendorKeyToAgentKind(vendorKey);',
    );
    expect(chatInputSource).toContain('pendingTarget: intentTargetAgent');
  });

  it('records the session favorite anchor from the transaction payload, only on success', () => {
    const start = chatInputSource.indexOf('const sessionEngineFilter = useMemo(');
    expect(start).toBeGreaterThan(-1);
    const block = chatInputSource.slice(start, chatInputSource.indexOf('}, [', start));
    expect(block).toContain('favoriteUid = null,');
    expect(block).toContain('if (applied) {');
    expect(block).toContain('setSessionFavoriteAnchor(');
    expect(block).toContain('uid: favoriteUid,');
    expect(block).toContain('wireModelId: modelId,');
    expect(block).toContain('engine: agentKindToVendor(targetAgent),');
    expect(block).toContain('providerId,');
    expect(chatInputSource).toContain('sessionFavoriteAnchor?.uid ?? null');
    expect(chatInputSource).not.toContain(
      'sessionFavoriteAnchor.providerId === activeProviderId &&',
    );
  });

  it('never uses the normalized row id as a send / memory id', () => {
    const filterStart = chatInputSource.indexOf('const sessionEngineFilter = useMemo(');
    expect(filterStart).toBeGreaterThan(-1);
    const filterBlock = chatInputSource.slice(
      filterStart,
      chatInputSource.indexOf('}, [', filterStart),
    );
    expect(filterBlock).toContain('performAgentSwitchRef.current(');
    expect(filterBlock).toContain('modelId,');
    expect(filterBlock).not.toContain('rowModelId');

    const draftStart = chatInputSource.indexOf('const handleUnifiedDraftSelect = useCallback(');
    expect(draftStart).toBeGreaterThan(-1);
    const draftBlock = chatInputSource.slice(
      draftStart,
      chatInputSource.indexOf(
        'const showModelSwitchFailure = useCallback(',
        draftStart,
      ),
    );
    expect(draftBlock).toContain('modelId: selection.modelId,');
    expect(draftBlock).not.toContain('selection.rowModelId');
    for (const write of [
      'targetMemory?.setEffort(',
      'targetMemory?.setFast(targetKind, selection.providerId, selection.modelId, selection.fast)',
    ]) {
      expect(draftBlock).toContain(write);
    }
    expect(draftBlock).toContain('? agentDeviceModelMemoryAccessors(selection.agentDevice.deviceId)');
    expect(draftBlock).toContain(': taskComputerModelMemory;');
    expect(draftBlock).toContain('agentDevice: selection.agentDevice');
    expect(draftBlock).toContain('!selection.resetToRecommended');
    expect(draftBlock).toContain(
      '...(selection.resetToRecommended ? { resetToRecommended: true as const } : {})',
    );
  });

  it('keeps a new conversation model pick on the draft path', () => {
    const draftStart = chatInputSource.indexOf('const handleUnifiedDraftSelect = useCallback(');
    const draftEnd = chatInputSource.indexOf(
      'const showModelSwitchFailure = useCallback(',
      draftStart,
    );
    const draftHandler = chatInputSource.slice(draftStart, draftEnd);

    expect(draftHandler).toContain('if (sessionId || settingsLocked) return;');
    expect(draftHandler).toContain('onUnifiedDraftSelect?.({');
    expect(draftHandler).not.toContain('maker.setModel(');
    expect(draftHandler).not.toContain('confirmModelSwitchContextGuard(');

    const selectorStart = chatInputSource.lastIndexOf('<ModelSelector');
    const selectorBlock = chatInputSource.slice(
      selectorStart,
      chatInputSource.indexOf('/>', selectorStart) + 2,
    );
    expect(selectorBlock.replace(/\s+/g, ' ')).toContain(
      'onUnifiedSelect={ !sessionId && unifiedPanelActive && onUnifiedDraftSelect ? handleUnifiedDraftSelect : undefined }',
    );
  });

  it('feeds the selector the session/draft wire id as the selected model', () => {
    const selectorStart = chatInputSource.lastIndexOf('<ModelSelector');
    const selectorBlock = chatInputSource.slice(
      selectorStart,
      chatInputSource.indexOf('/>', selectorStart) + 2,
    );
    expect(selectorBlock).toContain('modelId={activeModel}');
    expect(selectorBlock).toContain('effort={activeEffort}');
    expect(selectorBlock).toContain('fastMode={composerSelection.display.fastMode}');
    expect(selectorBlock).toContain('currentSelection={sessionId && runtimeAgentKind ? composerSelection.current : undefined}');
    expect(selectorBlock).not.toContain('rowModelId');
  });

  it('sends null atomic effort for models with no ranks and keeps row Fast', () => {
    const modelStart = chatInputSource.indexOf('const performModelChange = useCallback(');
    const providerStart = chatInputSource.indexOf('const performProviderChange = useCallback(');
    const modelChange = chatInputSource.slice(modelStart, providerStart);
    expect(modelChange).toContain('composeAtomicModelSelection({');
    expect(modelChange).toContain('effort: atomicEffort');
    expect(modelChange).toContain('fastMode: atomicFast');
    expect(modelChange).toContain('resolveRequestedEffort({');

    const providerChange = chatInputSource.slice(
      providerStart,
      chatInputSource.indexOf('const handleProviderChange = useCallback(', providerStart),
    );
    expect(providerChange).toContain('reconciledFast?: boolean');
    expect(providerChange).toContain('reconciledFast !== undefined');
    expect(providerChange).toContain('effort: atomicEffort');
    expect(providerChange).toContain('effort: remoteAtomicEffort');

    expect(chatInputSource).toContain(
      'handleProviderChange(providerId, modelId, effort, undefined, fast)',
    );
  });

  it('reopen snapshot keeps intent model/source together; idle falls back to runtime provider', () => {
    expect(chatInputSource).toContain(
      'const activeProviderId = runtimeEffective || composerSelection.pending ? composerSelection.display.providerId : selectedProviderId;',
    );
    expect(chatInputSource).toContain('modelId={activeModel}');
    expect(chatInputSource).toContain('currentProviderId={activeProviderId}');
    expect(chatInputSource).not.toContain('currentProviderId={selectedProviderId}');
    expect(chatInputSource).toContain('agentSwitchIntent?.target');
    expect(chatInputSource).toContain(
      'const currentAgent = runtimeAgentKind ?? vendorKeyToAgentKind(vendorKey);',
    );
  });

  it('marks route taskEffort only on explicit draft handleEffortChange, not on model or provider switches', () => {
    const effortStart = chatInputSource.indexOf('const handleEffortChange = useCallback(');
    const effortEnd = chatInputSource.indexOf('\n  );\n', effortStart);
    expect(effortStart).toBeGreaterThan(-1);
    expect(effortEnd).toBeGreaterThan(effortStart);
    const effortBlock = chatInputSource.slice(effortStart, effortEnd);
    const draftBranch = effortBlock.slice(effortBlock.lastIndexOf('onEffortDidChange?.(newEffort);'));
    expect(draftBranch).toContain('modelGroups?.taskEffort?.onChange?.(newEffort);');
    expect(effortBlock).toContain('modelGroups?.taskEffort,');

    const modelStart = chatInputSource.indexOf('const performModelChange = useCallback(');
    const handleModelStart = chatInputSource.indexOf('const handleModelChange = useCallback(', modelStart);
    expect(modelStart).toBeGreaterThan(-1);
    expect(handleModelStart).toBeGreaterThan(modelStart);
    const modelBlock = chatInputSource.slice(modelStart, handleModelStart);
    expect(modelBlock).toContain('onEffortDidChange?.(newEffort);');
    expect(modelBlock).not.toContain('taskEffort?.onChange');
    expect(modelBlock).not.toContain('handleEffortChange(');

    const providerStart = chatInputSource.indexOf('const performProviderChange = useCallback(');
    const handleProviderStart = chatInputSource.indexOf('const handleProviderChange = useCallback(', providerStart);
    const handleProviderEnd = chatInputSource.indexOf('\n  );\n', handleProviderStart);
    expect(providerStart).toBeGreaterThan(-1);
    expect(handleProviderStart).toBeGreaterThan(providerStart);
    expect(handleProviderEnd).toBeGreaterThan(handleProviderStart);
    const providerBlock = chatInputSource.slice(providerStart, handleProviderEnd);
    expect(providerBlock).toContain('onEffortDidChange?.(eff, sessionId);');
    expect(providerBlock).not.toContain('taskEffort?.onChange');
    expect(providerBlock).not.toContain('handleEffortChange(');
  });
});
