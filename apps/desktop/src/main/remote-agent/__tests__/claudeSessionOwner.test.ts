import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_OWNER_UNKNOWN,
  claudeAccountConfigFile,
  claudeOwnerFromManifestValue,
  claudeOwnerToManifestValue,
  claudeSessionOwnerDigest,
  isClaudeOwnerManifestValue,
  readClaudeConfigDirOwnerDigest,
  readClaudeTranscriptOwner,
} from '../claudeSessionOwner';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-claude-owner-test-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe('claudeSessionOwner', () => {
  it('computes an opaque digest that hides raw account and organization ids', () => {
    const digest = claudeSessionOwnerDigest('acct-alpha', 'org-alpha');
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toContain('acct-alpha');
    expect(digest).not.toContain('org-alpha');
    expect(digest).toBe(claudeSessionOwnerDigest('acct-alpha', 'org-alpha'));
    expect(digest).not.toBe(claudeSessionOwnerDigest('acct-beta', 'org-alpha'));
    expect(digest).not.toBe(claudeSessionOwnerDigest('acct-alpha', 'org-beta'));
    expect(isClaudeOwnerManifestValue(digest)).toBe(true);
    expect(isClaudeOwnerManifestValue(CLAUDE_OWNER_UNKNOWN)).toBe(true);
    expect(isClaudeOwnerManifestValue('not-a-digest')).toBe(false);
    expect(claudeOwnerToManifestValue({ kind: 'none' })).toBeUndefined();
    expect(claudeOwnerToManifestValue({ kind: 'unknown' })).toBe(CLAUDE_OWNER_UNKNOWN);
    expect(claudeOwnerToManifestValue({ kind: 'account', digest })).toBe(digest);
    expect(claudeOwnerFromManifestValue(undefined)).toEqual({ kind: 'none' });
    expect(claudeOwnerFromManifestValue(CLAUDE_OWNER_UNKNOWN)).toEqual({ kind: 'unknown' });
    expect(claudeOwnerFromManifestValue(digest)).toEqual({ kind: 'account', digest });
  });

  it('reads session-owner records with or without via=login and returns none when absent', async () => {
    const fileWithVia = path.join(root, 'with-via.jsonl');
    await fs.writeFile(fileWithVia, [
      JSON.stringify({ type: 'session-owner', accountUuid: 'acct-1', organizationUuid: 'org-1', via: 'login', sessionId: 's1' }),
      JSON.stringify({ type: 'user', message: { content: 'hi' } }),
      JSON.stringify({ type: 'session-owner', accountUuid: 'acct-1', organizationUuid: 'org-1', sessionId: 's1' }),
    ].join('\n') + '\n');
    expect(await readClaudeTranscriptOwner(fileWithVia)).toEqual({
      kind: 'account',
      digest: claudeSessionOwnerDigest('acct-1', 'org-1'),
    });

    const fileWithoutOwner = path.join(root, 'no-owner.jsonl');
    await fs.writeFile(fileWithoutOwner, [
      JSON.stringify({ type: 'api-request-route', provider: 'customEndpoint', credential: 'key' }),
      JSON.stringify({ type: 'user', message: { content: 'mention "session-owner" in text' } }),
    ].join('\n') + '\n');
    expect(await readClaudeTranscriptOwner(fileWithoutOwner)).toEqual({ kind: 'none' });
  });

  it('fails closed to unknown on conflicting, incomplete, or non-login session-owner records', async () => {
    const conflict = path.join(root, 'conflict.jsonl');
    await fs.writeFile(conflict, [
      JSON.stringify({ type: 'session-owner', accountUuid: 'acct-1', organizationUuid: 'org-1', via: 'login' }),
      JSON.stringify({ type: 'session-owner', accountUuid: 'acct-2', organizationUuid: 'org-2', via: 'login' }),
    ].join('\n') + '\n');
    expect(await readClaudeTranscriptOwner(conflict)).toEqual({ kind: 'unknown' });

    const missingOrg = path.join(root, 'missing-org.jsonl');
    await fs.writeFile(missingOrg, JSON.stringify({ type: 'session-owner', accountUuid: 'acct-1', via: 'login' }) + '\n');
    expect(await readClaudeTranscriptOwner(missingOrg)).toEqual({ kind: 'unknown' });

    const nonLoginVia = path.join(root, 'api-key-via.jsonl');
    await fs.writeFile(nonLoginVia, JSON.stringify({
      type: 'session-owner', accountUuid: 'acct-1', organizationUuid: 'org-1', via: 'api-key',
    }) + '\n');
    expect(await readClaudeTranscriptOwner(nonLoginVia)).toEqual({ kind: 'unknown' });
  });

  it('resolves .claude.json from home for the default config dir and inside isolated config dirs', async () => {
    const fakeHome = path.join(root, 'home');
    const defaultDir = path.join(fakeHome, '.claude');
    const isolatedDir = path.join(fakeHome, '.claude-cindy-owner-second');
    await fs.mkdir(defaultDir, { recursive: true });
    await fs.mkdir(isolatedDir, { recursive: true });
    await fs.writeFile(path.join(fakeHome, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'acct-default', organizationUuid: 'org-default', emailAddress: 'a@example.test' },
    }));
    await fs.writeFile(path.join(isolatedDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'acct-second', organizationUuid: 'org-second', emailAddress: 'b@example.test' },
    }));

    expect(claudeAccountConfigFile(defaultDir, { home: fakeHome, env: {} })).toBe(path.join(fakeHome, '.claude.json'));
    expect(claudeAccountConfigFile(isolatedDir, { home: fakeHome, env: {} })).toBe(path.join(isolatedDir, '.claude.json'));
    expect(claudeAccountConfigFile(defaultDir, { home: fakeHome, env: { CLAUDE_CONFIG_DIR: defaultDir } }))
      .toBe(path.join(defaultDir, '.claude.json'));

    expect(await readClaudeConfigDirOwnerDigest(defaultDir, { home: fakeHome, env: {} }))
      .toBe(claudeSessionOwnerDigest('acct-default', 'org-default'));
    expect(await readClaudeConfigDirOwnerDigest(isolatedDir, { home: fakeHome, env: {} }))
      .toBe(claudeSessionOwnerDigest('acct-second', 'org-second'));
    expect(await readClaudeConfigDirOwnerDigest(path.join(fakeHome, '.claude-missing'), { home: fakeHome, env: {} }))
      .toBeNull();
  });
});
