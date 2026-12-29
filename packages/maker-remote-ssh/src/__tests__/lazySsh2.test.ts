import { expect, it, vi } from 'vitest';

it('defers ssh2 until key generation, shares concurrent loads and retries failed imports', async () => {
  const unavailable = vi.fn(() => { throw new Error('ssh2 unavailable'); });
  vi.doMock('ssh2', unavailable);
  try {
    const { generateOpenSshEd25519KeyPair } = await import('../index.js');
    const { loadSsh2 } = await import('../loadSsh2.js');
    expect(unavailable).not.toHaveBeenCalled();
    const generate = () => generateOpenSshEd25519KeyPair('lazy-load');
    const attempts = [generate(), generate()];
    const first = loadSsh2();
    expect(loadSsh2()).toBe(first);
    const failures = await Promise.allSettled(attempts);
    expect(failures.map(result => result.status)).toEqual(['rejected', 'rejected']);
    expect(unavailable).toHaveBeenCalledTimes(1);
    vi.doUnmock('ssh2');
    const retry = loadSsh2();
    expect(retry).not.toBe(first);
    const pairs = await Promise.all([generate(), generate()]);
    expect(loadSsh2()).toBe(retry);
    for (const pair of pairs) expect(pair.publicKey).toMatch(/^ssh-ed25519 /);
  } finally {
    vi.doUnmock('ssh2');
  }
});
