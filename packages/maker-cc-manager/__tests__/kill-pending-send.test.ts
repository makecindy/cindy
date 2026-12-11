import { describe, expect, it } from 'vitest';

import {
  SessionRegistry,
  type SdkQueryFactory,
  type SdkQueryLike,
} from '../src/session-registry.js';

function buildBlockingFactory(): SdkQueryFactory {
  return (opts): SdkQueryLike => {
    async function* gen(): AsyncGenerator<unknown> {
      yield { type: 'system', subtype: 'init', session_id: 'sdk-uuid', cwd: opts.cwd, model: opts.model };
      for await (const _ of opts.inputStream) {
      }
      await new Promise((r) => setTimeout(r, 150));
      yield { type: 'result', subtype: 'success' };
    }
    const g = gen();
    return {
      [Symbol.asyncIterator]: () => g,
      async interrupt() {},
      async setModel() {},
      async setPermissionMode() {},
      async applyFlagSettings() {},
    };
  };
}

describe('kill 终止窗口的 sendMessage 拒绝 (Greptile P1)', () => {
  it('rejects sendMessage with SESSION_KILL_PENDING while a forceful kill is still settling', async () => {
    const registry = new SessionRegistry({ sdkQueryFactory: buildBlockingFactory() });
    const session = await registry.create({ sessionId: 's1', cwd: '/repo', model: 'm', env: {} });

    const killP = registry.kill('s1');
    await new Promise((r) => setTimeout(r, 20));
    expect(session.alive).toBe(true);

    expect(() => registry.sendMessage('s1', { text: 'hello' })).toThrowError(/SESSION_KILL_PENDING|being killed/);

    await killP;
  });

  it('still throws SESSION_NOT_FOUND after the session fully exits (not the kill-pending code)', async () => {
    const registry = new SessionRegistry({ sdkQueryFactory: buildBlockingFactory() });
    await registry.create({ sessionId: 's2', cwd: '/repo', model: 'm', env: {} });

    await registry.close('s2');
    expect(() => registry.sendMessage('s2', { text: 'hello' })).toThrowError(/SESSION_NOT_FOUND|no longer alive/);
  });
  it('kill resolves only after the consume loop has fully exited (daemon-side settle guarantee)', async () => {
    const registry = new SessionRegistry({ sdkQueryFactory: buildBlockingFactory() });
    const session = await registry.create({ sessionId: 's3', cwd: '/repo', model: 'm', env: {} });
    await registry.kill('s3');
    expect(session.alive).toBe(false);
  });

  it('escalates to query.close() when the loop ignores interrupt, and resolves after the loop exits', async () => {
    let closeCalls = 0;
    const factory: SdkQueryFactory = (opts): SdkQueryLike => {
      let release: (() => void) | undefined;
      async function* gen(): AsyncGenerator<unknown> {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-uuid', cwd: opts.cwd, model: opts.model };
        for await (const _ of opts.inputStream) {
        }
        await new Promise<void>((r) => {
          release = r;
        });
        yield { type: 'result', subtype: 'success' };
      }
      const g = gen();
      return {
        [Symbol.asyncIterator]: () => g,
        async interrupt() {},
        close() {
          closeCalls += 1;
          release?.();
        },
        async setModel() {},
        async setPermissionMode() {},
        async applyFlagSettings() {},
      };
    };
    const registry = new SessionRegistry({
      sdkQueryFactory: factory,
      killSettleWatchdogMs: 100,
      killCloseGraceMs: 1_000,
    });
    const session = await registry.create({ sessionId: 's4', cwd: '/repo', model: 'm', env: {} });

    await registry.kill('s4');

    expect(closeCalls).toBe(1);
    expect(session.alive).toBe(false);
  });

  it('throws SESSION_KILL_TIMEOUT when the loop never exits — keeps the session alive instead of a false exit', async () => {
    let closeCalls = 0;
    const factory: SdkQueryFactory = (opts): SdkQueryLike => {
      async function* gen(): AsyncGenerator<unknown> {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-uuid', cwd: opts.cwd, model: opts.model };
        for await (const _ of opts.inputStream) {
        }
        await new Promise<void>(() => {});
      }
      const g = gen();
      return {
        [Symbol.asyncIterator]: () => g,
        async interrupt() {},
        close() {
          closeCalls += 1;
        },
        async setModel() {},
        async setPermissionMode() {},
        async applyFlagSettings() {},
      };
    };
    const registry = new SessionRegistry({
      sdkQueryFactory: factory,
      killSettleWatchdogMs: 100,
      killCloseGraceMs: 100,
    });
    const session = await registry.create({ sessionId: 's5', cwd: '/repo', model: 'm', env: {} });

    await expect(registry.kill('s5')).rejects.toThrowError(/SESSION_KILL_TIMEOUT/);

    expect(session.alive).toBe(true);
    expect(() => registry.sendMessage('s5', { text: 'hello' })).toThrowError(/SESSION_KILL_PENDING|being killed/);

    await expect(registry.kill('s5')).rejects.toThrowError(/SESSION_KILL_TIMEOUT/);
    expect(closeCalls).toBe(2);
  });
});
