import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8').replace(/\r\n/g, '\n');
}

describe('new task remote Agent wiring', () => {
  it('lists remote and shared providers and creates the task with the Agent there', () => {
    const source = readSource('app/sessions/new.tsx');
    // 被控电脑支持远程 Agent 时,模型列表接上其他电脑与分享的供应商;被控电脑支持给 Worker 选 Agent
    // 位置时协同草稿与之不互斥,旧被控电脑仍互斥。
    expect(source).toContain('const { catalogs: remoteAgentCatalogs, settled: remoteAgentCatalogsSettled } = useRemoteAgentCatalogsWithStatus({');
    expect(source).toContain('...(remoteAgentSupported && (!collabDraft || workerAgentLocationSupported)');
    expect(source).toContain('catalogs: remoteAgentCatalogs,\n                selectedDeviceId: remoteAgentPick?.deviceId ?? null,');
    // 供应商组:组里其他电脑收进组那一项(按被控电脑的目录比)。
    expect(source).toContain('hostDeviceId: selectedDeviceId,');
    expect(source).toContain('&& (remoteAgentPick === null || workerAgentLocationSupported);');
    expect(source).toContain('&& capabilities?.supportsOrcaWorkerAgentDevice === true;');
    // 选中远程行单独记;选本机行清掉。
    const select = source.slice(source.indexOf('const selectUnifiedModel = useCallback'), source.indexOf('const selectFlatModel'));
    expect(select).toContain('const remoteDeviceId = source?.deviceId ?? null;');
    expect(select).toContain('setRemoteAgentChoice({');
    expect(select).toContain('setRemoteAgentChoice(null);');
    // 普通创建与目标模式都把远程选择落进草稿,且不按被控电脑的目录 / 登录拦。
    expect(source.split('applyRemoteAgentPick(draft, remoteAgentPick)')).toHaveLength(3);
    const remoteSourceGuard = 'const runGuard = () => (effectiveDraft.agentDeviceId || effectiveDraft.pluginEngine';
    expect(source).toContain(remoteSourceGuard + ' || resolveModelRoute) ? Promise.resolve({');
    expect(source).toContain(remoteSourceGuard + ') ? Promise.resolve({');
    expect(source).toContain('confirmUnauthenticated: routedDraft.agentDeviceId || routedDraft.pluginEngine');
    expect(source).toContain('confirmUnauthenticated: effectiveDraft.agentDeviceId');
    expect(source).toContain("agentAuthVerdict === 'unauthenticated' || remoteAgentPick");
    // 恢复的远程位置与插件引擎拆分行为由 newSessionDraftRecovery.test.ts 直接调用生产
    // restoreNewSessionDraft 覆盖；这里保留页面接入，防止恢复时漏掉被控电脑身份或插件引擎状态。
    expect(source).toMatch(/restoreNewSessionDraft\(\s*\{\s*setRemoteAgentChoice,\s*setPluginEngineChoice,/);
  });
});

describe('session Agent switch UI wiring', () => {
  // L342 protocol/ordering guard. Dropping a screen call site's protection
  // lets an older host patch replace a newer in-flight pick. The real frame
  // and pending-write behavior are covered in historyViewProvider.test.tsx.
  it('protects both model pickers until their optimistic settings writes settle', () => {
    const source = readSource('app/sessions/[sessionId].tsx');
    const routeControls = source.slice(source.indexOf('const runControlAction = useCallback'),
      source.indexOf('const writeSessionAgentSwitchIntent = useCallback'));
    expect(routeControls).toMatch(/if \(opts\?\.protectModelSelection\) \{\s*releaseModelWrite = sessionPendingWrites\.track\(sessionId, Object\.keys\(optimisticPatch\)\);/);
    expect(routeControls).toMatch(/finally \{\s*releaseModelWrite\?\.\(\);/);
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
    const modelAccess = source.slice(source.indexOf('const canConfigureSessionModel'), source.indexOf('// 共享模型自造'));
    expect(modelAccess).toContain('canUseRemoteSessionControls');
    expect(modelAccess).toContain('!isSharedTaskPeer(deviceId)');
    expect(source).toContain('disabled={controlBusy || !canConfigureSessionModel}');
    expect(source).toContain('visible={modelSheetOpen && canConfigureSessionModel}');
    expect(source).toContain('if (!canConfigureSessionModel) setModelSheetOpen(false);');
    for (const [start, end] of [
      ['const setComposerModel', '// 选行 = 原子切'],
      ['const changeComposerSelectedEffort', 'const changeComposerSelectedFastMode'],
      ['const changeComposerSelectedFastMode', 'const toggleComposerModelPicker'],
      ['const toggleComposerModelPicker', '// 账号限额按需拉取'],
    ]) {
      const handler = source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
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
    // 回读的权威意图拆成内置 / 插件引擎两个字段(sessionAgentSwitchIntentPatch)。
    expect(source).toContain('remoteSessionStore.applySessionPatch(deviceId, sessionId, sessionAgentSwitchIntentPatch(result))');
    expect(source).toContain('agentSwitch={sessionAgentSwitchSupported ? {');
    expect(source).toContain('targetAgentKind: modelSheetAgentKind');
    expect(source).toContain('...(agentSwitchIntent ? { agentSwitchIntent: null } : {})');
  });

  it('lists other computers in the model sheet and stages explicit moves while keeping the host capability gates', () => {
    const source = readSource('app/sessions/[sessionId].tsx');
    const writerStart = source.indexOf('const writeSessionAgentSwitchIntent = useCallback');
    const writer = source.slice(writerStart, source.indexOf('// Context 面板', writerStart));
    // 唯一写出口把 intent 的位置作为第 7 参转给被控端;没有位置时不发(旧 6 参 wire)。
    expect(writer).toContain('nextIntent.agentDeviceId !== undefined');
    expect(writer).toContain('? { agentDeviceId: nextIntent.agentDeviceId }');
    // Orca 可以切 Agent；Lead / 本机 Worker 要被控电脑声明 supportsOrcaAgentRelocation 才能挪运行位置，
    // 运行设备 Worker 要声明 supportsOrcaRemoteWorkerAgentRelocation(2026-11-12)；共享任务访客始终不能挪。
    expect(source).toContain('const agentLocationMovable = sessionAgentSwitchSupported');
    const locationGate = source.slice(source.indexOf('const agentLocationMovable ='),
      source.indexOf('/** Agent 现在所在的电脑'));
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
    // 旧被控端(没声明运行设备 Worker 换位置)仍不开放，避免点了被拒。
    expect(movable(worker)).toBe(false);
    expect(movable(worker, relocation)).toBe(false);
    expect(movable({ ...worker, orcaRemoteLead: { ...worker.orcaRemoteLead, releasedAt: 1 } })).toBe(false);
    // 声明后运行设备 Worker(含已结束协同的)与普通任务一样可换电脑。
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
    // 模型列表另列其他电脑的供应商,选中态跟着下一条消息时 Agent 所在的电脑。
    expect(source).toContain(
      'catalogs: modelSheetRemoteCatalogs,\n                    selectedDeviceId: nextAgentDeviceId,',
    );
    // 供应商组:归组的任务在组那一项里选模型留在此刻运行的那台;挂着换电脑的意图时不按组显示。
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
      // 位置受限的任务不能借任一选择入口把 Agent 挪出许可范围。
      expect(selector).toContain('resolveAgentLocationPick({');
      expect(selector).toContain('movable: agentLocationMovable,');
      expect(selector).toContain('if (!location) return');
      expect(selector.indexOf('writeSessionAgentSwitchIntent(')).toBeGreaterThan(-1);
      expect(selector.indexOf('writeSessionAgentSwitchIntent(')).toBeLessThan(
        selector.indexOf('setComposerModel('),
      );
    }
    // 被控电脑自己的列表(旧版 / 扁平)只来自被控电脑。
    expect(rowSelector).toContain('catalogDeviceId: null,');
    expect(flatSelector).toContain('catalogDeviceId: null,');
    expect(unifiedSelector).toContain('const catalogDeviceId = source?.deviceId ?? null;');

    // 已登记换位置时,推理强度 / Fast 改的是 intent 本身(带着位置),不是 setEffort / setFastMode。
    const toggles = source.slice(
      source.indexOf('const changeComposerSelectedEffort'),
      source.indexOf('const toggleComposerModelPicker'),
    );
    expect(toggles.match(
      /\(pluginEngineTask \|\| modelSelectionUsesWindowIntent \|\| orcaModelSelectionUsesIntent \|\| modelSheetAgentKind !== sessionAgentKind \|\| intentChangesAgentLocation\(agentSwitchIntent\)\)/g,
    )).toHaveLength(2);

    // 模型药丸按 Agent 所在电脑的目录显示,带远程标记;读屏标签读出那台电脑。
    expect(source).toContain('providers: composerAgentCatalog.providers,');
    expect(source).toContain('remote={Boolean(nextAgentDeviceId)}');
    expect(source).toContain('accessibilityLabel={composerRuntimeAccessibilityLabel}');
  });

  it('uses the browsed Agent capabilities and selection in the shared model sheet', () => {
    const source = readSource('app/sessions/[sessionId].tsx');
    expect(source).toContain('agentKind={modelSheetAgentKind}');
    expect(source).toContain('capabilities={modelSheetCapabilities}');
    expect(source).toContain('flatOptions={orcaRemoteAgentDeviceId ? [] : modelSheetRuntimeOptions.modelOptions}');
    expect(source).toContain('providers={orcaRemoteAgentDeviceId ? [] : composerDeviceProviders.providers}');
    expect(source).toContain('providersUnsupported={orcaRemoteAgentDeviceId ? false : composerDeviceProviders.unsupported}');
    expect(source).toContain('...(agentLocationMovable || orcaRemoteAgentDeviceId');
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
    const alertHelper = source.slice(
      source.indexOf('const showRemoteModelWindowUnsupported = useCallback'),
      helperStart,
    );
    const helper = source.slice(
      helperStart,
      source.indexOf('// 选行 = 原子切', helperStart),
    );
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
    // Read-only guest guard plus the two legacy window-switch rejection paths.
    expect(helper.match(/return false;/g)).toHaveLength(3);
    expect(helper).not.toContain('setError(');
    expect(controlAction).toContain('applied === false && rollbackPatch && deviceId');
    expect(controlAction).toContain('setError(formatRemoteError(err));');
  });
});

// guard: Permission ownership: bot-owned session controls remain host-only while user send/stop remain usable.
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
    const modelAccess = source.slice(source.indexOf('const canConfigureSessionModel'), source.indexOf('// 共享模型自造'));
    expect(modelAccess).toContain('canUseRemoteSessionControls');
    expect(modelAccess).toContain('!isSharedTaskPeer(deviceId)');
    const modelPicker = source.slice(source.indexOf('const toggleComposerModelPicker'), source.indexOf('// 账号限额按需拉取'));
    expect(modelPicker).toContain('if (!canConfigureSessionModel)');
    expect(modelPicker).toContain('setModelSheetOpen(false);');
    expect(source).toContain('{renderComposerAttachmentButton()}');
    expect(source).toContain('{renderComposerInlineStop()}');
  });
});

// guard: protocol-compatibility.md: never advertise a confirmation handshake the mobile controller cannot honor.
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
