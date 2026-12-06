/**
 * Unit, protocol boundary of the new-computer setup keys/SSH step
 * (docs/product-rules/new-device-setup-migration.md §3 invariant 1, §4). New channel: no existing
 * coverage. Each case is the smallest request or reply that must not be acted on, or that may
 * only be acted on in its bounded form.
 */
import { describe, expect, it } from 'vitest';

import { INVOKE_TIMEOUT_OVERRIDES_MS, REMOTE_INVOKE_ALLOWLIST } from '../allowlist.js';
import {
  SETUP_TRANSFER_CHANNEL,
  SETUP_TRANSFER_SKILL_CHUNK_BYTES,
  SETUP_TRANSFER_SKILL_MAX_BYTES,
  SETUP_TRANSFER_TIMEOUT_MS,
  parseSetupSecretBundle,
  parseSetupTransferReply,
  parseSetupTransferRequest,
  parseSetupTransferSkillChunkPayload,
  parseSetupTransferSkillChunkReply,
} from '../setupTransfer.js';

const PUBLIC_KEY = 'A'.repeat(59);
const SSH_KEY = `ssh-ed25519 ${'A'.repeat(68)} cindy-setup@new-mac`;

describe('setup transfer protocol', () => {
  it('is a same-account invoke channel with room for a person to answer', () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(SETUP_TRANSFER_CHANNEL)).toBe(true);
    expect(INVOKE_TIMEOUT_OVERRIDES_MS[SETUP_TRANSFER_CHANNEL]).toBe(SETUP_TRANSFER_TIMEOUT_MS);
  });

  it('accepts only requests that name what they want and how to seal it', () => {
    const base = { action: 'transfer', requestId: 'request-0001', publicKey: PUBLIC_KEY };
    // Nothing asked: there is nothing a person could allow.
    expect(() => parseSetupTransferRequest({ ...base, secrets: null, ssh: null })).toThrow('SETUP_TRANSFER_INVALID');
    expect(() => parseSetupTransferRequest({ ...base, publicKey: 'short', secrets: { providers: ['or'] } })).toThrow();
    // Only plain API-key built-ins may be asked for; the xAI sign-in blob never.
    expect(
      parseSetupTransferRequest({ ...base, secrets: { providers: ['or'], builtinKeys: ['brave', 'xai', 'voice-asr'] } }),
    ).toMatchObject({ secrets: { providers: ['or'], builtinKeys: ['brave'], mcpServers: [], plugins: [] }, ssh: null });
    // SSH: one generated ed25519 line, never anything that could carry options or commands.
    expect(() =>
      parseSetupTransferRequest({ ...base, ssh: { publicKey: `command="sh" ${SSH_KEY}`, hosts: ['web'] } }),
    ).toThrow('SETUP_TRANSFER_INVALID');
    expect(parseSetupTransferRequest({ ...base, ssh: { publicKey: SSH_KEY, hosts: ['web', 'web', 'bad host'] } })).toMatchObject({
      ssh: { publicKey: SSH_KEY, hosts: ['web'] },
    });
  });

  it('treats a reply with keys but no sealing key as unreadable', () => {
    expect(() => parseSetupTransferReply({ publicKey: null, sealed: 'abc', ssh: null })).toThrow('SETUP_TRANSFER_INVALID');
    expect(parseSetupTransferReply({ publicKey: null, sealed: null, ssh: [{ host: 'web', outcome: 'added' }, { host: 'x', outcome: 'maybe' }] }))
      .toEqual({ publicKey: null, sealed: null, ssh: [{ host: 'web', outcome: 'added' }] });
  });

  it('drops copied values the new computer must not apply', () => {
    const bundle = parseSetupSecretBundle({
      providers: [
        { id: 'or', config: { id: 'or', runtimes: {} }, keys: { codex: 'sk-test', '__proto__': 'x' } },
        // Config of another connection than the one named.
        { id: 'a', config: { id: 'b' }, keys: { codex: 'sk-test' } },
      ],
      mcpServers: [{ id: 'docs', url: 'file:///etc/passwd', headers: {}, token: 't' }],
      builtinKeys: [{ id: 'xai', value: '{"refresh":"r"}' }, { id: 'brave', value: 'BSA-test' }],
      plugins: [{ ghostId: 'gmail', namespace: null, secrets: { api_key: 'k' } }],
    });
    expect(bundle).toEqual({
      providers: [{ id: 'or', config: { id: 'or', runtimes: {} }, keys: { codex: 'sk-test' } }],
      mcpServers: [],
      builtinKeys: [{ id: 'brave', value: 'BSA-test' }],
      plugins: [{ ghostId: 'gmail', namespace: null, secrets: { api_key: 'k' } }],
    });
  });
});


describe('MCP bundle completeness', () => {
  it.each([
    { headers: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`X-${i}`, 'fake'])) },
    { headers: { ['X'.repeat(257)]: 'fake' } },
    { headers: { 'X-Key': 'f'.repeat(4097) } },
    { headers: { 'X-Key': '' } },
    { headers: { ' X-Key ': 'fake' } },
    { headers: [] },
    { token: '' },
    { token: 't'.repeat(16385) },
  ])('rejects a whole MCP entry instead of accepting filtered credentials: %j', (overrides) => {
    const good = { id: 'good', url: 'https://example.test/mcp', headers: { 'X-Key': 'fake' }, token: null };
    const parsed = parseSetupSecretBundle({
      providers: [], plugins: [], builtinKeys: [{ id: 'brave', value: 'fake-brave' }],
      mcpServers: [{ ...good, id: 'bad', ...overrides }, good],
    });
    expect(parsed.mcpServers).toEqual([good]);
    expect(parsed.builtinKeys).toEqual([{ id: 'brave', value: 'fake-brave' }]);
  });

  it('accepts the exact valid bounds and legacy null-token shape', () => {
    const headers = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [i === 0 ? 'X'.repeat(256) : `X-${i}`, 'v'.repeat(4096)]));
    const server = { id: 'docs', url: 'https://example.test/mcp', headers, token: 't'.repeat(16384) };
    expect(parseSetupSecretBundle({ mcpServers: [server] }).mcpServers).toEqual([server]);
    expect(parseSetupSecretBundle({ mcpServers: [{ ...server, token: null }] }).mcpServers).toEqual([{ ...server, token: null }]);
  });
});

describe('v2 local skill transfer protocol', () => {
  it('parses skills-only transfer requests and rejects invalid or traversal skill names', () => {
    const base = { action: 'transfer', requestId: 'request-0001', publicKey: PUBLIC_KEY, secrets: null, ssh: null };
    expect(parseSetupTransferRequest({ ...base, skills: ['my-skill', 'my-skill', '../evil', 'a/b'] })).toEqual({
      ...base,
      skills: ['my-skill'],
    });
    expect(() => parseSetupTransferRequest({ ...base, skills: ['../evil', ''] })).toThrow('SETUP_TRANSFER_INVALID');
    expect(parseSetupTransferRequest({ action: 'skill-chunk', requestId: 'request-0001', skillName: 'my-skill', chunkIndex: 0 }))
      .toEqual({ action: 'skill-chunk', requestId: 'request-0001', skillName: 'my-skill', chunkIndex: 0 });
    expect(() => parseSetupTransferRequest({ action: 'skill-chunk', requestId: 'request-0001', skillName: '../evil', chunkIndex: 0 }))
      .toThrow('SETUP_TRANSFER_INVALID');
    expect(() => parseSetupTransferRequest({ action: 'skill-chunk', requestId: 'request-0001', skillName: 'my-skill', chunkIndex: 32 }))
      .toThrow('SETUP_TRANSFER_INVALID');
    expect(parseSetupTransferRequest({ action: 'skill-done', requestId: 'request-0001' }))
      .toEqual({ action: 'skill-done', requestId: 'request-0001' });
  });

  it('bounds skill replies and decrypted chunk payloads while staying compatible with v1 replies', () => {
    expect(parseSetupTransferReply({ publicKey: null, sealed: null, ssh: null })).toEqual({
      publicKey: null,
      sealed: null,
      ssh: null,
    });
    expect(
      parseSetupTransferReply({
        publicKey: null,
        sealed: null,
        ssh: null,
        skills: [
          { name: 'my-skill', outcome: 'approved' },
          { name: 'missing', outcome: 'failed', code: 'SKILL_NOT_FOUND' },
          { name: '../bad', outcome: 'approved' },
        ],
      }),
    ).toEqual({
      publicKey: null,
      sealed: null,
      ssh: null,
      skills: [
        { name: 'my-skill', outcome: 'approved' },
        { name: 'missing', outcome: 'failed', code: 'SKILL_NOT_FOUND' },
      ],
    });
    expect(parseSetupTransferSkillChunkReply({ publicKey: PUBLIC_KEY, sealed: 'abcd1234' })).toEqual({
      publicKey: PUBLIC_KEY,
      sealed: 'abcd1234',
    });
    expect(() => parseSetupTransferSkillChunkReply({ publicKey: null, sealed: 'abcd' })).toThrow('SETUP_TRANSFER_INVALID');

    const validPayload = {
      skillName: 'my-skill',
      chunkIndex: 0,
      totalChunks: 2,
      totalBytes: SETUP_TRANSFER_SKILL_CHUNK_BYTES + 10,
      sha256: 'a'.repeat(64),
      dataBase64: 'AAAA',
    };
    expect(parseSetupTransferSkillChunkPayload(validPayload)).toEqual(validPayload);
    expect(() => parseSetupTransferSkillChunkPayload({ ...validPayload, totalBytes: SETUP_TRANSFER_SKILL_MAX_BYTES + 1 })).toThrow('SETUP_TRANSFER_INVALID');
    expect(() => parseSetupTransferSkillChunkPayload({ ...validPayload, chunkIndex: 2 })).toThrow('SETUP_TRANSFER_INVALID');
    expect(() => parseSetupTransferSkillChunkPayload({ ...validPayload, sha256: 'not-a-hash' })).toThrow('SETUP_TRANSFER_INVALID');
  });
});
