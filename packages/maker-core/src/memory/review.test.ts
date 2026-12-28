import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import DatabaseCtor from 'better-sqlite3';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BaseAgent } from '../agents/base-agent.js';
import type { Logger } from '../interfaces/logger.js';
import { MakerMemoryManager, type MakerMemoryManagerDeps } from './manager.js';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

const WORKDIR = '/repo/workdir';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'memory-review-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const sqliteFactory = (filePath: string): Database.Database => new DatabaseCtor(filePath);

function fakeAgent(text: string): BaseAgent {
  return { oneShot: vi.fn(async () => text) } as unknown as BaseAgent;
}

async function makeManager(
  agents: Partial<Record<string, BaseAgent>>,
  reviewOneShot?: MakerMemoryManagerDeps['reviewOneShot'],
): Promise<MakerMemoryManager> {
  const manager = new MakerMemoryManager({
    basePath: root,
    sqliteFactory,
    agents,
    logger: noopLogger,
    initialEnabled: true,
    ownerScopeKey: () => 'test:owner:1',
    reviewOneShot,
  });
  await manager.write(WORKDIR, {
    type: 'user', name: 'pref', title: 'Preference',
    description: 'Durable preference', body: 'Keep this preference.',
  });
  return manager;
}

async function reviewDump(...bodies: string[]) {
  const workdir = path.join(root, 'project');
  const memoryDir = path.join(workdir, '.cindy', 'memory');
  await mkdir(memoryDir, { recursive: true });
  const reviewOneShot = vi.fn(async (_prompt: string) => 'ok');
  const manager = new MakerMemoryManager({
    basePath: root, sqliteFactory, agents: {}, logger: noopLogger, initialEnabled: true,
    resolveStorageDir: scope => scope === workdir ? memoryDir : null,
    reviewOneShot,
  });
  try {
    const store = await manager.getStore(workdir);
    for (const [i, body] of bodies.entries()) {
      const updatedAt = new Date(Date.UTC(2026, 0, 31 - i)).toISOString();
      const metadata = ['---', 'type: project', 'title: Note', 'description: Test', `updatedAt: "${updatedAt}"`, '---'];
      await store.writeRaw(`project_${i}.md`, [...metadata, body].join('\n'));
    }
    await manager.runReview(workdir);
    const prompt = reviewOneShot.mock.calls[0]![0];
    const header = prompt.match(/Memory dump \(\d+\/\d+ entries\):\n\n/)![0];
    return { header, dump: prompt.slice(prompt.indexOf(header) + header.length) };
  } finally {
    manager.dispose();
  }
}

describe('MakerMemoryManager.runReview · record budget', () => {
  it('preserves the full dump when everything fits', async () => {
    const { header, dump } = await reviewDump('first', 'second');
    expect(header).toBe('Memory dump (2/2 entries):\n\n');
    expect(dump).toBe([
      '### project_0.md (scope: project)\n- title: Note\n- description: Test\n- updatedAt: 2026-01-31T00:00:00.000Z\n\nfirst',
      '### project_1.md (scope: project)\n- title: Note\n- description: Test\n- updatedAt: 2026-01-30T00:00:00.000Z\n\nsecond',
    ].join('\n\n---\n\n'));
  });

  it('keeps both records whole when their metadata and separator fit exactly', async () => {
    const { dump } = await reviewDump('x'.repeat(23_000), 'y'.repeat(24_779));
    expect(dump.length).toBe(48_000);
    expect(dump).not.toContain('truncated');
    expect(dump.endsWith('y'.repeat(24_779))).toBe(true);
  });

  it('shows the newest preview and complete short records even after a skipped record', async () => {
    const { header, dump } = await reviewDump('start' + 'x'.repeat(54_000), 'y'.repeat(50_000), 'longer note', 'end');
    expect(dump.length).toBeLessThanOrEqual(48_000);
    expect(header).toBe('Memory dump (3/4 entries):\n\n');
    expect(dump.match(/^### .+$/gm)).toEqual([
      '### project_0.md (scope: project)', '### project_2.md (scope: project)', '### project_3.md (scope: project)',
    ]);
    expect(dump).toContain('start' + 'x'.repeat(512));
    expect(dump).toContain('entry truncated due to review size budget');
    expect(dump).toContain('longer note\n\n---');
    expect(dump).toContain('end\n\n---');
    expect(dump).toContain('1 entry omitted due to review size budget');
  });

  it('continues past the first overflow after a short recent record', async () => {
    const { header, dump } = await reviewDump('new', 'x'.repeat(54_000), 'old');
    expect(header).toBe('Memory dump (3/3 entries):\n\n');
    expect(dump.length).toBeLessThanOrEqual(48_000);
    expect(dump).toContain('entry truncated due to review size budget');
    expect(dump.endsWith('old')).toBe(true);
  });

  it('does not split a surrogate pair when truncating a lone record', async () => {
    const { dump } = await reviewDump('x'.repeat(45_001) + '🐳'.repeat(2_500));
    expect(dump.length).toBeLessThanOrEqual(48_000);
    expect(dump).toContain('entry truncated due to review size budget');
    expect(Buffer.from(dump).toString().includes('\uFFFD')).toBe(false);
  });

  it('retains a complete recent note even if many older notes are slightly shorter', async () => {
    const { dump } = await reviewDump('newest' + 'a'.repeat(1_800), ...Array(27).fill('b'.repeat(1_750)));
    expect(dump.length).toBeLessThanOrEqual(48_000);
    expect(dump.startsWith('### project_0.md (scope: project)')).toBe(true);
    expect(dump.includes('newest' + 'a'.repeat(1_800))).toBe(true);
    expect(dump.includes('entry truncated')).toBe(false);
  });
});

describe('MakerMemoryManager.runReview · reviewOneShot 注入与回退', () => {
  it('uses the injected reviewOneShot and does not touch the default agent route', async () => {
    const agent = fakeAgent('default-route suggestion');
    const reviewOneShot = vi.fn(async () => 'utility-chain suggestion');
    const manager = await makeManager({ 'claude-code': agent }, reviewOneShot);
    try {
      const result = await manager.runReview(WORKDIR);
      expect(result.suggestions).toBe('utility-chain suggestion');
      expect(reviewOneShot).toHaveBeenCalledTimes(1);
      expect(agent.oneShot).not.toHaveBeenCalled();
    } finally {
      manager.dispose();
    }
  });

  it('forwards the review budget to the injected call', async () => {
    const reviewOneShot = vi.fn(async () => 'ok');
    const manager = await makeManager({}, reviewOneShot);
    try {
      await manager.runReview(WORKDIR);
      expect(reviewOneShot).toHaveBeenCalledWith(expect.any(String), { maxTokens: 800, timeoutMs: 60_000 });
    } finally {
      manager.dispose();
    }
  });

  it('fails closed with a readable reason when the chain yields null', async () => {
    const agent = fakeAgent('default-route suggestion');
    const manager = await makeManager({ 'claude-code': agent }, async () => null);
    try {
      await expect(manager.runReview(WORKDIR)).rejects.toThrow(/auxiliary model chain produced no text/);
      expect(agent.oneShot).not.toHaveBeenCalled();
    } finally {
      manager.dispose();
    }
  });

  it('fails closed when the chain yields only whitespace', async () => {
    const agent = fakeAgent('default-route suggestion');
    const manager = await makeManager({ 'claude-code': agent }, async () => '   \n  ');
    try {
      await expect(manager.runReview(WORKDIR)).rejects.toThrow(/auxiliary model chain produced no text/);
      expect(agent.oneShot).not.toHaveBeenCalled();
    } finally {
      manager.dispose();
    }
  });

  it('keeps the historical default route when no reviewOneShot is injected', async () => {
    const agent = fakeAgent('default-route suggestion');
    const manager = await makeManager({ 'claude-code': agent });
    try {
      const result = await manager.runReview(WORKDIR);
      expect(result.suggestions).toBe('default-route suggestion');
      expect(agent.oneShot).toHaveBeenCalledTimes(1);
    } finally {
      manager.dispose();
    }
  });

  it.each(['suggestion', ''])('meters the legacy route without changing its %j return semantics', async text => {
    const agent = fakeAgent('must be wrapped');
    const dispatch = vi.fn(async () => text);
    const manager = new MakerMemoryManager({ basePath: root, sqliteFactory,
      agents: { 'claude-code': agent }, logger: noopLogger, initialEnabled: true,
      reviewAgentOneShot: dispatch,
    });
    try {
      await manager.write(WORKDIR, { type: 'user', name: 'pref', title: 'Preference', description: 'Durable', body: 'Keep it.' });
      expect((await manager.runReview(WORKDIR)).suggestions).toBe(text);
      expect(dispatch).toHaveBeenCalledWith('claude-code', expect.any(String), { maxTokens: 800, timeoutMs: 60_000 });
      expect(agent.oneShot).not.toHaveBeenCalled();
    } finally { manager.dispose(); }
  });

  it('still short-circuits with no records to review', async () => {
    const manager = new MakerMemoryManager({
      basePath: root,
      sqliteFactory,
      agents: {},
      logger: noopLogger,
      initialEnabled: true,
      ownerScopeKey: () => 'test:owner:1',
      reviewOneShot: vi.fn(async () => 'should not run'),
    });
    try {
      const result = await manager.runReview('/repo/empty');
      expect(result.suggestions).toBe('No memories in this workdir yet.');
    } finally {
      manager.dispose();
    }
  });

  it('projectOnly omits account-level user memories from the review dump', async () => {
    const reviewOneShot = vi.fn(async (_prompt: string) => 'project-only suggestion');
    const manager = new MakerMemoryManager({
      basePath: root,
      sqliteFactory,
      agents: {},
      logger: noopLogger,
      initialEnabled: true,
      ownerScopeKey: () => 'test:owner:1',
      reviewOneShot,
    });
    try {
      await (await manager.getStore('user:account')).write({
        type: 'user', name: 'secret', title: 'Secret', description: 'Private', body: 'PRIVATE_USER_BODY',
      });
      await (await manager.getStore(WORKDIR)).write({
        type: 'project', name: 'rule', title: 'Rule', description: 'Project', body: 'PROJECT_RULE_BODY',
      });
      const result = await manager.runReview(WORKDIR, { projectOnly: true });
      expect(result.suggestions).toBe('project-only suggestion');
      const prompt = reviewOneShot.mock.calls[0]![0] as string;
      expect(prompt).toContain('PROJECT_RULE_BODY');
      expect(prompt).not.toContain('PRIVATE_USER_BODY');
    } finally {
      manager.dispose();
    }
  });

  it('fails closed when the account switches during the injected call (no cross-account send)', async () => {
    const agent = fakeAgent('default-route suggestion');
    let scope = 'test:owner:1';
    const manager = new MakerMemoryManager({
      basePath: root,
      sqliteFactory,
      agents: { 'claude-code': agent },
      logger: noopLogger,
      initialEnabled: true,
      ownerScopeKey: () => scope,
      reviewOneShot: async () => {
        scope = 'test:owner:2';
        return null;
      },
    });
    await manager.write(WORKDIR, {
      type: 'user', name: 'pref', title: 'Preference',
      description: 'Durable preference', body: 'Keep this preference.',
    });
    try {
      await expect(manager.runReview(WORKDIR)).rejects.toThrow(/owner scope/i);
      expect(agent.oneShot).not.toHaveBeenCalled();
    } finally {
      manager.dispose();
    }
  });
});
