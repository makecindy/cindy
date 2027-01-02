import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  beginChannelToolScope,
  resetChannelToolScopeForTests,
  type FeishuToolScope,
} from '../../im/shared/channelToolScope.js';
import {
  beginGroupHistoryAccess,
  resetGroupHistoryAccessForTests,
} from '../../im/shared/groupHistoryAccess.js';
import { createAttachmentRecoveryService } from '../oversizedAttachmentRecoveryCore.js';
import { mediaTurn } from '../priorMediaCore.js';

const state = vi.hoisted(() => ({
  row: {
    feishuBotAppId: 'cli_abc123',
    feishuOpenId: 'g/oc_abc123',
    source: 'feishu',
    agentKind: 'codex',
    status: 'active',
    sdkSessionId: 'sdk',
    remoteHostId: null,
    parentSessionId: null,
    activeTurnStartedAt: 1,
    lastTurnEndedAt: 0,
  },
  snapshot: {} as object,
  warn: vi.fn(),
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: state.warn }) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => state.snapshot,
}));
vi.mock('../../localDb/schema.js', () => ({ sessions: {}, mediaRefs: {} }));
vi.mock('../../cindy-media/ledger.js', () => ({ addRef: vi.fn(), removeRefById: vi.fn() }));

const provider = 'feishu-personal:cli_abc123';
const chatId = 'oc_abc123';
const headers = { 'thread-id': 'sdk' };
const sessionId = 'local';
let dir: string;

function begin(n: number, topic = '', chat = chatId, bot = provider) {
  state.row.activeTurnStartedAt = 2 * n;
  state.row.lastTurnEndedAt = 2 * n - 1;
  state.row.feishuOpenId = 'g/' + chat + (topic ? '/' + topic : '');
  beginChannelToolScope({
    sessionId,
    sessionInstanceId: 'instance',
    scope: {
      channel: 'feishu',
      chatKind: 'group',
      chatId: chat,
      botId: 'cli_abc123',
      threadId: topic,
      laneUserId: state.row.feishuOpenId,
      companion: false,
      assertCurrent() {},
      im: {} as FeishuToolScope['im'],
      triggerMessageId: 'event',
      requesterIsOwner: false,
    },
  });
  return beginGroupHistoryAccess({
    sessionId,
    sessionInstanceId: 'instance',
    scope: {
      provider: bot,
      access: 'lane',
      lane: { provider: bot, chatId: chat, threadId: topic },
    },
  });
}

beforeEach(async () => {
  state.warn.mockClear();
  vi.stubEnv('CINDY_FEISHU_PRIOR_MEDIA_LANE', 'cli_abc123/' + chatId);
  dir = await mkdtemp(path.join(tmpdir(), 'prior-media-'));
  const query = { from: () => query, where: () => query, get: () => state.row };
  state.snapshot = { client: { drizzle: { select: () => query } } };
});
afterEach(async () => {
  vi.unstubAllEnvs();
  resetGroupHistoryAccessForTests();
  resetChannelToolScopeForTests();
  await rm(dir, { recursive: true, force: true });
});

function service(preprocessor?: import('@cindy/anthropic-compat-proxy').InlineImagePreprocessor) {
  const ports = {
    getUserDataDir: () => dir,
    media: {
      captureMediaRefCompensationScope: () => ({ ownerStorageKey: 'test', assertStillValid() {} }),
      extForMime: () => null,
    },
  };
  return createAttachmentRecoveryService(
    ports as unknown as Parameters<typeof createAttachmentRecoveryService>[0],
  ).createRequestSizeController((h) => (h['thread-id'] === 'sdk' ? sessionId : null), preprocessor);
}
const policy = {
  route: { modelId: 'test-model' },
  signal: new AbortController().signal,
  context: { headers, reqId: 1, method: 'POST', url: '/v1/responses' },
  allowRemoval: true,
};
const audio = { type: 'input_audio', audio_url: 'data:audio/wav;base64,YWJj' };
const image = { type: 'input_image', image_url: 'data:image/png;base64,YWJj' };
const user = (...content: unknown[]) => ({ role: 'user', content });
const txt = (text: string) => ({ type: 'input_text', text });
const encode = (input: unknown[], extra = {}) => Buffer.from(JSON.stringify({ input, ...extra }));
const call = { type: 'function_call', call_id: 'tool', name: 'listen', arguments: '{}' };
const output = { type: 'function_call_output', call_id: 'tool', output: [audio, txt('result')] };

it('retains a cold turn, then externalizes only exact preceding media including a tool result', async () => {
  const controller = service();
  const control = (body: Buffer) => controller.control(body, 'responses', policy);
  const before = [user(audio, image), call, output];
  const end = begin(1);
  expect(await control(encode(before))).toBeNull();
  expect(await control(encode([...before, user(txt('steer'))]))).toBeNull();
  end();
  begin(2);
  const current = [user(txt('quote'), audio, image), call, output, user(audio)];
  const body = encode([...before, ...current]);
  const copy = Buffer.from(body);
  const result = await control(body);
  expect(result?.reason).toBe('prior-media');
  const { input } = JSON.parse(result!.body.toString());
  expect(input.slice(3)).toEqual(current);
  expect(input[1]).toEqual(call);
  expect(input[2]).toMatchObject({
    type: output.type,
    call_id: 'tool',
    output: [{ type: 'input_text' }, txt('result')],
  });
  const hash = createHash('sha256').update('abc').digest('hex');
  const file = path.join(dir, 'hook-attachments', sessionId, hash + '-recovered.bin');
  expect(await readFile(file, 'utf8')).toBe('abc');
  for (const block of [...input[0].content, input[2].output[0]]) expect(block.text).toContain(file);
  vi.mocked(writeFile).mockClear();
  expect((await control(body))?.body).toEqual(result?.body);
  expect(writeFile).not.toHaveBeenCalled();
  expect(body).toEqual(copy);
});

it('keeps the current user, mismatched history, deltas and a disabled policy unchanged', async () => {
  const ctrl = service();
  const old = user(audio);
  begin(1);
  await ctrl.control(encode([old]), 'responses', policy);
  begin(2);
  const full = [old, user(txt('follow up'))];
  for (const body of [
    encode(full, { previous_response_id: 'resp' }),
    encode(full, { conversation: 'c' }),
  ])
    expect(await ctrl.control(body, 'responses', policy)).toBeNull();
  expect(
    await ctrl.control(encode(full), 'responses', { ...policy, allowRemoval: false }),
  ).toBeNull();
  expect(
    await ctrl.control(encode(full), 'responses', {
      ...policy,
      context: { ...policy.context, url: '/v1/responses/compact' },
    }),
  ).toBeNull();
  expect(
    await ctrl.control(
      encode([...full, ...Array(4095).fill(user(txt('extra')))]),
      'responses',
      policy,
    ),
  ).toBeNull();
  expect((await ctrl.control(encode(full), 'responses', policy))?.reason).toBe('prior-media');
  expect(await ctrl.control(encode([user(image), ...full]), 'responses', policy)).toBeNull();
  expect(await ctrl.control(encode([old]), 'responses', policy)).toBeNull();
  expect(await ctrl.control(encode(full), 'responses', policy)).toBeNull();
});

it('requires a live personal lane, local active Codex row, exact thread, owner and topic', () => {
  expect(mediaTurn(sessionId, headers)).toBeUndefined();
  begin(1, '', 'other');
  expect(mediaTurn(sessionId, headers)).toBeUndefined();
  begin(1, '', chatId, 'feishu-personal:other');
  expect(mediaTurn(sessionId, headers)).toBeUndefined();
  const release = begin(1, 'topic');
  const live = mediaTurn(sessionId, headers)!;
  expect(mediaTurn(sessionId, { ...headers, 'x-codex-parent-thread-id': 'x' })).toBeUndefined();
  expect(mediaTurn(sessionId, {})).toBeUndefined();
  expect(mediaTurn(sessionId, { ...headers, 'Thread-Id': 'other' })).toBeUndefined();
  for (const delta of [
    { status: 'archived' },
    { source: 'desktop' },
    { agentKind: 'cc' },
    { sdkSessionId: 'other' },
    { feishuOpenId: 'g/other' },
    { feishuBotAppId: 'other' },
    { parentSessionId: 'p' },
    { remoteHostId: 'r' },
    { activeTurnStartedAt: 0 },
  ]) {
    expect(live.bind(state.snapshot, { ...state.row, ...delta })).toBeUndefined();
  }
  const proof = live.bind(state.snapshot, state.row)!;
  proof.sharedPrefix(['abc', 'last'], 1);
  proof.commit();
  release();
  expect(live.current()).toBe(false);
  begin(2);
  expect(
    mediaTurn(sessionId, headers)!
      .bind(state.snapshot, state.row)!
      .sharedPrefix(['abc', 'last'], 1),
  ).toBe(0);
  begin(2, 'topic');
  expect(mediaTurn(sessionId, headers)!.bind({}, state.row)!.sharedPrefix(['abc', 'last'], 1)).toBe(
    0,
  );
  expect(
    mediaTurn(sessionId, headers)!
      .bind(state.snapshot, state.row)!
      .sharedPrefix(['abc', 'last'], 1),
  ).toBe(1);
});

it('does not publish an unusable reference or trust a changed owner or revoked turn', async () => {
  const ctrl = service();
  const previous = user(audio);
  begin(1);
  await ctrl.control(encode([previous]), 'responses', policy);
  const stop = begin(2);
  const raw = encode([previous, user(txt('new'))]);
  const base = path.join(dir, 'hook-attachments', sessionId);
  await mkdir(base, { recursive: true });
  const hash = createHash('sha256').update('abc').digest('hex');
  const file = path.join(base, hash + '-recovered.bin');
  await writeFile(file, 'mismatch');
  expect(await ctrl.control(raw, 'responses', policy)).toBeNull();
  expect(await readFile(file, 'utf8')).toBe('mismatch');
  await writeFile(file, 'abc');
  const pending = ctrl.control(raw, 'responses', policy);
  stop();
  expect(await pending).toBeNull();
  begin(3);
  vi.stubEnv('CINDY_FEISHU_PRIOR_MEDIA_LANE', undefined);
  expect(await ctrl.control(raw, 'responses', policy)).toBeNull();
});

it('retains explicitly reattached copies and rejects fake roles and file fields', async () => {
  const ctrl = service();
  const typedFile = { type: 'input_file', file_data: image.image_url };
  const ignored = [
    { role: 'developer', content: [image] },
    user(typedFile),
    { role: 'assistant', content: [image] },
    user(txt('input_audio / thread-id / 413')),
  ];
  const previous = [user(txt('original'), audio, image), ...ignored];
  begin(1);
  await ctrl.control(encode(previous), 'responses', policy);
  begin(2);
  const current = [user(txt('reply'), image, audio), user(txt('attachment'), audio)];
  const rewritten = await ctrl.control(encode([...previous, ...current]), 'responses', policy);
  const body = JSON.parse(rewritten!.body.toString());
  expect(body.input[0].content[1].type).toBe('input_text');
  expect(body.input.slice(1)).toEqual([...ignored, ...current]);
});

it.each([false, true])(
  'keeps both compressed cold requests when evidence races (propagate=%s)',
  async (propagateControlErrors) => {
    const prepare = vi.fn(async () => ({
      bytes: Buffer.from('ok'),
      mimeType: 'image/webp',
      width: 1,
      height: 1,
      changed: true,
      cacheKey: 'test',
    }));
    const ctrl = service({ prepare });
    begin(1);
    const body = encode([user(image)]);
    const run = () =>
      ctrl.control(body, 'responses', {
        ...policy,
        context: { ...policy.context, propagateControlErrors },
      });
    const results = await Promise.all([run(), run()]);
    for (const result of results)
      expect(result?.body.toString()).toContain('data:image/webp;base64,b2s=');
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(state.warn).not.toHaveBeenCalled();
  },
);

it.each([
  ['ENOSPC', 'ENOSPC'],
  ['EACCES', 'EACCES'],
  ['private detail', 'PRIOR_MEDIA_FAILED'],
])('throttles and sanitizes audio preservation failures (%s)', async (code, diagnostic) => {
  const ctrl = service();
  begin(1);
  await ctrl.control(encode([user(audio)]), 'responses', policy);
  begin(2);
  const body = encode([user(audio), user(txt('next'))]);
  for (let i = 0; i < 2; i++) {
    vi.mocked(writeFile).mockRejectedValueOnce(Object.assign(new Error('private path'), { code }));
    expect(await ctrl.control(body, 'responses', policy)).toBeNull();
  }
  expect(state.warn.mock.calls).toEqual([
    ['prior media fallback', { stage: 'preserve', code: diagnostic }],
  ]);
  const recovered = await ctrl.control(body, 'responses', policy);
  expect(recovered!.body.toString()).not.toContain(audio.audio_url);
});

it('cannot grow the known prefix after concurrent collection or when a thread changes', () => {
  begin(1);
  const live = mediaTurn(sessionId, headers)!;
  const a = live.bind(state.snapshot, state.row)!;
  const b = live.bind(state.snapshot, state.row)!;
  a.sharedPrefix(['a', 'b'], 1);
  b.sharedPrefix(['a', 'b', 'c'], 2);
  a.commit();
  expect(() => b.validate(state.row)).not.toThrow();
  expect(() => b.validate({ ...state.row, sdkSessionId: 'changed' })).toThrow('Media turn changed');
  b.commit();
  begin(2);
  const next = mediaTurn(sessionId, headers)!.bind(state.snapshot, state.row)!;
  const competing = mediaTurn(sessionId, headers)!.bind(state.snapshot, state.row)!;
  expect(competing.sharedPrefix(['a', 'b', 'c'], 2)).toBe(2);
  expect(next.sharedPrefix(['a', 'b', 'c', 'd'], 3)).toBe(2);
  expect(() => next.validate({ ...state.row, sdkSessionId: 'changed' })).toThrow(
    'Media turn changed',
  );
  next.commit();
  expect(() => competing.validate(state.row)).toThrow('Media turn changed');
  expect(
    mediaTurn(sessionId, { 'thread-id': 'fresh' })!
      .bind(state.snapshot, { ...state.row, sdkSessionId: 'fresh' })!
      .sharedPrefix(['a', 'b'], 1),
  ).toBe(0);
});
