import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

function readSource(...segments: string[]): string {
  return readFileSync(resolve(process.cwd(), ...segments), 'utf8').replaceAll('\r\n', '\n');
}

describe('history window backfill wiring', () => {
  const source = readSource('app/sessions/[sessionId].tsx');

  it('不变量 1：一轮的身份是单调 seq，取消不可撤销', () => {
    expect(source).toContain('const runSeq = backfillRunSeqRef.current + 1;');
    expect(source).toContain('backfillLatestRunSeqRef.current = runSeq;');
    expect(source).toContain('isCancelled: () => backfillLatestRunSeqRef.current !== runSeq');
    expect(source).toMatch(
      /if \(\s*backfillLatestRunSeqRef\.current !== runSeq\s*\|\| !remoteSessionStore\.isSessionMessageAuthorityCurrent\(messageAuthority\)\s*\) return;/,
    );
    expect(source).toContain('setBackfillInFlightRun((current) => (current?.seq === runSeq ? null : current));');
    expect(source).toContain('const abandonInFlightBackfill = useCallback(() => {');
    expect(source).toContain('backfillRunSeqRef.current += 1;');
    expect(source).toContain('}, [abandonInFlightBackfill, sessionId, connectionEpoch]);');
    const manualEntry = source.slice(
      source.indexOf('const loadEarlierMessages = useCallback'),
      source.indexOf('setLoadingEarlier(true);', source.indexOf('const loadEarlierMessages = useCallback')),
    );
    expect(manualEntry).toContain('abandonInFlightBackfill();');
    expect(source).not.toContain('backfillSessionRef');
    expect(source).not.toContain('backfillInFlightRef');
  });

  it('不变量 2：互斥只挡同一会话，且飞行标记是可观察 state', () => {
    expect(source).toContain('if (loading || loadingEarlier || backfillInFlightRun?.sid === sessionId) return;');
    expect(source).toContain('const [backfillInFlightRun, setBackfillInFlightRun] = useState<{ sid: string; seq: number } | null>(null);');
  });

  it('不变量 3：同步门槛按 session + 连接代，不用屏幕级 lastSyncedAt', () => {
    expect(source).toContain('const SESSION_READ_ACK_DWELL_MS = 200;');
    expect(source).toContain('if (readAckSyncedKey !== `${sessionId}:${connectionEpoch}`) return;');
    expect(source).not.toContain('|| lastSyncedAt === null) return;');
  });

  it('不变量 4：结局分三类，失败绑连接代，cancelled 不记，跳过表取并集', () => {
    expect(source).toContain("if (outcome === 'contiguous') state.contiguous.add(gapKey);");
    expect(source).toContain("else if (outcome === 'failed') state.failed.add(gapKey);");
    expect(source).toContain("else if (outcome !== 'cancelled') state.backfilled.add(gapKey);");
    expect(source).toContain('gapState.failed.clear();');
    expect(source).toContain('existingState?.sid === sessionId');
    expect(source).toContain('state.sid !== sessionIdAtStart || state.epoch !== epochAtStart');
    expect(source).toContain('findHistoryWindowGap(latestMessagesRef.current, consideredKeys)');
    expect(source).toContain('...gapState.contiguous,');
    expect(source).toContain('...gapState.backfilled,');
    expect(source).toContain('...gapState.failed,');
  });

  it('不变量 5：两道预算闸都在，且额度只算翻过页的', () => {
    expect(source).toContain('if (gapState.backfilled.size >= HISTORY_BACKFILL_MAX_GAPS_PER_VISIT) return;');
    expect(source).toContain('if (consideredKeys.size >= HISTORY_GAP_MAX_CONSIDERED_PER_VISIT) return;');
    expect(source).not.toContain('.backfilled.size >= 3');
  });

  it('不变量 6：补齐不写 error / loadingEarlier，锚点行消失即收手', () => {
    const tree = ts.createSourceFile('session.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const effects: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        && node.expression.text === 'backfillHistoryWindowGap') {
        let effect: ts.Node | undefined = node.parent;
        while (effect && !(ts.isCallExpression(effect) && ts.isIdentifier(effect.expression)
          && effect.expression.text === 'useEffect')) effect = effect.parent;
        expect(effect, '补齐调用必须位于受守卫保护的 effect 中').toBeDefined();
        effects.push(effect!.getText(tree));
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    expect(effects).toHaveLength(1);
    const effectSource = effects[0];
    expect(effectSource).toContain('.some((row) => row.id === gap.newerId)');
    expect(effectSource).not.toContain('setError(');
    expect(effectSource).not.toContain('setLoadingEarlier(');
  });

  it('探测页不沿用默认降级阶梯（第一枪就满页则探测白花），翻页页保留降级重试', () => {
    expect(source).toContain('limit === HISTORY_GAP_PROBE_LIMIT ? [HISTORY_GAP_PROBE_LIMIT] : undefined,');
  });
});

it('marks companion replies as read through the gate that closes while the topic list covers the chat', () => {
  expect(readSource('app/sessions/[sessionId].tsx')).toContain(
    'onCompanionReadThrough={companionReadThrough(companionChat, companionTopicsCovering, companionEntry.markReadThrough)}',
  );
});

describe('live stream interruption wiring', () => {
  const source = readSource('src/device-link/DeviceLinkContext.tsx');

  it('订阅被远端 ACK：按真正记进 ACK 表的 topic 生效', () => {
    const sendSubscribe = source.slice(
      source.indexOf('const sendTrackedSubscribe = useCallback'),
      source.indexOf('const probeUnresponsiveDevice'),
    );
    expect(sendSubscribe).toMatch(/const held = markHeldRemoteTopicsSubscribed\(remoteSubscribedTopicsRef\.current, registryRef\.current, deviceId, toSend\);\s*noteSessionLiveStreamsAcked\(held\);/);
    expect(sendSubscribe).toContain("if (held.length > 0) record?.('subscription', 'applied', held.length)");
    expect(sendSubscribe).toContain('.filter((topic) => registryRef.current.hasTopic(deviceId, topic))');
    expect(sendSubscribe).toContain('toSend.every((topic) => registryRef.current.hasTopic(deviceId, topic))');
    expect(sendSubscribe).toContain('await confirmTrackedSubscription({');
    expect(source).toMatch(/\(?topic\)?\s*=>\s*clientRef\.current === client\s*&&\s*presenceAvailableByDeviceRef\.current\.get\(deviceId\) !== false\s*&&\s*!registryRef\.current\.hasTopic\(deviceId, topic\)/);
    expect(source).toMatch(
      /const toSend = shouldSendTopic \? topics\.filter\(shouldSendTopic\) : topics;[\s\S]*client\.invoke\(deviceId, \{\s*channel: DL_UNSUBSCRIBE_CHANNEL,\s*args: \[\{ topics: toSend \}\]/,
    );
  });

  it('peer ACK reset：无 durable owner 时仍保留独立 forced-open 恢复意图', () => {
    expect(source).toContain('const forcedPeerRecoveryIntentRef = useRef(new PeerRecoveryOpenIntentRegistry());');
    expect(source).toMatch(
      /onPeerTransportReset[\s\S]*requestForcedPeerRecovery\(client, deviceId\)[\s\S]*rehydrate\(deviceId\)/,
    );
    expect(source).toMatch(/const rehydrate = \(deviceId\?: string\) => \{\s*catalogRefresh.wake\(deviceId\);\s*return rehydrateWithClient\(client, deviceId\);/);
    expect(source).toContain('resolvePeerRecoveryPlan(');
    expect(source).toContain('for (const deviceId of forcedPeerRecoveryIntentRef.current.deviceIds())');
    expect(source).toContain('forcedPeerRecoveryIntentRef.current.complete(targetDeviceId, forcedGeneration)');
    expect(source).toContain('client.hasPendingRequestsTo(deviceId)');
    expect(source).toContain('!client.isOutboundExplicitlyClosed(deviceId)');
  });

  it('退后台释放 session 订阅：按被释放的会话失效', () => {
    const release = source.slice(
      source.indexOf('const releaseHeavyTopics = ()'),
      source.indexOf('return releases;'),
    );
    expect(release).toContain('noteSessionLiveStreamsInterrupted(heavy);');
  });

  it('离开会话取消订阅：按被释放的会话失效', () => {
    const unsubscribe = source.slice(
      source.indexOf('const unsubscribe = useCallback'),
      source.indexOf('const value = useMemo'),
    );
    expect(unsubscribe).toContain('noteSessionLiveStreamsInterrupted(toSend);');
  });
});

describe("mobileSessionMessageCache.test.ts call-site contracts", () => {
it('does not treat an empty in-memory render snapshot as a cache deletion', () => {
    const source = readSource('src/session/remoteSessionStore.ts');
    const persistStart = source.indexOf(
      "if (!deviceId || !sessionId || retention !== 'regular') return;\n    if (isHistoryViewOwned(deviceId, sessionId)) return;",
    );
    const persistEnd = source.indexOf('const flushPending = () => {', persistStart);
    expect(persistStart).toBeGreaterThanOrEqual(0);
    expect(persistEnd).toBeGreaterThan(persistStart);
    const persistEffect = source.slice(persistStart, persistEnd);
    expect(persistEffect).toContain('if (messages.length === 0) return;');
    expect(persistEffect).toContain('if (!ctx.deviceId || !ctx.sessionId || ctx.messages.length === 0) return;');
    expect(persistEffect).not.toContain('replaceCachedSessionMessages(');
    expect(source).toContain("if (retentionForSession(sessionId) === 'schedule')");
  });
});

describe("remoteSyncTask.test.ts call-site contracts", () => {
function readSessionScreenSource(): string {
  return readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8').replace(/\r\n/g, '\n');
}
it('clears loading when a queued sync is blocked for a newly-created session', () => {
    const source = readSessionScreenSource();
    expect(source).toContain(
      'if (shouldBlockSessionSync(sessionId, deviceId)) {\n      if (!syncRun.isStale()) setLoading(false);\n      return;\n    }',
    );
  });

it('resets loading and closes recovery when the reused screen switches sessions', () => {
    const source = readSessionScreenSource();
    expect(source).toContain(
      'setRewindState({ kind: \'idle\' });\n    setMessageActionBusy(null);\n    setForkModelPickerOpen(false);\n    setLoading(false);',
    );
  });

it('uses the force-reopen callback for subscription and snapshot retries', () => {
    const source = readSessionScreenSource();
    expect(source).toContain(
      'reopenLink: () => syncReopenCoordinator.reopenAfter(subscriptionAttemptVersion)',
    );
    expect(source).toContain(
      'await syncReopenCoordinator.reopenAfter(failedAtVersion);',
    );
    expect(source).toContain(
      'const syncReopenCoordinator = createRemoteSyncReopenCoordinator(',
    );
    expect(source).not.toContain(
      'reopenLink: async () => {\n          await openLink(deviceId);\n        }',
    );
  });

it('applies coordinator context and task changes after render commits', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/device-link/remoteSyncTask.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n');
    expect(source).toContain(
      'useLayoutEffect(() => {\n    taskRef.current = task;\n    coordinatorRef.current?.setContext(contextKey);\n  }, [contextKey, task]);',
    );
    expect(source).not.toContain(
      '  taskRef.current = task;\n  const coordinatorRef =',
    );
    expect(source).not.toContain('coordinatorRef.current.setContext(contextKey);');
  });

it('forwards captured completionToken from the normal mobile conversation read ack and replay', () => {
    const source = readSessionScreenSource();
    expect(source).toContain('const liveActivityAtAck = remoteSessionStore.getSessionLiveActivity(sessionId, deviceId);');
    expect(source).toContain('maker.clearSessionAttention(sessionId, \'explicit\', expectedCompletionToken)');
    expect(source).toMatch(
      /enqueueMobileRemoteAttentionReplay\(\s*deviceId,\s*sessionId,\s*'explicit',\s*incomingEpoch,\s*receiptVersion,\s*expectedCompletionToken,\s*\)/,
    );
  });
});
