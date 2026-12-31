import { describe, expect, it, vi } from 'vitest';
import { generateSharedImage } from '../sharedImageClient';
import { runLocalSharedImage } from '../sharedImageFailure';
import { createSharedImageJobs } from '../sharedImageJobs';
import { createCodexImageAuthAcquirer } from '../../cindy-brain/codexImageAuthBinding';
import { createCodexImageChannel } from '../../cindy-brain/codexImageClient';
import { decodeImageResponse } from '../../cindy-brain/imageChannelRegistry';

describe('shared image result delivery', () => {
  it('releases the accepted job when the start acknowledgement is lost', async () => {
    const jobs = createSharedImageJobs();
    const allow = () => undefined;
    const generate = async () => ({ buffer: Buffer.from('image'), mimeType: 'image/png' });
    const invoke = vi.fn<Parameters<typeof generateSharedImage>[0]>(async (command) => {
      if (command.action === 'start') {
        jobs.start('guest', command.requestId, allow, generate);
        throw new Error('start acknowledgement timed out');
      }
      if (command.action === 'release') {
        jobs.release('guest', command.requestId);
        return {};
      }
      throw new Error('unexpected result read');
    });
    try {
      await expect(generateSharedImage(invoke, {
        op: 'shared-image', action: 'start', requestId: 'first',
        providerId: 'openai', model: 'openai/gpt-image-2', prompt: 'blue square',
      }, new AbortController().signal)).rejects.toThrow('start acknowledgement timed out');
      expect(invoke.mock.calls.map(([command]) => command.action)).toEqual(['start', 'release']);
      expect(() => jobs.start('guest', 'second', allow, generate)).not.toThrow();
    } finally {
      jobs.dispose();
    }
  });

  it('isolates concurrent relayed guests and keeps released records from blocking new jobs', () => {
    const jobs = createSharedImageJobs();
    const allow = () => undefined;
    const generate = async () => ({ buffer: Buffer.from('image'), mimeType: 'image/png' });
    try {
      jobs.start('coordinator', 'first', allow, generate, 'guest-one');
      jobs.start('coordinator', 'second', allow, generate, 'guest-two');
      expect(() => jobs.start('coordinator', 'third', allow, generate, 'guest-one')).toThrow('SHARED_IMAGE_BUSY');
      jobs.release('coordinator', 'first');
      jobs.release('coordinator', 'second');
      for (let i = 0; i < 65; i += 1) {
        const request = String(i);
        jobs.start('coordinator', request, allow, generate, 'guest-one');
        jobs.release('coordinator', request);
      }
    } finally {
      jobs.dispose();
    }
  });

  it('does not execute the same request twice and binds reads to its controller', async () => {
    const jobs = createSharedImageJobs();
    const assertAllowed = vi.fn();
    const generate = vi.fn(async () => ({ buffer: Buffer.from('image'), mimeType: 'image/png' }));
    try {
      jobs.start('guest-one', 'request', assertAllowed, generate);
      jobs.start('guest-one', 'request', assertAllowed, generate);
      await vi.waitFor(async () => expect(await jobs.read('guest-one', 'request', 0)).toEqual({
        state: 'complete', data: 'aW1hZ2U=', mimeType: 'image/png', size: 5,
      }));
      expect(generate).toHaveBeenCalledTimes(1);
      await expect(jobs.read('guest-two', 'request', 0)).rejects.toThrow();
      assertAllowed.mockImplementation(() => { throw new Error('revoked'); });
      await expect(jobs.read('guest-one', 'request', 0)).rejects.toThrow('revoked');
    } finally {
      jobs.dispose();
    }
  });
});

describe('shared image failure reasons', () => {
  const request = {
    op: 'shared-image', action: 'start', requestId: 'request',
    providerId: 'openai', model: 'openai/gpt-image-2', prompt: 'private prompt',
  } as const;

  function setup(options: { acquire?: () => Promise<null>; fetch?: typeof fetch; allowed?: () => void } = {}) {
    const onFailure = vi.fn();
    const jobs = createSharedImageJobs(onFailure);
    const assertAllowed = options.allowed ?? (() => undefined);
    const fetchImplementation = vi.fn(options.fetch ?? (async () => { throw new Error('unexpected request'); }));
    const acquireAuth = createCodexImageAuthAcquirer({
      resolveSubscriptionPoolProvider: () => null,
      acquireSubscriptionAccount: options.acquire ?? (async () => null),
      getChatgptBridgeAuthForDispatch: async () => ({ accessToken: 'token', accountId: 'account', canDispatch: () => true }),
      invalidateChatgptBridgeAuth: async () => undefined,
    } as unknown as Parameters<typeof createCodexImageAuthAcquirer>[0]);
    const generate = (signal: AbortSignal) => runLocalSharedImage(async () => {
      assertAllowed();
      const auth = await acquireAuth(request.providerId, request.model, true);
      const channel = createCodexImageChannel({
        hasOAuthLogin: () => true, getAuth: auth.getAuth, fetchImplementation,
        beforeDispatch: () => { assertAllowed(); auth.assertDispatchable(); },
      });
      return decodeImageResponse(await channel.generateImage({ model: request.model, prompt: request.prompt, signal }));
    });
    const replies: unknown[] = [];
    const borrow = () => generateSharedImage(async command => {
      if (command.action === 'start') {
        jobs.start('guest', command.requestId, assertAllowed, generate);
        return { accepted: true };
      }
      if (command.action === 'release') return jobs.release('guest', command.requestId);
      await vi.waitFor(() => expect(jobs.activeCount()).toBe(0));
      const reply = await jobs.read('guest', command.requestId, command.offset);
      replies.push(reply);
      return reply;
    }, request, new AbortController().signal);
    return { jobs, borrow, replies, onFailure, fetchImplementation };
  }

  it.each([
    ['[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"","reasons":["belowReserve"]}', 'below-reserve'],
    ['No subscription account is available', 'source-unavailable'],
    ['[SUBSCRIPTION_ACCOUNTS_FULL] every available subscription account has reached its concurrency limit', 'busy'],
    ['SHARED_IMAGE_UNAVAILABLE', 'source-unavailable'],
    ['[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected', 'source-unavailable'],
    ['[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login', 'source-unavailable'],
    ['[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in', 'source-unavailable'],
  ])('reports an account refusal as not sent: %s', async (message, reason) => {
    const test = setup({ acquire: async () => { throw new Error(message); } });
    try {
      await expect(test.borrow()).rejects.toMatchObject({ reason, notSent: true });
      expect(test.fetchImplementation).not.toHaveBeenCalled();
      expect(test.replies).toEqual([{ state: 'failed', reason, notSent: true }]);
    } finally {
      test.jobs.dispose();
    }
  });

  it.each([
    ['an upstream error', async () => new Response('user@example.com /Users/me "belowReserve" private prompt', { status: 500 }), 'upstream-rejected'],
    ['a lost connection', async () => { throw new Error('socket closed for user@example.com'); }, 'unknown'],
    ['a timeout', async () => { throw new DOMException('timed out', 'TimeoutError'); }, 'timeout'],
    ['a response without an image', async () => Response.json({ data: [] }), 'invalid-result'],
    ['a response that is not an image', async () => Response.json({ data: [{ b64_json: 'bm90IGFuIGltYWdl' }] }), 'invalid-result'],
  ] as const)('never claims a dispatched request was not sent after %s', async (_name, fetch, reason) => {
    const test = setup({ fetch });
    try {
      await expect(test.borrow()).rejects.toMatchObject({ reason, notSent: false });
      expect(test.fetchImplementation).toHaveBeenCalledTimes(1);
      expect(test.replies).toEqual([{ state: 'failed', reason }]);
      expect(test.onFailure).toHaveBeenCalledTimes(1);
    } finally {
      test.jobs.dispose();
    }
  });

  it('reports an empty decoded result as invalid without claiming it was not sent', async () => {
    await expect(runLocalSharedImage(async () => decodeImageResponse({ data: [] })))
      .rejects.toMatchObject({ reason: 'invalid-result', notSent: false });
  });

  it('keeps the outcome uncertain when access is revoked while the request is in flight', async () => {
    let allowed = true;
    const test = setup({
      allowed: () => { if (!allowed) throw new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] revoked'); },
      fetch: async () => {
        allowed = false;
        return Response.json({ data: [{ b64_json: Buffer.from('89504e470d0a1a0a', 'hex').toString('base64') }] });
      },
    });
    try {
      await expect(test.borrow()).rejects.toThrow('revoked');
      expect(test.onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'not-allowed', notSent: false }));
    } finally {
      test.jobs.dispose();
    }
  });

  it('does not report a request the borrower already released', async () => {
    const test = setup();
    try {
      test.jobs.start('guest', 'released', () => undefined, signal => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
      await Promise.resolve();
      test.jobs.release('guest', 'released');
      await new Promise(resolve => setImmediate(resolve));
      expect(test.onFailure).not.toHaveBeenCalled();
    } finally {
      test.jobs.dispose();
    }
  });

  it('still reads as a plain failure for an older borrower that only knows the state field', async () => {
    const test = setup({ acquire: async () => { throw new Error('No subscription account is available'); } });
    const readLikeOlderBorrower = (reply: unknown) => {
      const { state, data } = reply as Record<string, unknown>;
      if (state === 'pending') return 'waiting';
      return state === 'complete' && typeof data === 'string' ? 'complete' : 'SHARED_IMAGE_UNAVAILABLE';
    };
    try {
      await expect(test.borrow()).rejects.toThrow('SHARED_IMAGE_UNAVAILABLE');
      expect(test.replies.map(readLikeOlderBorrower)).toEqual(['SHARED_IMAGE_UNAVAILABLE']);
    } finally {
      test.jobs.dispose();
    }
  });
});
