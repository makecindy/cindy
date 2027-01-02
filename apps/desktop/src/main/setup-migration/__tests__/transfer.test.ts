import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  DeviceLinkError,
  SETUP_TRANSFER_SKILL_CHUNK_BYTES,
  SETUP_TRANSFER_SKILL_MAX_BYTES,
  SETUP_TRANSFER_SKILLS_VERSION,
  type SetupSecretBundle,
  type SetupTransferRequest,
} from '@cindy/device-link';

import {
  SetupTransferBox,
  createSetupTransferSource,
  isSetupTransferNotDispatched,
  negotiateSetupTransfer,
  requestSetupTransfer,
  type SetupTransferPrompt,
  type SetupTransferSourceDeps,
} from '../transfer.js';

const BUNDLE: SetupSecretBundle = {
  providers: [{ id: 'or', config: { id: 'or', runtimes: {} }, keys: { codex: 'sk-test-only' } }],
  mcpServers: [],
  builtinKeys: [],
  plugins: [],
};

function source(overrides: Partial<SetupTransferSourceDeps> = {}) {
  let owner: string | null = 'owner-a';
  const prompts: SetupTransferPrompt[] = [];
  const deps: SetupTransferSourceDeps = {
    ownerKey: () => owner,
    requesterName: async (id) => (id === 'dev-new' ? 'New MacBook' : null),
    describeSecrets: async (request) => request.providers.map((id) => `Provider ${id}`),
    describeSshHosts: async (hosts) => [...hosts],
    sshKeyFingerprint: () => 'SHA256:test',
    confirm: vi.fn(async (prompt: SetupTransferPrompt) => {
      prompts.push(prompt);
      return true;
    }),
    collectSecrets: vi.fn(async () => BUNDLE),
    authorizeSsh: vi.fn(async () => []),
    ...overrides,
  };
  const handle = createSetupTransferSource(deps);
  return { deps, handle, prompts, setOwner: (next: string | null) => (owner = next) };
}

function client(handle: ReturnType<typeof source>['handle'], tamper?: (reply: Record<string, unknown>) => void) {
  return {
    invoke: async (_deviceId: string, request: SetupTransferRequest) => {
      try {
        const reply = (await handle(JSON.parse(JSON.stringify(request)), 'dev-new')) as unknown as Record<string, unknown>;
        if (typeof reply.sealed === 'string') tamper?.(reply);
        return reply;
      } catch (error) {
        throw Object.assign(new Error(`[${(error as Error).message}] setup transfer unavailable`), { code: 'IPC_ERROR' });
      }
    },
    randomId: () => 'request-0001',
  };
}

describe('setup transfer', () => {
  it('copies keys only after the person there allowed it, showing the same code on both computers', async () => {
    const { handle, prompts } = source();
    const codes: string[] = [];
    const outcome = await requestSetupTransfer(client(handle), {
      deviceId: 'dev-old',
      secrets: { providers: ['or'], mcpServers: [], builtinKeys: [], plugins: [] },
      ssh: null,
      onCode: (code) => codes.push(code),
    });
    expect(outcome.secrets).toEqual(BUNDLE);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ requester: 'New MacBook', secrets: ['Provider or'], ssh: null });
    expect(codes).toEqual([prompts[0].code]);
    expect(prompts[0].code).toMatch(/^\d{6}$/);
  });

  it('reads nothing when refused, and the new computer learns why', async () => {
    const collectSecrets = vi.fn(async () => BUNDLE);
    const { handle } = source({ confirm: async () => false, collectSecrets });
    await expect(
      requestSetupTransfer(client(handle), {
        deviceId: 'dev-old',
        secrets: { providers: ['or'], mcpServers: [], builtinKeys: [], plugins: [] },
        ssh: null,
        onCode: () => {},
      }),
    ).rejects.toThrow('SETUP_TRANSFER_DECLINED');
    expect(collectSecrets).not.toHaveBeenCalled();
  });

  it.each(['caps', 'transfer', 'skill-chunk'] as const)(
    'does not blame this computer when the source link closes during %s',
    async (action) => {
      const invoke = vi.fn(async (_deviceId: string, request: SetupTransferRequest) => {
        if (request.action === action) {
          throw new DeviceLinkError('NOT_CONNECTED', 'control link closed by peer');
        }
        if (request.action === 'caps') return { setupTransfer: SETUP_TRANSFER_SKILLS_VERSION };
        return { publicKey: null, sealed: null, ssh: null, skills: [{ name: 'notes', outcome: 'approved' }] };
      });
      const deps = { invoke, randomId: () => 'request-0001' };
      if (action === 'skill-chunk') {
        const outcome = await requestSetupTransfer(deps, {
          deviceId: 'dev-old',
          secrets: null,
          ssh: null,
          skills: ['notes'],
          onCode: () => {},
        });
        await expect(outcome.fetchSkillArchive!('notes')).rejects.toThrow('SKILL_TRANSFER_FAILED');
      } else {
        await expect(requestSetupTransfer(deps, {
          deviceId: 'dev-old',
          secrets: { providers: ['or'], mcpServers: [], builtinKeys: [], plugins: [] },
          ssh: null,
          onCode: () => {},
        })).rejects.toThrow('SETUP_SOURCE_UNAVAILABLE');
      }
    },
  );

  it('preserves a local connection failure reported by the transport boundary during skill chunks', async () => {
    const invoke = vi.fn(async (_deviceId: string, request: SetupTransferRequest) => {
      if (request.action === 'caps') return { setupTransfer: SETUP_TRANSFER_SKILLS_VERSION };
      if (request.action === 'transfer') {
        return { publicKey: null, sealed: null, ssh: null, skills: [{ name: 'notes', outcome: 'approved' }] };
      }
      throw Object.assign(new Error('local connection unavailable'), { code: 'SETUP_LOCAL_CONNECTION_UNAVAILABLE' });
    });
    const outcome = await requestSetupTransfer({ invoke, randomId: () => 'request-0001' }, {
      deviceId: 'dev-old',
      secrets: null,
      ssh: null,
      skills: ['notes'],
      onCode: () => {},
    });
    await expect(outcome.fetchSkillArchive!('notes')).rejects.toThrow('SETUP_LOCAL_CONNECTION_UNAVAILABLE');
  });

  it('rejects a reply that was changed on the way', async () => {
    const { handle } = source();
    const flip = (reply: Record<string, unknown>) => {
      const sealed = reply.sealed as string;
      reply.sealed = `${sealed.slice(0, -2)}${sealed.endsWith('AA') ? 'BB' : 'AA'}`;
    };
    await expect(
      requestSetupTransfer(client(handle, flip), {
        deviceId: 'dev-old',
        secrets: { providers: ['or'], mcpServers: [], builtinKeys: [], plugins: [] },
        ssh: null,
        onCode: () => {},
      }),
    ).rejects.toThrow('SETUP_TRANSFER_INVALID');
  });

  it('answers one request at a time and stops if the account changed while asking', async () => {
    let release: (allowed: boolean) => void = () => {};
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => (release = resolve)));
    const harness = source({ confirm });
    const request = {
      action: 'transfer',
      requestId: 'request-0001',
      publicKey: new SetupTransferBox().publicKey,
      secrets: { providers: ['or'] },
      ssh: null,
    };
    const first = harness.handle(request, 'dev-new');
    await expect(harness.handle(request, 'dev-new')).rejects.toThrow('SETUP_TRANSFER_BUSY');
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    harness.setOwner('owner-b');
    release(true);
    await expect(first).rejects.toThrow('SETUP_SOURCE_UNAVAILABLE');
    expect(harness.deps.collectSecrets).not.toHaveBeenCalled();
  });

  it('streams multi-chunk local skills under the same single confirmation, enforces grant bounds, and cleans up', async () => {
    let clock = 1_000;
    const bigArchive = Buffer.alloc(SETUP_TRANSFER_SKILL_CHUNK_BYTES * 2 + 1234, 0x5a);
    bigArchive.write('PK\x03\x04', 0, 'binary');
    const expectedSha = createHash('sha256').update(bigArchive).digest('hex');
    const packSkill = vi.fn(async (name: string) => {
      if (name === 'big-skill') return { buffer: bigArchive, sha256: expectedSha };
      throw Object.assign(new Error('SKILL_NOT_FOUND'), { code: 'SKILL_NOT_FOUND' });
    });
    const { handle, prompts } = source({
      now: () => clock,
      describeSkills: async (names) => names.filter((n) => n === 'big-skill'),
      packSkill,
    });
    const outcome = await requestSetupTransfer(client(handle), {
      deviceId: 'dev-old',
      secrets: { providers: ['or'], mcpServers: [], builtinKeys: [], plugins: [] },
      ssh: null,
      skills: ['big-skill', 'missing-skill'],
      onCode: () => {},
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0].skills).toEqual(['big-skill']);
    expect(outcome.skills).toEqual([
      { name: 'big-skill', outcome: 'approved' },
      { name: 'missing-skill', outcome: 'failed', code: 'SKILL_NOT_FOUND' },
    ]);
    const downloaded = await outcome.fetchSkillArchive!('big-skill');
    expect(downloaded.equals(bigArchive)).toBe(true);
    expect(packSkill).toHaveBeenCalledTimes(1);
    await expect(outcome.fetchSkillArchive!('big-skill')).rejects.toThrow('SETUP_TRANSFER_DECLINED');
    await outcome.finishSkills?.();
  });

  it('rejects skill chunk tampering, domain confusion, expired grant, wrong device, and oversized archives', async () => {
    let clock = 1_000;
    const tiny = Buffer.from('PK\x03\x04hello-skill');
    const tinySha = createHash('sha256').update(tiny).digest('hex');
    const tooBig = Buffer.alloc(SETUP_TRANSFER_SKILL_MAX_BYTES + 1, 1);
    const { handle } = source({
      now: () => clock,
      describeSkills: async (names) => [...names],
      packSkill: async (name) =>
        name === 'huge'
          ? { buffer: tooBig, sha256: createHash('sha256').update(tooBig).digest('hex') }
          : { buffer: tiny, sha256: tinySha },
    });

    const oversized = await requestSetupTransfer(client(handle), {
      deviceId: 'dev-old',
      secrets: null,
      ssh: null,
      skills: ['huge'],
      onCode: () => {},
    });
    await expect(oversized.fetchSkillArchive!('huge')).rejects.toThrow('SKILL_TOO_LARGE');

    const box = new SetupTransferBox();
    await handle(
      { action: 'transfer', requestId: 'request-0002', publicKey: box.publicKey, secrets: null, ssh: null, skills: ['ok'] },
      'dev-new',
    );
    await expect(
      handle({ action: 'skill-chunk', requestId: 'request-0002', skillName: 'ok', chunkIndex: 0 }, 'dev-other'),
    ).rejects.toThrow('SETUP_TRANSFER_DECLINED');

    const chunkReply = (await handle(
      { action: 'skill-chunk', requestId: 'request-0002', skillName: 'ok', chunkIndex: 0 },
      'dev-new',
    )) as { publicKey: string; sealed: string };
    expect(() => box.open(chunkReply.publicKey, 'request-0002', chunkReply.sealed)).toThrow('SETUP_TRANSFER_INVALID');
    expect(() => box.openSkillChunk(chunkReply.publicKey, 'request-0002', 'other-skill', 0, chunkReply.sealed)).toThrow('SETUP_TRANSFER_INVALID');

    await handle(
      { action: 'transfer', requestId: 'request-0003', publicKey: box.publicKey, secrets: null, ssh: null, skills: ['ok'] },
      'dev-new',
    );
    clock += 6 * 60_000;
    await expect(
      handle({ action: 'skill-chunk', requestId: 'request-0003', skillName: 'ok', chunkIndex: 0 }, 'dev-new'),
    ).rejects.toThrow('SETUP_TRANSFER_DECLINED');
  });

  it('stays backwards-compatible with v1 sources that do not advertise skill transfer', async () => {
    const { handle } = source();
    const outcome = await requestSetupTransfer(client(handle), {
      deviceId: 'dev-old',
      secrets: { providers: ['or'], mcpServers: [], builtinKeys: [], plugins: [] },
      ssh: null,
      skills: ['local-one'],
      onCode: () => {},
    });
    expect(outcome.secrets).toEqual(BUNDLE);
    expect(outcome.skills).toEqual([{ name: 'local-one', outcome: 'failed', code: 'SETUP_SOURCE_OUTDATED' }]);
  });

  it('starts the 5-minute skill grant TTL only after authorizeSsh finishes and leaves no grant on failure or owner switch', async () => {
    let clock = 1_000;
    const tiny = Buffer.from('PK\x03\x04slow-ssh');
    const tinySha = createHash('sha256').update(tiny).digest('hex');
    const sshKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr7 new@mac';

    const slow = source({
      now: () => clock,
      describeSkills: async (names) => [...names],
      packSkill: async () => ({ buffer: tiny, sha256: tinySha }),
      authorizeSsh: async (req) => {
        clock += 4 * 60_000;
        return req.hosts.map((host) => ({ host, outcome: 'added' as const }));
      },
    });
    const outcome = await requestSetupTransfer(client(slow.handle), {
      deviceId: 'dev-old',
      secrets: null,
      ssh: { publicKey: sshKey, hosts: ['web'] },
      skills: ['my-skill'],
      onCode: () => {},
    });
    clock += 2 * 60_000;
    const downloaded = await outcome.fetchSkillArchive!('my-skill');
    expect(downloaded.equals(tiny)).toBe(true);

    const box = new SetupTransferBox();
    const switched = source({
      now: () => clock,
      describeSkills: async (names) => [...names],
      packSkill: async () => ({ buffer: tiny, sha256: tinySha }),
      authorizeSsh: async (req) => {
        switched.setOwner('owner-b');
        return req.hosts.map((host) => ({ host, outcome: 'added' as const }));
      },
    });
    await expect(
      switched.handle(
        {
          action: 'transfer',
          requestId: 'request-0009',
          publicKey: box.publicKey,
          secrets: null,
          ssh: { publicKey: sshKey, hosts: ['web'] },
          skills: ['my-skill'],
        },
        'dev-new',
      ),
    ).rejects.toThrow('SETUP_SOURCE_UNAVAILABLE');
    switched.setOwner('owner-a');
    await expect(
      switched.handle(
        { action: 'skill-chunk', requestId: 'request-0009', skillName: 'my-skill', chunkIndex: 0 },
        'dev-new',
      ),
    ).rejects.toThrow('SETUP_TRANSFER_DECLINED');
  });

  it('marks pre-dispatch negotiation and onCode failures as not dispatched, while leaving post-dispatch transfer failures marked as dispatched', async () => {
    const capsUnavailable = vi.fn(async (_deviceId: string, request: SetupTransferRequest) => {
      expect(request.action).toBe('caps');
      throw new DeviceLinkError('NOT_CONNECTED', 'source offline');
    });
    const capsErr = await requestSetupTransfer(
      { invoke: capsUnavailable, randomId: () => 'request-0010' },
      {
        deviceId: 'dev-old',
        secrets: { providers: ['or'], mcpServers: [], builtinKeys: [], plugins: [] },
        ssh: null,
        onCode: () => {},
      },
    ).catch((err) => err);
    expect(capsErr).toBeInstanceOf(Error);
    expect((capsErr as Error).message).toBe('SETUP_SOURCE_UNAVAILABLE');
    expect(isSetupTransferNotDispatched(capsErr)).toBe(true);
    expect(capsUnavailable).toHaveBeenCalledTimes(1);

    const outdatedInvoke = vi.fn(async (_deviceId: string, request: SetupTransferRequest) => {
      expect(request.action).toBe('caps');
      return { setupTransfer: 1 };
    });
    const outdatedErr = await negotiateSetupTransfer(
      { invoke: outdatedInvoke },
      { deviceId: 'dev-old', hasSecrets: false, hasSsh: false, skills: ['local-one'] },
    ).catch((err) => err);
    expect(outdatedErr).toBeInstanceOf(Error);
    expect((outdatedErr as Error).message).toBe('SETUP_SOURCE_OUTDATED');
    expect(isSetupTransferNotDispatched(outdatedErr)).toBe(true);

    const onCodeInvoke = vi.fn(async (_deviceId: string, request: SetupTransferRequest) => {
      if (request.action === 'caps') return { setupTransfer: SETUP_TRANSFER_SKILLS_VERSION };
      throw new Error('transfer should not have been dispatched');
    });
    const onCodeErr = await requestSetupTransfer(
      { invoke: onCodeInvoke, randomId: () => 'request-0011' },
      {
        deviceId: 'dev-old',
        secrets: { providers: ['or'], mcpServers: [], builtinKeys: [], plugins: [] },
        ssh: null,
        onCode: () => {
          throw new Error('UI_CLOSED');
        },
      },
    ).catch((err) => err);
    expect(onCodeErr).toBeInstanceOf(Error);
    expect(isSetupTransferNotDispatched(onCodeErr)).toBe(true);
    expect(onCodeInvoke).toHaveBeenCalledTimes(1);

    const dispatchedInvoke = vi.fn(async (_deviceId: string, request: SetupTransferRequest) => {
      if (request.action === 'caps') return { setupTransfer: SETUP_TRANSFER_SKILLS_VERSION };
      throw new DeviceLinkError('NOT_CONNECTED', 'dropped after dispatch');
    });
    const dispatchedErr = await requestSetupTransfer(
      { invoke: dispatchedInvoke, randomId: () => 'request-0012' },
      {
        deviceId: 'dev-old',
        secrets: { providers: ['or'], mcpServers: [], builtinKeys: [], plugins: [] },
        ssh: null,
        onCode: () => {},
      },
    ).catch((err) => err);
    expect(dispatchedErr).toBeInstanceOf(Error);
    expect((dispatchedErr as Error).message).toBe('SETUP_SOURCE_UNAVAILABLE');
    expect(isSetupTransferNotDispatched(dispatchedErr)).toBe(false);
    expect(dispatchedInvoke).toHaveBeenCalledTimes(2);
  });
});
