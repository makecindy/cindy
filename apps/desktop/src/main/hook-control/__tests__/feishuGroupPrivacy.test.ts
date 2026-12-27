import { describe, expect, it, vi } from 'vitest';
import { feishuReplyPolicy, restrictFeishuOutcome } from '../feishuGroupPrivacy.js';

const read = vi.hoisted(() => vi.fn());
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(), readFileSync: read,
}));

const key = 'feishu:topic:cli_app:oc_group:om_root:ou_user:g1';
describe('official Feishu reply policy', () => {
  it('matches only selected group lanes, including topic continuations', () => {
    const settings = { groups: ['oc_group'], replies: ['approved'], fallback: 'held' };
    read.mockReturnValue(JSON.stringify(settings));
    expect(feishuReplyPolicy(key)?.replies).toEqual(['approved']);
    expect(feishuReplyPolicy(key.replace('oc_group', 'oc_other'))).toBeNull();
    expect(feishuReplyPolicy('feishu:dm:cli_app:ou_user:g1')).toBeNull();
    expect(feishuReplyPolicy(key, 'oc_other')?.replies).toEqual([]);
    expect(feishuReplyPolicy('telegram:group:1:2:g0')).toBeNull();
  });

  it('fails closed on unreadable or malformed policies and rejects private media', () => {
    read.mockReturnValue('{');
    expect(feishuReplyPolicy(key)?.replies).toEqual([]);
    read.mockReturnValue(JSON.stringify({ groups: ['oc_group'], fallback: 'held', replies: ['file:///local'] }));
    expect(feishuReplyPolicy(key)?.replies).toEqual([]);
    read.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EACCES' }); });
    expect(feishuReplyPolicy(key)?.replies).toEqual([]);
    read.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ENOENT' }); });
    expect(feishuReplyPolicy(key)).toBeNull();
  });

  it('does not forward process metadata, partial choices or errors', () => {
    const policy = { replies: ['public'], fallback: 'held' };
    const result = { status: 'ok' as const, durationMs: 5, errorMessage: 'private', finalText: 'REPLY_1', process: { private: true } };
    expect(restrictFeishuOutcome(policy, result as unknown as Parameters<typeof restrictFeishuOutcome>[1])).toEqual({
      status: 'ok', durationMs: 5, errorMessage: null, finalText: 'public',
    });
  });
});
