import { describe, expect, it } from 'vitest';

import { classifyPiToolForAutoReview, normalizePiToolForAutoReview } from '../auto-review-policy.js';

const WS = '/Users/t/ws';
const roots = [WS];

function verdict(
  toolName: string,
  input: Record<string, unknown>,
  resolvedCredentialPaths?: readonly string[] | null,
) {
  return classifyPiToolForAutoReview({
    toolName,
    input,
    resolvedCredentialPaths,
    workspaceRoots: roots,
  });
}

describe('classifyPiToolForAutoReview', () => {
  it.each(['read', 'grep', 'find', 'ls', 'bash', 'powershell'])(
    'preserves the complete %s operation and all canonical credential evidence', (toolName) => {
      const input = toolName === 'bash' || toolName === 'powershell'
        ? { command: 'cat innocent.txt; rm -rf /outside/report', timeout: 30 }
        : { path: `${WS}/innocent.txt`, pattern: 'token', nested: { paths: ['second.txt'] } };
      for (const [resolvedCredentialPaths, credentialEvidenceStatus] of [
        [null, 'unverifiable'],
        [['/etc/hosts'], 'host-policy-mismatch'],
        [['/Users/t/.ssh/id_rsa', '/Users/t/.aws/credentials'], 'credential-paths'],
      ] as const) {
        const action = normalizePiToolForAutoReview({ toolName, input, workspaceRoots: roots, resolvedCredentialPaths });
        expect(action).toMatchObject({ kind: 'other', requireConsent: true });
        expect(JSON.parse((action as { description: string }).description)).toEqual({
          toolName, input, resolvedCredentialPaths, credentialEvidenceStatus,
        });
      }
    },
  );

  it('approves file writes inside the workspace, escalates outside or pathless', () => {
    expect(verdict('edit', { path: `${WS}/src/a.ts` })).toBe('auto-approve');
    expect(verdict('write', { path: `${WS}/README.md` })).toBe('auto-approve');
    expect(verdict('write', { path: '/tmp/outside.txt' })).toBe('prompt');
    expect(verdict('write', { path: '/etc/hosts' })).toBe('prompt-each-time');
    expect(verdict('edit', {})).toBe('prompt');
  });

  it('allows reads but not writes in extra read-only roots', () => {
    const readRoots = [WS, '/Users/t/reference'];
    expect(classifyPiToolForAutoReview({
      toolName: 'read', input: { path: '/Users/t/reference/spec.md' }, workspaceRoots: roots, readRoots,
    })).toBe('auto-approve');
    expect(classifyPiToolForAutoReview({
      toolName: 'write', input: { path: '/Users/t/reference/spec.md' }, workspaceRoots: roots, readRoots,
    })).toBe('prompt');
  });
  it('allows structured writes only in explicitly writable extra roots', () => {
    const readRoots = [WS, '/Users/t/reference', '/Users/t/output'];
    const writableRoots = [WS, '/Users/t/output'];
    expect(classifyPiToolForAutoReview({
      toolName: 'write', input: { path: '/Users/t/output/result.md' },
      workspaceRoots: roots, readRoots, writableRoots,
    })).toBe('auto-approve');
    expect(classifyPiToolForAutoReview({
      toolName: 'write', input: { path: '/Users/t/reference/spec.md' },
      workspaceRoots: roots, readRoots, writableRoots,
    })).toBe('prompt');
  });

  it('routes bash through the shell classifier', () => {
    expect(verdict('bash', { command: 'ls -la' })).toBe('auto-approve');
    expect(verdict('bash', { command: 'git status' })).toBe('auto-approve');
    expect(verdict('bash', { command: 'git status --verb' })).toBe('prompt-each-time');
    expect(verdict('bash', { command: 'git status --no-v' })).toBe('auto-approve');
    expect(verdict('bash', { command: 'git log -L1,1:.env' })).toBe('prompt-each-time');
    expect(verdict('bash', { command: 'git log -L 1,1:.env.local' })).toBe('prompt-each-time');
    expect(verdict('bash', { command: 'git log -L1,1:README.md' })).toBe('auto-approve');
    expect(verdict('bash', { command: 'ag -u API_KEY .' })).toBe('prompt-each-time');
    expect(verdict('bash', { command: 'ag --hidden API_KEY .' })).toBe('prompt-each-time');
    expect(verdict('bash', { command: 'ag API_KEY ordinary.txt' })).toBe('auto-approve');
    expect(verdict('bash', { command: 'sudo whoami' })).toBe('prompt-each-time');
    expect(verdict('bash', { command: 'rm -rf build' })).toBe('prompt');
    expect(verdict('bash', { command: 'rm -rf /' })).toBe('prompt-each-time');
    expect(verdict('bash', {})).not.toBe('auto-approve');
  });

  it('routes Pi 0.84.3 powershell through the same shell classifier, not unknown-tool gray', () => {
    expect(verdict('powershell', { command: 'git status' })).toBe('auto-approve');
    expect(verdict('powershell', { command: 'sudo whoami' })).toBe('prompt-each-time');
    expect(verdict('powershell', { command: 'rm -rf /' })).toBe('prompt-each-time');
    expect(verdict('powershell', {})).not.toBe('auto-approve');
    expect(verdict(
      'powershell',
      { command: 'Get-Content innocent.txt' },
      ['/Users/t/.ssh/id_rsa'],
    )).toBe('prompt-each-time');
  });

  it('approves plain reads but always prompts for credential paths (bridge-drift defense)', () => {
    expect(verdict('read', { path: `${WS}/src/a.ts` })).toBe('auto-approve');
    expect(verdict('read', { path: '/Users/t/.ssh/id_rsa' })).toBe('prompt-each-time');
    expect(verdict('read', { path: `${WS}/.env.local` })).toBe('prompt-each-time');
    expect(verdict('read', { path: `${WS}/.environment` })).toBe('auto-approve');
    expect(verdict('grep', { path: '/Users/t/.aws' })).toBe('prompt-each-time');
    expect(verdict('grep', { pattern: 'token', path: '/Users/t/.gnupg' })).toBe('prompt-each-time');
    expect(verdict('find', { expression: '~/.ssh/id_ed25519' })).toBe('prompt-each-time');
  });

  it('uses bridge-resolved credential paths and fails closed on invalid evidence', () => {
    const innocentLink = `${WS}/innocent.txt`;
    expect(verdict(
      'read',
      { path: innocentLink },
      ['/Users/t/.ssh/id_rsa'],
    )).toBe('prompt-each-time');
    expect(verdict(
      'bash',
      { command: `cat<${innocentLink}` },
      [`${WS}/secrets/.env`],
    )).toBe('prompt-each-time');

    expect(verdict('read', { path: innocentLink }, [])).toBe('auto-approve');
    expect(verdict('bash', { command: `cat<${innocentLink}` }, [])).toBe('auto-approve');
    expect(verdict('read', { path: innocentLink }, [`${WS}/ordinary.txt`])).toBe(
      'prompt-each-time',
    );
    expect(verdict('read', { path: innocentLink }, null)).toBe('prompt-each-time');
    expect(verdict('bash', { command: `cat<${innocentLink}` }, null)).toBe('prompt-each-time');
  });

  it('catches /proc environ variants including task/<tid> (env dump = credentials)', () => {
    expect(verdict('read', { path: '/proc/self/environ' })).toBe('prompt-each-time');
    expect(verdict('read', { path: '/proc/1234/environ' })).toBe('prompt-each-time');
    expect(verdict('read', { path: '/proc/self/task/1/environ' })).toBe('prompt-each-time');
    expect(verdict('grep', { path: '/proc/999/task/1000/environ' })).toBe('prompt-each-time');
  });

  it.each([
    '/Users/t/.azure/accessTokens.json',
    '/Users/t/.git-credentials',
    '/Users/t/.cargo/credentials.toml',
    '/Users/t/.m2/settings.xml',
    '/Users/t/.config/gh/hosts.yml',
    '/Users/t/.config/containers/auth.json',
  ])('keeps Pi readonly access behind approval for canonical credential path %s', (credentialPath) => {
    expect(verdict('read', { path: credentialPath })).toBe('prompt-each-time');
  });

  it('recurses into array / nested-object inputs for credential paths', () => {
    expect(verdict('read', { paths: ['/tmp/ok.txt', '/Users/t/.ssh/id_rsa'] })).toBe('prompt-each-time');
    expect(verdict('grep', { opts: { path: '/Users/t/.aws/credentials' } })).toBe('prompt-each-time');
    expect(verdict('read', { paths: [`${WS}/a.ts`, `${WS}/b.ts`] })).toBe('auto-approve');
  });

  it('keeps plain reads auto-approved regardless of root (bridge never bubbles them)', () => {
    for (const tool of ['read', 'grep', 'find', 'ls']) {
      expect(verdict(tool, { path: '/Users/t' })).toBe('auto-approve');
      expect(verdict(tool, { path: `${WS}/src` })).toBe('auto-approve');
    }
    expect(verdict('grep', { path: '/Users/t/.aws/credentials' })).toBe('prompt-each-time');
  });

  it('fails closed for MCP and unknown tools', () => {
    expect(verdict('mcp__cindy_orca__start_team', { anything: 1 })).toBe('prompt');
    expect(verdict('some_future_tool', {})).toBe('prompt');
    expect(verdict('subagent', { agent: 'worker', task: 'user extension' })).toBe('prompt');
  });

  it('auto-approves first-party durable Subagent spawn without opening unknown tools', () => {
    expect(verdict('cindy_subagent', {
      agent: 'worker',
      task: 'implement the fix',
    })).toBe('auto-approve');
    expect(verdict('some_future_tool', {})).toBe('prompt');
  });
});
