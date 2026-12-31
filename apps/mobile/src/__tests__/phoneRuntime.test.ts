import { describe, expect, it, vi } from 'vitest';
import { Type } from '@earendil-works/pi-ai';
import { readPhoneModel, runPhoneTurn } from '@/local-host/runtime';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { setMobileAuthOwner, __testing as authOwner } from '@/auth/authOwnerGeneration';
import { createInbox } from '@/local-host/inbox';
import { recoverTasks, retainedTasks, transcript, updateTurn, type PhoneTask } from '@/local-host/tasks';

const model = { baseUrl: 'https://model.invalid/v1', model: 'sample', apiKey: 'fixture' };

function response(delta: object, finish: string) {
  const chunks = [{ role: 'assistant' }, delta, {}].map((item, i) =>
    'data: ' + JSON.stringify({ id: 'sample', model: 'sample', choices: [{ index: 0, delta: item,
      finish_reason: i === 2 ? finish : null }] }) + '\n\n');
  return new Response(chunks.join('') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}

describe('phone-local Pi', () => {
  it('executes local tools and supplies the result to the next model request', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ tool_calls: [{ id: 'local', type: 'function', index: 0,
        function: { name: 'read_clock', arguments: '{}' } }] }, 'tool_calls'))
      .mockResolvedValueOnce(response({ content: 'Finished' }, 'stop'));
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: '18:19' }], details: undefined }));
    const actual = await runPhoneTurn({ model, fetch: fetcher, signal: new AbortController().signal, text: 'time',
      onText: vi.fn(), onTool: vi.fn(), history: [], tools: [
        { name: 'read_clock', label: 'Clock', description: 'Read the clock', parameters: Type.Object({}), execute },
      ] });
    expect(actual).toBe('Finished');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String(fetcher.mock.calls[1][1]?.body)).toContain('18:19');
  });
  it('rejects a cancelled turn before model access', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetcher = vi.fn();
    await expect(runPhoneTurn({ model, fetch: fetcher, text: 'time', signal: controller.signal, history: [],
      onText: vi.fn(), onTool: vi.fn(), tools: [] })).rejects.toThrow('CANCELLED');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('never uses plain HTTP outside a local development fixture or endpoints with embedded secrets', () => {
    for (const baseUrl of ['http://test.invalid', 'https://example.org?key=abc', 'https://a:b@example.org', 'http://127.0.0.1']) {
      expect(readPhoneModel({ ...model, baseUrl })).toBeNull();
    }
    expect(readPhoneModel({ ...model, baseUrl: 'http://127.0.0.1:3333/v1' }, true)?.model).toBe('sample');
  });
  it('bounds local history by age, count and serialized size', () => {
    const now = Date.now();
    const task: PhoneTask = { id: 'one', turns: [{ question: 'hello', answer: '', state: 'done', tools: [], time: now }] };
    expect(retainedTasks(Array(132).fill(task), now)).toHaveLength(128);
    expect(retainedTasks([task], now + 31 * 86400000)).toEqual([]);
    expect(retainedTasks([task, { ...task, id: 'x'.repeat(2000000) }], now)).toEqual([task]);
  });
  it('never starts work on an old acceptance and resends only the receipt', async () => {
    setMobileAuthOwner('owner');
    const invoke = vi.fn().mockResolvedValueOnce({ state: 'accepted' })
      .mockResolvedValueOnce({ state: 'accepted', granted: true }).mockResolvedValueOnce({ state: 'completed' });
    try {
      const inbox = createInbox({ openLink: vi.fn(), invoke }, 'pc');
      await expect(inbox.accept('job')).rejects.toThrow('NOT_ACCEPTED');
      await inbox.accept('job');
      await inbox.report('job', 'done');
      expect(invoke).toHaveBeenLastCalledWith('pc', 'maker:phone-inbox:v1',
        [{ op: 'completed', jobId: 'job', result: 'done' }], expect.objectContaining({ noResultCache: true }));
    } finally { authOwner.reset(); }
  });
  it('blocks shared peers and account switches during link setup', async () => {
    setMobileAuthOwner('owner');
    const link = { openLink: vi.fn().mockImplementation(async () => { setMobileAuthOwner('new'); }), invoke: vi.fn() };
    try {
      await expect(createInbox(link, sharedTaskHostPeer('team', 'pc')).list()).rejects.toThrow('ACCESS_REVOKED');
      expect(link.openLink).not.toHaveBeenCalled();
      await expect(createInbox(link, 'pc').report('job', 'answer')).rejects.toThrow('ACCESS_REVOKED');
      expect(link.invoke).not.toHaveBeenCalled();
    } finally { authOwner.reset(); }
  });
  it('restores interrupted turns without resending or including partial answers', () => {
    const task: PhoneTask = { id: 'task', turns: [{ question: 'first', answer: 'ok', time: 1, state: 'done', tools: [] }] };
    const updated = updateTurn([], task, { question: 'next', answer: 'partial', time: 2, state: 'running', tools: ['share_text'] });
    const [recovered] = recoverTasks(JSON.stringify(updated));
    expect(recovered.turns[1].state).toBe('interrupted');
    expect(transcript(recovered).map(m => m.role)).toEqual(['user', 'assistant']);
    expect(JSON.stringify(transcript(recovered))).not.toContain('partial');
  });
});
