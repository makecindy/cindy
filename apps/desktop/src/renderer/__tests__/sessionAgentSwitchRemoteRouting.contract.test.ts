import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';


describe('ChatInput 的入口门控与调用路由', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/renderer/components/new-chat/ChatInput.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const storeSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/lib/makerChatStore.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('切换 IPC 走传输层(远程会话隧道到被控端),不再硬打本机 maker', () => {
    expect(source).toContain('switchApi.switchSessionAgent(');
    expect(source).toContain(': makerApiFor(sourceSessionId);');
    expect(source).not.toContain('window.electronAPI.maker.switchSessionAgent(');
  });

  it('入口按被控端能力位门控:device-link 不再被排除,SSH 远程仍排除', () => {
    expect(source).toContain(
      '!sessionId || !vendorKey || remoteHostId || !sessionAgentSwitchSupported',
    );
    expect(source).toMatch(
      /!unifiedPanelActive &&\s*\n\s*sessionId &&\s*\n\s*vendorKey &&\s*\n\s*!remoteHostId &&\s*\n\s*sessionAgentSwitchSupported/,
    );
    expect(source).toContain('hostCcCaps.capabilities?.supportsSessionAgentSwitch === true');
    expect(source).toContain('hostCcCaps.capabilities.supportsSessionAgentSwitchCas === true');
    expect(source).toContain('hostCodexCaps.capabilities?.supportsSessionAgentSwitch === true');
    expect(source).toContain('hostCodexCaps.capabilities.supportsSessionAgentSwitchCas === true');
    expect(source).toMatch(
      /const hostCcCaps = useAgentCapabilities\(\s*deviceLinkDeviceId \? 'claude-code' : null,\s*deviceLinkDeviceId \?\? undefined,\s*\);/,
    );
    expect(source).toMatch(
      /const hostCodexCaps = useAgentCapabilities\(\s*deviceLinkDeviceId \? 'codex' : null,\s*deviceLinkDeviceId \?\? undefined,\s*\);/,
    );
    expect(source).toContain(
      "hostCcCaps.capabilities?.supportsSessionAgentSwitchCas === true ||\n    hostCodexCaps.capabilities?.supportsSessionAgentSwitchCas === true;",
    );
    const hostSource = readFileSync(
      resolve(process.cwd(), 'src/main/maker-ipc/register.ts'),
      'utf8',
    );
    expect(hostSource).toContain('supportsSessionAgentSwitchCas: true');
  });

  it('lazy-create 从 DB 对齐原子模型选择的 effort 与 Fast,不复用旧排队快照', () => {
    const hostSource = readFileSync(
      resolve(process.cwd(), 'src/main/maker-ipc/sessionOptionsReconciler.ts'),
      'utf8',
    );
    const body = hostSource;
    expect(body).toContain('effort: sessions.effort,');
    expect(body).toContain('fastMode: sessions.fastMode,');
    expect(body).toContain('permissionMode: sessions.permissionMode,');
    expect(body).toContain("co.effort = (row.effort ?? undefined) as CreateOpts['effort'];");
    expect(body).toContain('co.fastMode = (row.fastMode ?? false);');
    expect(body).not.toContain('co.fastMode = !!row.fastMode;');
    expect(body).toContain('co.permissionMode = permissionModeOrAsk(row.permissionMode);');
  });

  it('本地与远程会话打开时都读回 main 权威意图,并经新鲜度守卫过滤过期响应', () => {
    expect(source).toContain('if (!sessionId || remoteHostId || awaitingCreation) return;');
    expect(source).toContain('const switchApi = deviceLinkDeviceId');
    expect(source).toContain('? makerApiForDevice(deviceLinkDeviceId)');
    expect(source).toContain(': makerApiFor(sessionId);');
    expect(source).toContain('.getSessionAgentSwitchIntent(sessionId)');
    expect(source).toContain('isAgentSwitchResponseFresh({');
    expect(source).toContain(
      'makerChatStore.mirrorAgentSwitchIntent(sessionId, authoritativeIntent)',
    );
    expect(source).toContain('nextAgentSwitchWriteSeq(sourceSessionId)');
    expect(source).toContain('makerChatStore.getAgentSwitchIntentRev(sessionId)');
    expect(source).toContain(
      '}, [sessionId, deviceLinkDeviceId, remoteHostId, remoteReconnectEpoch, awaitingCreation]);',
    );
    expect(source).toContain("remoteConnStatus === 'connected'");
  });

  it('切换 ack 走分派决策:发起时捕获写序号与修订号,按分支判定而非一刀切 return', () => {
    expect(source).toContain('const writeSeq = nextAgentSwitchWriteSeq(sourceSessionId);');
    expect(source).toContain(
      'const intentRevAtSend = makerChatStore.getAgentSwitchIntentRev(sourceSessionId);',
    );
    expect(source).toContain('const ackAction = resolveAgentSwitchAckAction({');
    expect(source).toContain("if (ackAction === 'discard') return false;");
    expect(source).toContain("if (ackAction === 'same-engine-reselect') {");
    expect(source).toContain('sameEngineRevision: result.sameEngineRevision,');
    expect(source).toContain('sameEngineSuperseded: result.sameEngineSuperseded,');
  });

  it('切换写入走模块级协调层(串行链与写序号按 session,不随组件卸载归零)', () => {
    expect(source).toContain('const exclusiveTurn = reserveAgentSwitchExclusive(sourceSessionId);');
    expect(source).toContain('await exclusiveTurn.ready;');
    expect(source).toContain('exclusiveTurn.release();');
    expect(source).toContain('const writeSeq = nextAgentSwitchWriteSeq(sourceSessionId);');
    expect(source).toContain('writeSeqNow: getAgentSwitchWriteSeq(sourceSessionId),');
    expect(source).not.toContain('agentSwitchWriteSeqRef');
    expect(source).not.toContain('agentSwitchQueueRef');

    const selectorSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/new-chat/ModelSelector.tsx'),
      'utf8',
    );
    expect(selectorSource).not.toContain('agentSwitchQueueRef');
    expect(selectorSource).toContain(
      'void agentSwitch.onSwitch(targetAgentKind, targetModelId, targetProviderId);',
    );
  });

  it('同引擎重选与前置 invoke 共占一个串行位置，并在用最新 ref 前校验会话', () => {
    const reservation = source.indexOf(
      'const exclusiveTurn = reserveAgentSwitchExclusive(sourceSessionId);',
    );
    const invoke = source.indexOf(
      'await switchApi.switchSessionAgent(',
      reservation,
    );
    const invokeWithoutOptions = source.indexOf('await switchApi.switchSessionAgent(', invoke + 1);
    const scopeGuard = source.indexOf(
      'if (!isSessionScopeCurrent(sourceSessionId, currentSessionIdRef.current)) return false;',
      invoke,
    );
    const reselect = source.indexOf('const applied = providerId', scopeGuard);
    const staleGuard = source.indexOf('if (applied === false) return false;', reselect);
    const release = source.indexOf('exclusiveTurn.release();', reselect);
    expect(reservation).toBeGreaterThanOrEqual(0);
    expect(invoke).toBeGreaterThan(reservation);
    expect(invokeWithoutOptions).toBeGreaterThan(invoke);
    expect(scopeGuard).toBeGreaterThan(invokeWithoutOptions);
    expect(reselect).toBeGreaterThan(scopeGuard);
    expect(staleGuard).toBeGreaterThan(reselect);
    expect(release).toBeGreaterThan(reselect);
  });

  it('同引擎重选把 host 因果 token 带回 SET_MODEL，且遇到 superseded 不落后续状态', () => {
    expect(source).toContain('expectedAgentSwitchRevision?: number');
    expect(source).toContain('expectedAgentSwitchRevision === undefined &&');
    expect(source.split('expectedAgentSwitchRevision === undefined &&')).toHaveLength(3);
    expect(source).toContain('remoteAtomicModelSelectionSupported');
    expect(source).toContain(
      'expectedAgentSwitchRevision !== undefined || remoteAtomicModelSelectionSupported',
    );
    expect(source).toContain('effort: newEffort,');
    expect(source).toContain('effort: targetEffort,');
    expect(source).toContain('fastMode: restoredFast,');
    expect(source).toContain('if (!useAtomicSelection) {');
    expect(source).toContain('if (remoteSetModelResult?.superseded) {');
    expect(source).not.toContain('if (!accepted || remoteSetModelResult?.superseded) {');
    expect(source).toContain('if (setModelResult?.superseded) {');
    expect(source).toContain('result.sameEngineRevision,');
  });

  it('切换意图登记完成前所有发送入口都被同步门禁，组件重挂后 pending 仍可见', () => {
    expect(source).toContain('const agentSwitchInFlight = useSyncExternalStore(');
    expect(source).toContain('const finishAgentSwitchOperation = beginAgentSwitchOperation(');
    expect(source).toContain('finishAgentSwitchOperation();');
    expect(source).toContain('? tryBeginAgentSendDispatch(sourceSessionId)');
    expect(source).toContain('agentSwitchInFlight ||');

    const sendMessage = storeSource.indexOf('function sendMessage(');
    const sendMessageBegin = storeSource.indexOf('return withAgentSendDispatch(', sendMessage);
    const sendUiTrigger = storeSource.indexOf('function sendUiTriggerSent(');
    const uiTriggerBegin = storeSource.indexOf('return withAgentSendDispatch(', sendUiTrigger);
    const retryLastError = storeSource.indexOf('function retryLastError(');
    const retryBegin = storeSource.indexOf(
      'return runAgentDispatchProjectionOperation(',
      retryLastError,
    );
    const compactSession = storeSource.indexOf('function compactSession(');
    const compactBegin = storeSource.indexOf(
      'return runAgentDispatchProjectionOperation(',
      compactSession,
    );
    const resumeQueue = storeSource.indexOf('function resumeQueue(');
    const resumeBegin = storeSource.indexOf('runAgentDispatchProjectionOperation(', resumeQueue);
    const steerMessage = storeSource.indexOf('function steerMessage(');
    const steerBegin = storeSource.indexOf('return withAgentSendDispatch(', steerMessage);
    const steerQueuedMessage = storeSource.indexOf('function steerQueuedMessage(');
    const queuedSteerBegin = storeSource.indexOf(
      'return withAgentSendDispatch(',
      steerQueuedMessage,
    );
    const resendBlockedMessage = storeSource.indexOf('async function resendBlockedMessage(');
    const blockedResendBegin = storeSource.indexOf(
      'const finishAgentSendDispatch = tryBeginAgentSendDispatch(sessionId);',
      resendBlockedMessage,
    );
    const sharedBegin = storeSource.indexOf(
      'const finishAgentSendDispatch = tryBeginAgentSendDispatch(sessionId);',
    );
    const sharedFinish = storeSource.indexOf(
      'return task().finally(finishAgentSendDispatch);',
      sharedBegin,
    );
    expect(sendMessageBegin).toBeGreaterThan(sendMessage);
    expect(uiTriggerBegin).toBeGreaterThan(sendUiTrigger);
    expect(retryBegin).toBeGreaterThan(retryLastError);
    expect(compactBegin).toBeGreaterThan(compactSession);
    expect(resumeBegin).toBeGreaterThan(resumeQueue);
    expect(steerBegin).toBeGreaterThan(steerMessage);
    expect(queuedSteerBegin).toBeGreaterThan(steerQueuedMessage);
    expect(blockedResendBegin).toBeGreaterThan(resendBlockedMessage);
    expect(sharedBegin).toBeGreaterThanOrEqual(0);
    expect(sharedFinish).toBeGreaterThan(sharedBegin);
  });

  it('引用水合期间发送与切换双向互斥，并在真正发送前复核切换状态', () => {
    const sendBegin = source.indexOf('tryBeginAgentSendDispatch(sourceSessionId)');
    const hydrate = source.indexOf('await resolveSessionMessageReferencesForSend(editor);');
    const sendRecheck = source.indexOf(
      'if (sourceSessionId && hasPendingAgentSwitchOperation(sourceSessionId)) return;',
      hydrate,
    );
    const onSend = source.indexOf('result = await onSend(', sendRecheck);
    const sendFinish = source.indexOf('finishAgentSendDispatch();', onSend);
    const sendSelfGuard = source.indexOf(
      'if (sessionId && hasPendingAgentSendDispatch(sessionId)) return;',
    );
    const switchGuard = source.indexOf(
      'if (hasPendingAgentSendDispatch(sessionId)) return false;',
      sendFinish,
    );

    expect(sendSelfGuard).toBeGreaterThanOrEqual(0);
    expect(sendBegin).toBeGreaterThan(sendSelfGuard);
    expect(hydrate).toBeGreaterThan(sendBegin);
    expect(sendRecheck).toBeGreaterThan(hydrate);
    expect(onSend).toBeGreaterThan(sendRecheck);
    expect(sendFinish).toBeGreaterThan(onSend);
    expect(switchGuard).toBeGreaterThan(sendFinish);
    expect(source).toContain(
      'runtimeControlsDisabled || settingsLocked || agentSendDispatchInFlight || agentSwitchInFlight',
    );
  });

  it('远程分支用稳定 deviceId 直连隧道:relay 瞬时重连会清空 sessionId→deviceId 索引', () => {
    expect(source).toContain('const switchApi = deviceLinkDeviceId');
    expect(source).toContain('? makerApiForDevice(deviceLinkDeviceId)');
    expect(source).toContain(': makerApiFor(sourceSessionId);');
  });

  it('远程只切模型沿用当前 provider,避免 JSON optional 占位清除来源', () => {
    const start = source.indexOf('const performModelChange = useCallback(');
    const end = source.indexOf('const handleModelChange = useCallback(', start);
    const body = source.slice(start, end);
    expect(body).toMatch(
      /remoteMaker\.setModel\(\s*sessionId,\s*newModelId,\s*selectedProviderId,\s*expectedAgentSwitchRevision,/,
    );
  });

  it('await 返回后做会话作用域校验:旧会话响应不得借最新 ref 写进当前会话', () => {
    expect(source).toContain(
      'if (!isSessionScopeCurrent(sourceSessionId, currentSessionIdRef.current)) return false;',
    );
    expect(source).toContain(
      'cancelled: cancelled || !isSessionScopeCurrent(sessionId, currentSessionIdRef.current),',
    );
  });

  it('切换事务返回真实结果:失败 / 被拒返 false,登记成功才返 true', () => {
    const start = source.indexOf('const performAgentSwitch = useCallback(');
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(
      start,
      source.indexOf('const performAgentSwitchRef = useRef(', start),
    );
    expect(body).toContain('): Promise<boolean> => {');
    expect(body).toContain('if (!sessionId || settingsLocked) return false;');
    expect(body).toContain('if (hasPendingAgentSendDispatch(sessionId)) return false;');
    expect(body).toContain("if (ackAction === 'discard') return false;");
    expect(body).toContain('if (applied === false) return false;');
    expect(body).toMatch(/\} catch \(err\) \{[\s\S]*?return false;\s*\} finally \{/);
    expect(body.match(/return true;/g)?.length).toBe(2);
    expect(body).toContain('return isAgentSwitchEchoConfigConsistent({');
    expect(body).toContain('requestedEffort: newEffort,');
    expect(body).toContain('requestedFastMode: targetFast,');
  });

  it('统一面板的跨引擎回调 await 并透传事务结果,不再返回「确认框过了」', () => {
    const helperStart = source.indexOf('const performCrossEngineSelect = useCallback(');
    expect(helperStart).toBeGreaterThan(-1);
    const filterStart = source.indexOf('const sessionEngineFilter = useMemo(', helperStart);
    expect(filterStart).toBeGreaterThan(-1);
    const helperBody = source.slice(helperStart, filterStart);
    const filterBody = source.slice(filterStart, source.indexOf('}, [', filterStart));
    expect(filterBody).toContain('runtimeAgent: runtimeAgentKind ?? undefined,');
    expect(filterBody).toContain('performCrossEngineSelect(args)');
    expect(helperBody).toContain('const applied = await performAgentSwitchRef.current(');
    expect(helperBody).toContain('return applied;');
    expect(helperBody).not.toContain('void performAgentSwitchRef.current(');
    expect(helperBody).not.toContain('return true;');
    expect(helperBody).toContain('if (applied) {');
    expect(helperBody).toContain('setSessionFavoriteAnchor(');
  });

  it('ack 判定带上「当前权威值就是本次登记那一份」,意图期改选一律 await 并透传结果', () => {
    expect(source).toContain('registeredIntentMatchesCurrent,');
    expect(source).toContain('registeredIntent.target === targetAgentKind');
    expect(source).toContain('registeredIntent.model === newModelId');
    expect(source).toContain('registeredIntent.providerId === providerId');
    expect(source).toContain('providerId === null ||');
    expect(source).toContain('if (!registeredIntentMatchesCurrent) {');
    expect(source).not.toContain('appliedProviderId');
    expect(source).toContain(
      'const authoritative = registeredIntentMatchesCurrent ? registeredIntent : null;',
    );
    expect(source).toContain(
      'const syncedEffort = authoritative ? authoritative.effort : newEffort;',
    );
    expect(source).toContain(
      'const syncedFast = authoritative ? authoritative.fastMode : targetFast;',
    );
    expect(source).toContain(
      'const syncedProviderId = authoritative ? authoritative.providerId : providerId;',
    );
    expect(source).toContain('activeProviderId: syncedProviderId,');
    expect(source).toContain('memoryProviderId: syncedProviderId,');
    expect(source).not.toContain('void performAgentSwitch(');
    expect(source).toContain(
      'return await performAgentSwitch(intent.target, newModelId, null, {',
    );
    expect(source).toContain('intent.effort ? { effort: intent.effort as Effort }');
  });

  it('ModelSelector 的保命锁不被 disabled 压穿(两个 popover 分支同一表达式)', () => {
    const selectorSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/new-chat/ModelSelector.tsx'),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const matches = selectorSource.match(/open=\{open \|\| keepOpenForAgentSwitch\}/g) ?? [];
    expect(matches).toHaveLength(2);
    expect(selectorSource).not.toContain('(open || keepOpenForAgentSwitch) && !disabled');
    expect(selectorSource).not.toContain('(open && !disabled) || keepOpenForAgentSwitch');
    expect(selectorSource).toContain('setOpenWithoutAutoRefresh(configuring || applied === false)');
    expect(selectorSource).toContain(
      'args.dismiss === false ? (onProviderConfigure ?? onProviderChange) : onProviderChange;',
    );
    expect(selectorSource).toContain(
      "providerWriter(args.providerId, args.wireModelId, args.effort ?? '', args.config.fast)",
    );
  });

  it('会话传入历史收藏 uid，由统一面板校验完整配置后显示选中态', () => {
    expect(source).toContain('sessionFavoriteAnchor?.uid ?? null');
    expect(source).not.toContain('sessionFavoriteAnchor.wireModelId === activeModel');
  });

  it('跨引擎选中拿任务真实引擎比,不拿意图目标', () => {
    const actions = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/new-chat/useUnifiedRowActions.ts'),
      'utf8',
    );
    expect(actions).toContain('const runtimeAgent = sessionEngineFilter?.runtimeAgent;');
    expect(actions).not.toContain(
      'const runtimeAgent = sessionEngineFilter?.runtimeAgent ?? sessionAgent;',
    );
    expect(actions).toContain('if (runtimeAgent === undefined) return true;');
    expect(actions).toContain('shouldCrossEngine(config.agent)');
    expect(actions).toContain('pendingSwitch');
    expect(actions).toContain('favoriteCopyIsLive');
    expect(actions).not.toContain('config.agent !== sessionAgent');
  });

  it('打开选单只滚动选中行,不把焦点从搜索框抢走', () => {
    const panel = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/new-chat/UnifiedModelPanel.tsx'),
      'utf8',
    );
    const ensure = panel.slice(
      panel.indexOf('const ensureSelectedVisible = useCallback'),
      panel.indexOf('  useEffect(() => {', panel.indexOf('const ensureSelectedVisible = useCallback')),
    );
    expect(ensure).not.toContain('row.focus');
    expect(ensure).toContain('computeSelectedRowScrollTop');
  });

  it('preserves Orca role and remote-worker provenance across the view and composer', () => {

    const remoteOptions = source.slice(source.indexOf('const sessionRemoteAgentOptions ='),
      source.indexOf('// composer pill 尾部引擎小标'));

    expect(source).not.toContain('sessionOrcaRole === null &&');

    expect(remoteOptions).toContain('    sessionOrcaRole,');

    expect(remoteOptions).toContain('    sessionOrcaRemoteWorker,');

    const viewSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/features/cc-agent/CCAgentSessionView.tsx'),
      'utf8',
    );

    expect(viewSource).toContain(
      'sessionOrcaRole={session ? (session.orcaRole ?? null) : undefined}',
    );

    expect(viewSource).toContain('sessionOrcaRemoteWorker={!!session?.orcaRemoteLead}');
  });
});


describe('CCAgentSessionView 上下文环压缩入口按 agent 能力分流(#1927)', () => {
  const viewSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/features/cc-agent/CCAgentSessionView.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('onCompact 门控:通道存在 + compact-session 排除 SSH 远程及 running', () => {
    expect(viewSource).toContain('compactChannel !== null');
    expect(viewSource).toContain("!(compactChannel === 'compact-session' && !!session?.remoteHostId)");
    expect(viewSource).toContain(
      "!(compactChannel === 'compact-session' && agentStatus.isRunning)",
    );
  });

  it('compact-session 分支:粘滞路由 + 确认框后重新分流 + 失败反馈', () => {
    expect(viewSource).toContain("if (channelNow === 'compact-session') {");
    expect(viewSource).toContain(
      "if (sourceCompactChannel === 'claude-input' && !sourceSession.workingDir) return;",
    );
    expect(viewSource).toContain('const sourceSessionId = sourceSession.id;');
    expect(viewSource).toContain('const maker = makerApiForSticky(sourceSessionId);');
    expect(viewSource).toContain('await maker.compactSession(sourceSessionId)');
    expect(viewSource).toContain('const committedSessionId = sessionId ?? null;');
    expect(viewSource).toContain('compactRequestGuard.setCurrentSession(committedSessionId)');
    expect(viewSource).toContain('const begun = compactRequestGuard.tryBegin(sourceSessionId);');
    expect(viewSource).toContain('if (!begun) return;');
    expect(viewSource).toContain('compactRequestGuard.isCurrent(sourceSessionId, begun.epoch)');
    expect(viewSource).toContain('begun.release();');
    expect(viewSource).toContain("toast.warning(t('ccAgent.sidebar.sessionMenu.compactFailed'))");
  });

  it('claude-code 分支保持 inputCoordinator compactSession(model,...),不误入 compact-session', () => {
    const csStart = viewSource.indexOf("if (channelNow === 'compact-session')");
    expect(csStart).toBeGreaterThan(-1);
    const csEnd = viewSource.indexOf('return;', csStart);
    const csBranch = viewSource.slice(csStart, csEnd);
    expect(csBranch).not.toContain('await compactSession(');
    expect(viewSource).toContain('const compactChannelRef = useRef(compactChannel);');
    expect(viewSource).toContain('compactChannelRef.current = compactChannel;');
    expect(viewSource).toContain('const channelNow = compactChannelRef.current;');
    expect(viewSource).toContain('if (channelNow === null) return;');
    expect(viewSource).toContain('const sessionRef = useRef(session);');
    expect(viewSource).toContain('sessionRef.current = session;');
    expect(viewSource).toContain('const sessionNow = sessionRef.current;');
    expect(viewSource).toContain("if (channelNow !== 'claude-input') return;");
    expect(viewSource).toContain('if (!sessionNow?.workingDir) return;');
    expect(viewSource).toContain('sessionNow.model,');
    expect(viewSource).toContain('const isRunningRef = useRef(agentStatus.isRunning);');
    expect(viewSource).toContain('isRunningRef.current = agentStatus.isRunning;');
    expect(viewSource).toContain(
      "if (channelNow === 'compact-session' && isRunningRef.current) return;",
    );
  });
});
