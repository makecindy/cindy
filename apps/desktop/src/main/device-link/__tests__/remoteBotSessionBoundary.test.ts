import { afterEach, expect, it, vi } from 'vitest';
import {
  assertRemoteBotInvocationAllowed,
  projectRemoteSessionResult, setRemoteBotSessionLookup } from '../remoteBotSessionBoundary';

afterEach(() => setRemoteBotSessionLookup(null));

it('projects new directory and relationship results with fresh source visibility', async () => {
  let hidden = false;
  setRemoteBotSessionLookup(async (_id, kind) => hidden ? 'hidden' : kind === 'bot' ? 'visible' : 'background');
  const directory = { ok: true, teammates: [{ id: 'teammate', name: 'Companion' }], nextCursor: 'next', hasMore: true };
  const relationships = { ok: true, teammateId: 'teammate', relationships: [{ sessionId: 'task', role: 'history' }], nextCursor: null, hasMore: false };
  for (const result of [directory, relationships]) {
    expect(await projectRemoteSessionResult('local-db:history:query', result)).toEqual(result);
  }
  hidden = true;
  for (const result of [directory, relationships]) {
    await expect(projectRemoteSessionResult('local-db:history:query', result)).rejects.toThrow('[NOT_FOUND]');
  }
});

it.each([false, true])('rechecks parent references on repeated history delivery (batch=%s)', async (useBatch) => {
  let parentAccess: 'visible' | 'hidden' | 'missing' = 'visible';
  const single = vi.fn(async (id: string) => id === 'parent' ? parentAccess : 'ordinary' as const);
  const batch = vi.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, id === 'parent' ? parentAccess : 'ordinary' as const])));
  setRemoteBotSessionLookup(single, useBatch ? batch : null);
  const result = { ok: true, sessions: [{ id: 'child', parentSessionId: 'parent' }], nextCursor: 'cursor', hasMore: true };
  expect(await projectRemoteSessionResult('local-db:history:query', result)).toEqual(result);
  for (const status of ['hidden', 'missing'] as const) {
    parentAccess = status;
    expect(await projectRemoteSessionResult('local-db:history:query', result)).toEqual({
      ...result, sessions: [{ id: 'child' }],
    });
  }
  expect(result.sessions[0].parentSessionId).toBe('parent');
  if (useBatch) {
    expect(batch).toHaveBeenLastCalledWith(['child', 'parent'], 'session');
    expect(single).not.toHaveBeenCalled();
  }
});

it('rejects stale history pages without returning hidden content or pagination metadata', async () => {
  let hide = false;
  setRemoteBotSessionLookup(async (id) => hide && id === 'secret' ? 'hidden' : 'ordinary');
  const result = { ok: true, hits: [
    { sessionId: 'normal', context: [{ content: 'visible' }] },
    { sessionId: 'secret', context: [{ content: 'private' }] },
  ], sessions: { normal: { title: 'Normal' }, secret: { title: 'Private title' } }, pool_size: 2, pool_capped: true, nextCursor: 'opaque', hasMore: true };
  expect(await projectRemoteSessionResult('local-db:history:query', result)).toMatchObject({ hits: result.hits });
  hide = true;
  await expect(projectRemoteSessionResult('local-db:history:query', result)).rejects.toThrow('[NOT_FOUND] History page is no longer available');
  for (const sessions of [[{ id: 'normal' }, { id: 'secret' }], [{ id: 'secret' }]]) {
    await expect(projectRemoteSessionResult('local-db:history:query', { ok: true, sessions, nextCursor: 'cursor', hasMore: true })).rejects.toThrow('[NOT_FOUND] History page is no longer available');
  }
  await expect(projectRemoteSessionResult('local-db:history:query', { ...result, hits: [result.hits[1]] })).rejects.toThrow('[NOT_FOUND] History page is no longer available');
});

it('validates history target IDs without probing existence and fails closed before initialization', async () => {
  const args = [{ tool: 'search_chat_history', args: { session_ids: ['secret'] } }];
  await expect(assertRemoteBotInvocationAllowed(args, 'local-db:history:query')).rejects.toThrow('HOST_NOT_READY');
  const lookup = vi.fn(async () => 'hidden' as const);
  setRemoteBotSessionLookup(lookup);
  await expect(assertRemoteBotInvocationAllowed(args, 'local-db:history:query')).resolves.toBeUndefined();
  await expect(assertRemoteBotInvocationAllowed([{ tool: 'search_chat_history', args: { session_ids: Array(51).fill('id') } }], 'local-db:history:query')).rejects.toThrow('INVALID_PARAMS');
  expect(lookup).not.toHaveBeenCalled();
});

it('checks the normalized source task before remote Review and rechecks visibility changes', async () => {
  let hidden = false;
  const lookup = vi.fn(async () => hidden ? 'hidden' as const : 'ordinary' as const);
  setRemoteBotSessionLookup(lookup);
  const args = [{ sourceSessionId: ' source ' }];
  await assertRemoteBotInvocationAllowed(args, 'maker:review:start');
  expect(lookup).toHaveBeenCalledWith('source', 'session');
  hidden = true;
  await expect(assertRemoteBotInvocationAllowed(args, 'maker:review:start')).rejects.toThrow('[NOT_FOUND]');
});

it.each([undefined, '', '   ', 123, 'x'.repeat(513)])('rejects invalid Review source ID %s', async (sourceSessionId) => {
  await expect(assertRemoteBotInvocationAllowed([{ sourceSessionId }], 'maker:review:start')).rejects.toThrow('[INVALID_PARAMS]');
});

it.each(['turn-list', 'turn-get'])('rechecks nested %s targets before returning remote snapshots', async (op) => {
  let hidden = false;
  setRemoteBotSessionLookup(async () => hidden ? 'hidden' : 'visible');
  const args = [{ op, payload: { sessionId: 'task', ids: ['set'] } }];
  await assertRemoteBotInvocationAllowed(args, 'git-review:remote-op');
  hidden = true;
  await expect(assertRemoteBotInvocationAllowed(args, 'git-review:remote-op')).rejects.toThrow('[NOT_FOUND]');
});

it('bounds single-lookup adapters, deduplicates checks and preserves collection order', async () => {
  let active = 0;
  let peak = 0;
  const lookup = vi.fn(async (id: string) => {
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    return id === 'hidden' ? 'hidden' as const : 'ordinary' as const;
  });
  setRemoteBotSessionLookup(lookup);
  const rows = Array.from({ length: 1000 }, (_, i) => ({ id: `${i}` }));
  expect(await projectRemoteSessionResult('local-db:sessions:list', { sessions: [null, ...rows, { id: 'hidden' }, rows[0]], count: 1002 }))
    .toEqual({ sessions: [...rows, rows[0]], count: 1002 });
  expect(lookup).toHaveBeenCalledTimes(1001);
  expect(peak).toBe(1);
});

it('batches Bot resource identities, preserves other resource kinds and recomputes filtered revision', async () => {
  const single = vi.fn(async () => 'visible' as const);
  const batch = vi.fn(async () => new Map([['visible', 'visible' as const], ['hidden', 'hidden' as const]]));
  setRemoteBotSessionLookup(single, batch);
  const other = { ref: { id: 'other', kind: 'document' }, revision: 'a' };
  const visible = { ref: { id: 'visible', kind: 'bot' }, revision: 'b' };
  const result = await projectRemoteSessionResult('maker:remote-resources:list', {
    items: [other, visible, { ref: { id: 'hidden', kind: 'bot' } }], revision: 'old', collectionId: 'teammates',
  });
  expect(result).toEqual({ items: [other, visible], revision: 'a|b', collectionId: 'teammates' });
  expect(batch).toHaveBeenCalledWith(['visible', 'hidden'], 'bot');
  expect(single).not.toHaveBeenCalled();
});

it('fails closed for incomplete batch results, rejects hidden gets and clears a replaced batch adapter', async () => {
  const batch = vi.fn(async () => new Map());
  setRemoteBotSessionLookup(async () => 'hidden', batch);
  expect(await projectRemoteSessionResult('maker:list-active', [{ sessionId: 's1' }])).toEqual([]);
  await expect(projectRemoteSessionResult('local-db:sessions:get', { id: 's1' })).rejects.toThrow('[NOT_FOUND]');
  setRemoteBotSessionLookup(async () => 'ordinary');
  expect(await projectRemoteSessionResult('maker:list-active', [{ sessionId: 's1' }])).toEqual([{ sessionId: 's1' }]);
  expect(batch).toHaveBeenCalledTimes(1);
});

it('filters hidden runtime rows inside a complete active-session snapshot', async () => {
  setRemoteBotSessionLookup(async (id) => id === 'hidden' ? 'hidden' : 'ordinary');
  expect(await projectRemoteSessionResult('maker:list-active', {
    format: 'active-sessions-v2', sessions: [
      { sessionId: 'visible' }, { sessionId: 'hidden' },
    ],
  })).toEqual({ format: 'active-sessions-v2', sessions: [{ sessionId: 'visible' }] });
});


it('filters batch detail reads using the shared fresh visibility lookup', async () => {
  let hidden = false;
  const batch = vi.fn(async () => new Map([['s', hidden ? 'hidden' as const : 'visible' as const]]));
  setRemoteBotSessionLookup(async () => 'visible', batch);
  expect(await projectRemoteSessionResult('local-db:sessions:get-many', [{ id: 's' }])).toEqual([{ id: 's' }]);
  hidden = true;
  expect(await projectRemoteSessionResult('local-db:sessions:get-many', [{ id: 's' }])).toEqual([]);
  expect(batch).toHaveBeenCalledTimes(2);
});

it.each([false, true])('delivers only id and status for currently ordinary tasks (batch=%s)', async (useBatch) => {
  let access: 'ordinary' | 'visible' | 'background' | 'hidden' | 'missing' = 'ordinary';
  const single = vi.fn(async () => access);
  const batch = vi.fn(async (ids: readonly string[]) => new Map(ids.map(id => [id, access])));
  setRemoteBotSessionLookup(single, useBatch ? batch : null);
  const status = { id: 's', status: 'awaiting' };
  const row = {
    ...status,
    get messagePreview(): never { throw new Error('read message preview'); },
    get createdBySession(): never { throw new Error('read task origin'); },
  };
  const project = () => projectRemoteSessionResult('local-db:sessions:get-many', { sessions: [row] });
  expect(await project()).toEqual({ sessions: [status] });
  for (const denied of ['visible', 'background', 'hidden', 'missing'] as const) {
    access = denied;
    expect(await project()).toEqual({ sessions: [] });
  }
  if (useBatch) {
    expect(batch).toHaveBeenLastCalledWith(['s'], 'sidebar-status');
    expect(single).not.toHaveBeenCalled();
  } else {
    expect(single).toHaveBeenLastCalledWith('s', 'sidebar-status');
  }
  setRemoteBotSessionLookup(null);
  await expect(project()).rejects.toThrow('HOST_NOT_READY');
});

it('checks every target of a label batch and filters only task rows in label results', async () => {
  setRemoteBotSessionLookup(async (id) => (id === 'hidden' ? 'hidden' : 'ordinary'));
  await expect(
    assertRemoteBotInvocationAllowed(
      [{ action: 'attach', sessionIds: ['ordinary', 'hidden'], tagIds: ['label'] }],
      'local-db:task-tags:execute',
    ),
  ).rejects.toThrow('[NOT_FOUND]');
  const tags = [{ id: 'hidden', name: 'A label ID is not a task ID' }];
  expect(
    await projectRemoteSessionResult('local-db:task-tags:execute', {
      tags,
      sessions: [
        { sessionId: 'ordinary', tags: [] },
        { sessionId: 'hidden', tags: [] },
      ],
    }),
  ).toEqual({ tags, sessions: [{ sessionId: 'ordinary', tags: [] }] });
});

it.each(['get', 'attach', 'detach'])('checks normalized task IDs for tag %s', async (action) => {
  setRemoteBotSessionLookup(async (id) => (id === 'hidden' ? 'hidden' : 'missing'));
  await expect(
    assertRemoteBotInvocationAllowed(
      [{ action, sessionIds: [' hidden '], tagIds: ['label'] }],
      'local-db:task-tags:execute',
    ),
  ).rejects.toThrow('[NOT_FOUND]');
});

it.each([
  undefined, [], [''], ['   '], [123], ['x'.repeat(129)],
  Array.from({ length: 101 }, () => 'same'),
  Array.from({ length: 10000 }, (_, i) => `session-${i}`),
])('rejects malformed tag targets before any authorization lookup (%#)', async (sessionIds) => {
  const lookup = vi.fn(async () => 'ordinary' as const);
  setRemoteBotSessionLookup(lookup);
  await expect(assertRemoteBotInvocationAllowed(
    [{ action: 'get', sessionIds }], 'local-db:task-tags:execute',
  )).rejects.toThrow('[INVALID_PARAMS]');
  expect(lookup).not.toHaveBeenCalled();
});

it('bounds normalized tag authorization and ignores unrelated object references', async () => {
  const lookup = vi.fn(async () => 'ordinary' as const);
  setRemoteBotSessionLookup(lookup);
  const sessionIds = Array.from({ length: 100 }, (_, i) => ` ${String(i).padStart(128, 'x')} `);
  await assertRemoteBotInvocationAllowed(
    [{ action: 'get', sessionIds, sessionId: 'unused', session: { id: 'unused' } }],
    'local-db:task-tags:execute',
  );
  expect(lookup).toHaveBeenCalledTimes(100);
  expect(lookup).toHaveBeenNthCalledWith(1, sessionIds[0].trim(), 'session');
  lookup.mockClear();
  await assertRemoteBotInvocationAllowed(
    [{ action: 'attach', sessionIds: [' task ', 'task'], tagIds: ['label'] }],
    'local-db:task-tags:execute',
  );
  expect(lookup).toHaveBeenCalledTimes(1);
});

it('does not let another computer message a hidden teammate task through session handoff', async () => {
  setRemoteBotSessionLookup(async (id) => id === 'secret' ? 'hidden' : 'ordinary');
  const request = (sessionId: string) => [{ sessionId, message: 'hi', sender: { sessionId: 'sender' } }];
  await expect(assertRemoteBotInvocationAllowed(request('secret'), 'maker:session:handoff'))
    .rejects.toThrow('[NOT_FOUND] Session does not exist');
  await expect(assertRemoteBotInvocationAllowed(request('normal'), 'maker:session:handoff')).resolves.toBeUndefined();
});

it('rechecks companion search snippets on queued delivery without hiding ordinary tasks', async () => {
  let hidden = false;
  setRemoteBotSessionLookup(async id => id === 'task' ? 'ordinary' : hidden ? 'hidden' : 'background');
  const ordinary = { session: { id: 'task' } };
  const personal = { session: { id: 'chat', companion: { id: 'bot' } }, contentHit: { preview: 'private' } };
  const page = { results: [ordinary, personal] };
  expect(await projectRemoteSessionResult('local-db:conversations:search', page)).toEqual(page);
  hidden = true;
  expect(await projectRemoteSessionResult('local-db:conversations:search', page)).toEqual({ results: [ordinary] });
});

it.each(['list', 'ensure'])('checks private-topic %s ownership on every delivery', async (op) => {
  const channel = `local-db:bots:dm-thread:${op}`;
  const args = [{ botId: 'bot', rootSessionId: 'root', rootClientId: 'opening:1' }];
  await expect(assertRemoteBotInvocationAllowed(args, channel)).rejects.toThrow('HOST_NOT_READY');
  let hidden = '';
  const lookup = vi.fn(async (id: string) => id === hidden ? 'hidden' as const : 'visible' as const);
  setRemoteBotSessionLookup(lookup);
  await assertRemoteBotInvocationAllowed(args, channel);
  expect(lookup).toHaveBeenCalledWith('bot', 'bot');
  expect(lookup).toHaveBeenCalledWith('root', 'session');
  for (const id of ['bot', 'root']) {
    hidden = id;
    await expect(assertRemoteBotInvocationAllowed(args, channel)).rejects.toThrow('NOT_FOUND');
  }
  lookup.mockClear();
  await expect(assertRemoteBotInvocationAllowed([{ ...args[0], rootSessionId: ['root'] }], channel)).rejects.toThrow('INVALID_PARAMS');
  expect(lookup).not.toHaveBeenCalled();
});

it.each([false, true])('lists task PR references only for tasks the remote sidebar can list (batch=%s)', async (useBatch) => {
  const channel = 'git-context:pr-refs:list-all';
  const refs = [
    { id: 'r1', sessionId: 'task', url: 'https://github.com/o/r/pull/1' },
    { id: 'r2', sessionId: 'companion', url: 'https://github.com/o/r/pull/2' },
    { id: 'r3', sessionId: 'background', url: 'https://github.com/o/r/pull/3' },
    { id: 'r4', sessionId: 'private-bot', url: 'https://github.com/o/r/pull/4' },
    { id: 'r5', sessionId: 'deleted', url: 'https://github.com/o/r/pull/5' },
    { id: 'r6', sessionId: 'task', url: 'https://github.com/o/r/pull/6' },
  ];
  await expect(projectRemoteSessionResult(channel, refs)).rejects.toThrow('HOST_NOT_READY');
  const access: Record<string, 'ordinary' | 'visible' | 'background' | 'hidden' | 'missing'> = {
    task: 'ordinary', companion: 'visible', background: 'background', 'private-bot': 'hidden', deleted: 'missing',
  };
  const single = vi.fn(async (id: string) => access[id] ?? 'hidden');
  const batch = vi.fn(async (ids: readonly string[]) => new Map(ids.map(id => [id, access[id] ?? 'hidden' as const])));
  setRemoteBotSessionLookup(single, useBatch ? batch : null);
  expect(await projectRemoteSessionResult(channel, refs)).toEqual([refs[0], refs[1], refs[5]]);
  if (useBatch) {
    expect(batch).toHaveBeenCalledWith(['task', 'companion', 'background', 'private-bot', 'deleted'], 'session');
    expect(single).not.toHaveBeenCalled();
  }
  expect(await projectRemoteSessionResult(channel, null)).toBeNull();
  expect(await projectRemoteSessionResult(channel, [{ id: 'orphan' }])).toEqual([]);
});

it('keeps the highest ranked task PR references within the remote reply budget', async () => {
  setRemoteBotSessionLookup(async () => 'ordinary');
  const namespace = 'group/'.repeat(80);
  const refs = Array.from({ length: 3000 }, (_, index) => ({
    id: `ref-${index}`, sessionId: `task-${index % 50}`, owner: namespace, repo: 'repo', prNumber: index,
    url: `https://gitlab.example.com/${namespace}repo/-/merge_requests/${index}`,
  }));
  const result = await projectRemoteSessionResult('git-context:pr-refs:list-all', refs) as typeof refs;
  expect(result.length).toBeGreaterThan(0);
  expect(result.length).toBeLessThan(refs.length);
  expect(result).toEqual(refs.slice(0, result.length));
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(1024 * 1024);
});

it('rejects list_tasks history results when any task or recentInView item becomes hidden', async () => {
  let hiddenId: string | null = null;
  setRemoteBotSessionLookup(async (id) => (id === hiddenId ? 'hidden' : 'ordinary'));
  const payload = {
    ok: true,
    view: 'inbox',
    totalMatching: 1,
    counts: { inbox: 1, working: 0, needsAttention: 0, snoozed: 0 },
    tasks: [{ id: 'visible-task', title: 'Visible' }],
    recentInView: [{ id: 'fallback-task', title: 'Fallback' }],
  };
  expect(await projectRemoteSessionResult('local-db:history:query', payload)).toEqual(payload);

  hiddenId = 'visible-task';
  await expect(projectRemoteSessionResult('local-db:history:query', payload)).rejects.toThrow(
    '[NOT_FOUND] History page is no longer available',
  );

  hiddenId = 'fallback-task';
  await expect(projectRemoteSessionResult('local-db:history:query', payload)).rejects.toThrow(
    '[NOT_FOUND] History page is no longer available',
  );
});

it('checks task origins and rejects background task rows at the remote boundary', async () => {
  const lookup = vi.fn(async (id: string) => id === 'background-task' ? 'background' as const : 'ordinary' as const);
  setRemoteBotSessionLookup(lookup);
  const query = (origin_session_id: unknown) => [{ tool: 'list_tasks', args: { origin_session_id } }];
  await expect(assertRemoteBotInvocationAllowed(query('visible-task'), 'local-db:history:query')).resolves.toBeUndefined();
  await expect(assertRemoteBotInvocationAllowed(query('background-task'), 'local-db:history:query')).rejects.toThrow('[NOT_FOUND]');
  await expect(assertRemoteBotInvocationAllowed(query(1), 'local-db:history:query')).rejects.toThrow('[INVALID_PARAMS]');
  await expect(assertRemoteBotInvocationAllowed(query('other-device::background-task'), 'local-db:history:query')).resolves.toBeUndefined();
  expect(lookup).not.toHaveBeenCalledWith('other-device::background-task', 'session');
  await expect(projectRemoteSessionResult('local-db:history:query', {
    ok: true, tasks: [{ id: 'background-task', title: 'Channel task' }],
  })).rejects.toThrow('[NOT_FOUND]');
});

it('rejects list_tasks history results when teammate_id targets a hidden bot', async () => {
  let hiddenBot = false;
  setRemoteBotSessionLookup(async (id, kind) => {
    if (kind === 'bot' && id === 'bot-private') return hiddenBot ? 'hidden' : 'visible';
    return 'ordinary';
  });
  const payload = {
    ok: true,
    view: 'all',
    teammate_id: 'bot-private',
    totalMatching: 1,
    counts: { inbox: 1, working: 0, needsAttention: 0, snoozed: 0 },
    tasks: [{ id: 'visible-task', title: 'Visible' }],
  };
  const args = [{ tool: 'list_tasks', args: { teammate_id: 'bot-private' } }];
  await expect(assertRemoteBotInvocationAllowed(args, 'local-db:history:query')).resolves.toBeUndefined();
  expect(await projectRemoteSessionResult('local-db:history:query', payload)).toEqual(payload);

  hiddenBot = true;
  await expect(assertRemoteBotInvocationAllowed(args, 'local-db:history:query')).rejects.toThrow('[NOT_FOUND]');
  await expect(projectRemoteSessionResult('local-db:history:query', payload)).rejects.toThrow(
    '[NOT_FOUND] History page is no longer available',
  );
});

it('removes hidden task owners and companions from both remote history lists', async () => {
  setRemoteBotSessionLookup(async (id, kind) => {
    if (kind === 'bot') return id === 'bot-visible' ? 'visible' : 'hidden';
    return 'ordinary';
  });
  const tasks = [
    { id: 'ordinary-task', ownerBotId: 'bot-private', companion: { id: 'bot-private', name: 'Private', role: 'collab' } },
    { id: 'visible-task', ownerBotId: 'bot-visible' },
  ];
  const recentInView = [{ id: 'recent-task', ownerBotId: 'bot-private' }];
  expect(await projectRemoteSessionResult('local-db:history:query', { ok: true, tasks, recentInView })).toEqual({
    ok: true,
    tasks: [{ id: 'ordinary-task' }, tasks[1]],
    recentInView: [{ id: 'recent-task' }],
  });
  await expect(projectRemoteSessionResult('local-db:history:query', {
    ok: true,
    tasks: [{ ...tasks[0], title: 'Private' }],
  })).rejects.toThrow('[NOT_FOUND]');
  await expect(projectRemoteSessionResult('local-db:history:query', {
    ok: true,
    tasks: [{ ...tasks[0], title: 'Private channel', companion: { ...tasks[0].companion, role: 'channel' } }],
  })).rejects.toThrow('[NOT_FOUND]');
});

it('coalesces concurrent single-session invocation checks within one tick into a single batch lookup while preserving freshness', async () => {
  let hidden = false;
  const single = vi.fn(async () => 'ordinary' as const);
  const batch = vi.fn(async (ids: readonly string[]) => new Map(
    ids.map((id) => [id, hidden && id === 's2' ? 'hidden' as const : 'ordinary' as const]),
  ));
  setRemoteBotSessionLookup(single, batch);
  await Promise.all([
    assertRemoteBotInvocationAllowed(['s1'], 'local-db:messages:list'),
    assertRemoteBotInvocationAllowed(['s2'], 'local-db:messages:list'),
    assertRemoteBotInvocationAllowed(['s1'], 'local-db:messages:view'),
  ]);
  expect(single).not.toHaveBeenCalled();
  expect(batch).toHaveBeenCalledTimes(1);
  expect(batch.mock.calls[0]?.[0]).toEqual(['s1', 's2']);

  hidden = true;
  await Promise.all([
    expect(assertRemoteBotInvocationAllowed(['s2', { anchorId: 'm' }], 'local-db:messages:view-after')).rejects.toThrow('[NOT_FOUND]'),
    expect(assertRemoteBotInvocationAllowed(['s2'], 'local-db:messages:list')).rejects.toThrow('[NOT_FOUND]'),
  ]);
  expect(batch).toHaveBeenCalledTimes(2);
});
