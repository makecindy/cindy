import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { SessionSendOptions, UserMessage } from '@cindy/maker-core';
import {
  buildForkOriginHandoff,
  buildHandoff,
  buildUserReplayHandoff,
  composeForkOriginHandoff,
  createAgentHandoffPendingRegistry,
  estimateHandoffTokens,
  type BuildHandoffOptions,
} from '../agentHandoff';
import {
  createMakerSendTransaction,
  type MakerSendTransactionDeps,
  type MakerSendTransactionSession,
} from '../makerSendTransaction';
import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  performSessionAgentSwitch,
  type AgentSwitchBoundaryContent,
  type AgentSwitchSessionRow,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../sessionAgentSwitchHandler';

type Engine = 'claude-code' | 'codex' | 'pi' | 'acp';
type DbKind = 'cc' | 'codex' | 'pi' | 'acp';
const DB_KIND: Record<Engine, DbKind> = { 'claude-code': 'cc', codex: 'codex', pi: 'pi', acp: 'acp' };
const PROVIDER: Record<Engine, string> = {
  'claude-code': 'fixture-claude',
  codex: 'fixture-codex',
  pi: 'fixture-pi',
  acp: 'acp-plugin:_ns__local__fixture:engine',
};
const WINDOW = 100_000;
const NOTICE = 'Earlier records omitted.\n\n== End of handoff note; the user\'s new message follows ==';
const LATEST_REQUEST = 'Latest request: keep the export button disabled until validation passes.';
const LATEST_REPLY = 'Latest reply: validation is wired, the export button is still pending.';
const history = [
  ...Array.from({ length: 60 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `Earlier record ${index}. ${'ordinary discussion of the import screen '.repeat(60)}`,
    createdAt: index + 1,
    rowid: index + 1,
  })),
  { role: 'user', content: LATEST_REQUEST, createdAt: 101, rowid: 101 },
  { role: 'assistant', content: LATEST_REPLY, createdAt: 102, rowid: 102 },
];

async function switchThenSend(input: string, options: {
  from?: Engine;
  to?: Engine;
  parkedTokens?: number | null;
  resumeFails?: boolean;
  messages?: { role: string; content: unknown; createdAt: number; rowid: number; clientId?: string }[];
  window?: number;
  forkParentId?: string;
  retryClientId?: string;
} = {}) {
  const { from = 'claude-code', to = 'codex', parkedTokens, resumeFails, messages = history, window = WINDOW, forkParentId, retryClientId } = options;
  const row = {
    id: 's1', agentKind: DB_KIND[from], model: 'source-model', providerId: PROVIDER[from],
    status: 'active', remoteHostId: null, orcaRole: null, sdkSessionId: 'native-source',
    source: 'desktop', permissionMode: 'default',
  } as AgentSwitchSessionRow;
  const boundaries: AgentSwitchBoundaryContent[] = [];
  const markConsumed = vi.fn();
  const handoffs = createAgentHandoffPendingRegistry(async () => null, markConsumed,
    forkParentId ? async () => handoff => composeForkOriginHandoff(forkParentId, handoff) : undefined);
  const switchDeps: MakerSessionAgentSwitchHandlerDeps = {
    getSessionRow: async () => row,
    getLiveSession: () => ({ isTurnRunning: () => false }),
    closeSession: async () => {},
    listMessagesForHandoff: async () => messages,
    findParkedEngineSession: async () => parkedTokens === undefined ? null : {
      sdkSessionId: 'native-parked', watermarkCreatedAt: 40, watermarkRowid: 40,
      ...(parkedTokens === null ? {} : { parkedContextTokens: parkedTokens }),
    },
    applyAgentSwitchToDb: async (_id, patch) => { Object.assign(row, patch); },
    setSessionProvider: () => {},
    insertBoundaryMessage: async (_id, content) => { boundaries.push(content); return 'boundary-1'; },
    applyResumeFallbackAtomically: async (_id, _boundary, content) => { boundaries.push(content); },
    setPendingHandoff: (id, text, generation, replay, opts) => handoffs.set(id, text, generation, replay, opts),
    readPendingHandoffGeneration: id => handoffs.readGeneration(id),
    bootstrapSwitchedSession: async () => { if (resumeFails) throw new Error('native history unavailable'); },
    withCloseSuppressed: (_id, run) => run(),
    assertModelRouteUsable: async () => undefined,
    admitPluginEngineTarget: target => ({
      model: target.model, effort: '', permissionMode: 'default', fastMode: false, engineName: 'Fixture engine',
    }),
    describePluginEngine: providerId => providerId === PROVIDER.acp ? 'Fixture engine' : null,
    resolveHandoffWindow: async () => window,
    resolveLocalPluginHandoffWindow: () => window,
    pendingSwitches: createPendingAgentSwitchRegistry(),
    log: { info: vi.fn(), warn: vi.fn() },
  };
  const send = vi.fn(async (_message: UserMessage | string, opts?: SessionSendOptions) => {
    await opts?.beforeProviderStart?.();
    await opts?.onAccepted?.();
    opts?.onDispatching?.();
    return { accepted: true as const };
  });
  const session = {
    id: row.id, instanceId: 'instance-1', agentKind: to, workDir: '/repo', remoteHostId: null,
    stablePermissionModeState: { mode: 'ask', generation: 0 },
    stablePlanModeState: { enabled: false, generation: 0 },
    isTurnRunning: () => false, send,
  } as MakerSendTransactionSession;
  const sendDeps: Partial<MakerSendTransactionDeps> = {
    planOrcaRosterNote: async () => null,
    getResolvedMainLocale: () => 'en',
    getMainClassicalStyle: () => 'plain',
    readMcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume: () => {} }),
    getSession: () => session,
    closeSession: async () => {},
    closeSessionIfCurrent: async () => {},
    getSessionMeta: async () => ({ title: 'Fixture' }),
    ensureRemoteReadyForSessionStart: async () => {},
    checkWorkDirExists: async () => true,
    statDirectory: async () => ({ isDirectory: () => true }),
    buildCreateOptsWithStderr: opts => opts,
    synthesizeOrcaVendorOptionsFromDb: async () => false,
    markOrcaRoleIfNeeded: async () => {},
    withRehydrateCloseSuppressed: async (_id, run) => run(),
    isOrcaMcpHydrated: () => true,
    readSessionExtraDirsFromDb: async () => [],
    readSessionWorkingDirFromDb: async () => null,
    readSessionWorkingDirState: async () => ({ exists: false, workingDir: null }),
    prepareSendUserMessage: async (_id, message) => message as UserMessage | string,
    createDbMessage: async () => {},
    previewUserPrompt: () => {},
    dispatchUserPromptPreview: () => {},
    commitUserPromptPreview: () => {},
    rollbackUserPromptPreview: () => {},
    isSessionRunningError: () => false,
    applyPendingAgentSwitch: (id, opts) => applyPendingAgentSwitchIfIdle(switchDeps, id, opts),
    peekPendingHandoff: (id, retryId) => handoffs.peek(id, retryId),
    consumePendingHandoff: id => handoffs.consume(id),
    log: { info: vi.fn(), warn: vi.fn() },
  };
  await performSessionAgentSwitch(switchDeps, {
    sessionId: row.id, targetAgentKind: to, model: 'target-model', providerId: PROVIDER[to],
  });
  const result = await createMakerSendTransaction(sendDeps as MakerSendTransactionDeps).sendToAgentAccepted(
    row.id, input, undefined, {
      persistUserMessage: { clientId: retryClientId ?? 'input-1', content: input },
      ...(retryClientId ? { retryUserClientId: retryClientId } : {}),
    },
  );
  expect(result).toMatchObject({ accepted: true });
  const message = send.mock.calls[0]![0];
  const wire = typeof message === 'string' ? message : String(message.content);
  return { wire, boundary: boundaries.at(-1)!, markConsumed };
}

const pairs = (['claude-code', 'codex', 'pi', 'acp'] as const).flatMap(from =>
  (['claude-code', 'codex', 'pi', 'acp'] as const).filter(to => to !== from).map(to => ({ from, to })));

const base64Lines = (length: number) =>
  Array.from({ length: Math.ceil(length / 88) }, (_, index) =>
    createHash('sha512').update(String(index)).digest('base64')).join('\n').slice(0, length);

describe('handoff when a long message follows an engine switch', () => {
  it.each(pairs)('tells $to that records from $from were omitted', async ({ from, to }) => {
    const input = 'a'.repeat(65_000);
    const { wire, boundary, markConsumed } = await switchThenSend(input, { from, to });
    expect(boundary).toMatchObject({
      handoff: NOTICE, handoffTokens: 34, handoffCoverage: 'condensed', consumed: false,
    });
    expect(wire).toBe(`${NOTICE}\n\n${input}`);
    expect(markConsumed).toHaveBeenCalledOnce();
  });

  it.each([0, 1, 33, 34, 35])('uses the same notice when %i tokens remain for history', async (remaining) => {
    const input = 'a'.repeat(65_000 - remaining);
    const { wire, boundary } = await switchThenSend(input);
    expect(boundary).toMatchObject({ handoff: NOTICE, consumed: false });
    expect(wire).toBe(`${NOTICE}\n\n${input}`);
  });

  it.each([99_900, 120_000])('adds only the notice beside %i characters of dense input', async (length) => {
    const input = '字'.repeat(length);
    const { wire, boundary } = await switchThenSend(input);
    expect(boundary).toMatchObject({ handoff: NOTICE, consumed: false });
    expect(wire).toBe(`${NOTICE}\n\n${input}`);
  });

  it('adds only the notice when both the history and the input are long base64 text', async () => {
    const encoded = base64Lines(54_037);
    const { wire, boundary } = await switchThenSend(encoded, {
      window: 76_000, messages: [{ role: 'user', content: encoded, createdAt: 1, rowid: 1 }],
    });
    expect(boundary).toMatchObject({ handoff: NOTICE, consumed: false });
    expect(wire).toBe(`${NOTICE}\n\n${encoded}`);
  });

  it('counts a message that holds only an attachment as history', async () => {
    const { boundary } = await switchThenSend('a'.repeat(65_000), {
      messages: [{
        role: 'user', createdAt: 1, rowid: 1,
        content: JSON.stringify({ text: '', files: [{ kind: 'file', name: 'spec.pdf', path: '/repo/spec.pdf' }] }),
      }],
    });
    expect(boundary).toMatchObject({ handoff: NOTICE, consumed: false });
  });

  it.each([
    { parkedTokens: undefined, length: 64_960 },
    { parkedTokens: undefined, length: 65_000 },
    { parkedTokens: 40_000, length: 29_800 },
    { parkedTokens: 40_000, length: 29_960 },
    { parkedTokens: 40_000, length: 60_000 },
    { parkedTokens: 0, length: 23_800 },
    { parkedTokens: null, length: 23_960 },
  ])('adds nothing without records to hand over (parked: $parkedTokens, input: $length)', async ({ parkedTokens, length }) => {
    const input = '字'.repeat(length);
    const { wire, boundary, markConsumed } = await switchThenSend(input, {
      parkedTokens, messages: parkedTokens === undefined ? [] : history.slice(0, 40),
    });
    expect(boundary).toMatchObject({ handoff: '', handoffCoverage: 'complete', consumed: true });
    expect(wire).toBe(input);
    expect(markConsumed).not.toHaveBeenCalled();
  });

  it('still says nothing happened while away when that note fits', async () => {
    const { boundary } = await switchThenSend('hi', { parkedTokens: 40_000, messages: history.slice(0, 40) });
    expect(boundary.handoff).toContain('== No new messages while you were away ==');
  });

  it('keeps the fixed notice as is in a forked task', async () => {
    const forkParentId = '00000000-0000-4000-8000-000000000000';
    const input = '字'.repeat(99_900);
    const { wire } = await switchThenSend(input, { forkParentId });
    expect(wire).toBe(`${NOTICE}\n\n${input}`);
    const roomy = await switchThenSend('hi', { forkParentId });
    expect(roomy.wire).toContain(forkParentId);
    expect(roomy.wire).toContain(LATEST_REQUEST);
  });

  describe('retrying a refused message in a forked task', () => {
    const forkParentId = '00000000-0000-4000-8000-000000000000';
    const retryClientId = 'refused';
    const refused = (content: string) => [
      { role: 'user', clientId: retryClientId, content, createdAt: 201, rowid: 201 },
      { role: 'error', content: { reason: 'provider-safety-refusal', message: 'Blocked' }, createdAt: 202, rowid: 202 },
    ];

    it('sends only the message when it is the whole history and fills the window', async () => {
      const input = '字'.repeat(100_000);
      const { wire, boundary, markConsumed } = await switchThenSend(input, {
        forkParentId, retryClientId, messages: refused(input),
      });
      expect(boundary).toMatchObject({ handoff: NOTICE, handoffTokens: 34, consumed: false });
      expect(wire).toBe(input);
      expect(estimateHandoffTokens(wire)).toBe(100_000);
      expect(markConsumed).toHaveBeenCalledOnce();
    });

    it('still names the origin when earlier records accompany the retry', async () => {
      const input = 'Refused request.';
      const { wire } = await switchThenSend(input, {
        forkParentId, retryClientId, messages: [...history, ...refused(input)],
      });
      expect(wire).toContain(forkParentId);
      expect(wire).toContain(LATEST_REQUEST);
      expect(wire.split(input)).toHaveLength(2);
    });

    it('still names the origin when the only message is short', async () => {
      const input = 'Refused request.';
      const { wire, boundary } = await switchThenSend(input, {
        forkParentId, retryClientId, messages: refused(input),
      });
      expect(boundary.handoff).toContain(input);
      expect(wire).toBe(`${buildForkOriginHandoff(forkParentId)}\n\n${input}`);
    });

    it('keeps the fixed notice when earlier records do not fit beside the retry', async () => {
      const input = '字'.repeat(100_000);
      const { wire } = await switchThenSend(input, {
        forkParentId, retryClientId, messages: [...history, ...refused(input)],
      });
      expect(wire).toBe(`${NOTICE}\n\n${input}`);
    });
  });

  it('still hands over recent records when they fit', async () => {
    const { boundary } = await switchThenSend('a'.repeat(55_000));
    expect(boundary.handoff).toContain(LATEST_REQUEST);
    expect(boundary.handoffTokens).toBeLessThanOrEqual(10_000);
  });

  it('hands over records when native resume fails and a fresh session replaces it', async () => {
    const { wire, boundary } = await switchThenSend('a'.repeat(55_000), { parkedTokens: 40_000, resumeFails: true });
    expect(boundary).toMatchObject({ resumed: false, consumed: false });
    expect(boundary.handoff).toContain(LATEST_REQUEST);
    expect(wire.startsWith(boundary.handoff)).toBe(true);
  });
});

describe('handoff to a parked engine session', () => {
  it.each([
    { input: 15_000, budget: 15_000 },
    { input: 20_000, budget: 10_000 },
    { input: 25_000, budget: 5_000 },
  ])('leaves $budget tokens for records beside $input tokens of input', async ({ input, budget }) => {
    const { boundary } = await switchThenSend('字'.repeat(input), { parkedTokens: 40_000 });
    expect(boundary).toMatchObject({ resumed: true, consumed: false });
    expect(boundary.handoff).toContain(LATEST_REQUEST);
    expect(boundary.handoffTokens).toBeLessThanOrEqual(budget);
    expect(boundary.handoffTokens).toBeGreaterThan(budget * 0.7);
  });

  it.each([30_000, 55_000, 60_000])('adds only the notice beside %i tokens of input', async (length) => {
    const { boundary } = await switchThenSend('字'.repeat(length), { parkedTokens: 40_000 });
    expect(boundary).toMatchObject({ resumed: true, handoff: NOTICE, consumed: false });
  });

  it.each([0, null])('assumes little room when native usage is %s', async (parkedTokens) => {
    const roomy = await switchThenSend('hi', { parkedTokens });
    expect(roomy.boundary).toMatchObject({ resumed: true, consumed: false });
    expect(roomy.boundary.handoff).toContain(LATEST_REQUEST);
    expect(roomy.boundary.handoffTokens).toBeLessThanOrEqual(12_000);
    const tight = await switchThenSend('字'.repeat(20_000), { parkedTokens });
    expect(tight.boundary.handoff).toContain(LATEST_REQUEST);
    expect(tight.boundary.handoffTokens).toBeLessThanOrEqual(4_000);
    const full = await switchThenSend('字'.repeat(24_000), { parkedTokens });
    expect(full.boundary).toMatchObject({ handoff: NOTICE, consumed: false });
  });
});

describe('handoff limits', () => {
  const noRoom: BuildHandoffOptions = {
    fromLabel: 'Claude Code', toLabel: 'Codex', fromAgentKind: 'claude-code', toAgentKind: 'codex',
    reason: 'agent-switch', targetContextWindow: WINDOW, nextInputChars: 65_000,
  };
  const subagentEdit = {
    role: 'tool_use', createdAt: 1, agentMeta: { parentToolUseId: 'toolu_parent' },
    content: { toolUseId: 't1', toolName: 'Edit', input: { file_path: '/repo/a.ts' } },
  };
  const result = { role: 'tool_result', createdAt: 2, content: { toolUseId: 't1', content: 'done' } };

  it.each([
    { name: 'records cut off by the query', messages: [], options: { sqlTruncated: true } },
    { name: 'a hidden tool result', messages: [result], options: { includeToolResults: false } },
  ])('reports omitted history for $name', ({ messages, options }) => {
    expect(buildHandoff(messages, { ...noRoom, ...options }).handoff).toBe(NOTICE);
  });

  it('reports omitted history when only the work summary has content', () => {
    const roomy = buildHandoff([subagentEdit], { ...noRoom, nextInputChars: 0 });
    expect(roomy.workLedgerCount).toBe(1);
    expect(roomy.handoff).toContain('- /repo/a.ts');
    expect(roomy.handoff).not.toContain('== Conversation replay ==');
    expect(buildHandoff([subagentEdit], noRoom).handoff).toBe(NOTICE);
  });

  it('adds no notice for a retry of the only message', async () => {
    const source = [{ role: 'user', clientId: 'only', content: LATEST_REQUEST, createdAt: 1 }];
    const { handoff } = buildHandoff(source, noRoom);
    const replay = buildUserReplayHandoff(source, noRoom, 'only')!;
    expect(handoff).toBe(NOTICE);
    expect(replay.text).toBe('');
    const registry = createAgentHandoffPendingRegistry(async () => null);
    registry.set('s1', handoff, undefined, replay);
    expect(await registry.peek('s1', 'only')).toBe('');
    expect(await registry.peek('s1')).toBe(NOTICE);
  });

  const away = history.slice(40);
  const delta: BuildHandoffOptions = { ...noRoom, nextInputChars: undefined, mode: 'delta' };
  const tokens = (options: Partial<BuildHandoffOptions>) => buildHandoff(away, { ...delta, ...options }).handoffTokens;

  it('limits a parked delta of unknown size even before the input is known', () => {
    for (const parkedContextTokens of [0, null]) {
      expect(tokens({ parkedContextTokens })).toBeLessThanOrEqual(12_000);
      expect(tokens({ parkedContextTokens })).toBeGreaterThan(8_000);
    }
    expect(tokens({})).toBeGreaterThan(12_000);
  });

  it('keeps the previous parked limit for other reasons', () => {
    const other = { reason: 'model-window-switch', parkedContextTokens: 40_000, nextInputChars: 25_000 } as const;
    expect(tokens(other)).toBeGreaterThan(10_000);
    expect(tokens(other)).toBeLessThanOrEqual(15_000);
  });

  it.each(['model-window-switch', 'context-overflow', 'idle-gap'] as const)('stays empty without room for %s', (reason) => {
    const source = [{ role: 'user', content: LATEST_REQUEST, createdAt: 1 }];
    expect(buildHandoff(source, { ...noRoom, toLabel: 'Claude Code', toAgentKind: 'claude-code', reason }).handoff).toBe('');
  });
});
