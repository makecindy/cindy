import { mkdtemp, mkdir, rm, writeFile, unlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultClaudeConfigDirCandidates,
  findClaudeSessionJsonl,
  loadClaudeTranscriptAnchorIndex,
  resolveClaudeForkAssistantAnchor,
  resolveClaudeRewindAssistantAnchor,
  __resetClaudeTranscriptPathCacheForTesting,
} from '../claudeTranscriptAnchors';

vi.mock('node:readline', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:readline')>();
  const createInterface = (options: Parameters<typeof actual.createInterface>[0]) => {
    const inner = actual.createInterface(options);
    return {
      close: () => inner.close(),
      async *[Symbol.asyncIterator]() {
        for await (const line of inner) {
          for (const part of String(line).split(/[\u2028\u2029]/)) yield part;
        }
      },
    };
  };
  return { ...actual, createInterface, default: { ...actual, createInterface } };
});

const roots: string[] = [];

afterEach(async () => {
  __resetClaudeTranscriptPathCacheForTesting();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-transcript-anchor-'));
  roots.push(root);
  return root;
}

async function writeTranscript(root: string, project: string, sessionId: string): Promise<string> {
  const dir = path.join(root, project);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  await writeFile(file, '{"uuid":"u1","type":"assistant"}\n');
  return file;
}

describe('Claude transcript path lookup cache', () => {
  it('uses a negative cache and retries after the miss TTL', async () => {
    const root = await createRoot();
    let now = 1_000;

    await expect(findClaudeSessionJsonl('s1', undefined, root, () => now)).resolves.toBeNull();
    const file = await writeTranscript(root, 'project-a', 's1');
    await expect(findClaudeSessionJsonl('s1', undefined, root, () => now)).resolves.toBeNull();

    now += 5_001;
    await expect(findClaudeSessionJsonl('s1', undefined, root, () => now)).resolves.toBe(file);
  });

  it('invalidates a cached hit when the file disappears', async () => {
    const root = await createRoot();
    const file = await writeTranscript(root, 'project-a', 's1');
    let now = 1_000;

    await expect(findClaudeSessionJsonl('s1', undefined, root, () => now)).resolves.toBe(file);
    await unlink(file);
    const replacement = await writeTranscript(root, 'nested/project-b', 's1');
    now += 1;

    await expect(findClaudeSessionJsonl('s1', undefined, root, () => now)).resolves.toBe(replacement);
  });

  it('keeps config roots isolated', async () => {
    const firstRoot = await createRoot();
    const secondRoot = await createRoot();
    const first = await writeTranscript(firstRoot, 'project-a', 's1');
    const second = await writeTranscript(secondRoot, 'project-b', 's1');

    await expect(findClaudeSessionJsonl('s1', undefined, firstRoot)).resolves.toBe(first);
    await expect(findClaudeSessionJsonl('s1', undefined, secondRoot)).resolves.toBe(second);
  });

  it('rechecks the direct path after a cached fallback is discovered', async () => {
    const root = await createRoot();
    const workingDir = path.join(root, 'workspace');
    await mkdir(workingDir, { recursive: true });
    const fallback = await writeTranscript(root, 'fallback', 's1');
    let now = 1_000;

    await expect(findClaudeSessionJsonl('s1', workingDir, root, () => now)).resolves.toBe(fallback);
    const normalizedWorkingDir = (await realpath(workingDir)).normalize('NFC');
    const directProject = normalizedWorkingDir.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200);
    const direct = await writeTranscript(root, directProject, 's1');
    now += 1;

    await expect(findClaudeSessionJsonl('s1', workingDir, root, () => now)).resolves.toBe(direct);
  });

  it('evicts the oldest cache entries at the capacity limit', async () => {
    const root = await createRoot();
    let now = 1_000;

    for (let index = 0; index <= 500; index += 1) {
      await expect(findClaudeSessionJsonl(`s${index}`, undefined, root, () => now)).resolves.toBeNull();
    }

    const first = await writeTranscript(root, 'first-project', 's0');
    await expect(findClaudeSessionJsonl('s0', undefined, root, () => now)).resolves.toBe(first);
  });
});

describe('defaultClaudeConfigDirCandidates', () => {
  const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const originalUserDataDir = process.env.XDT_USER_DATA_DIR;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    if (originalUserDataDir === undefined) delete process.env.XDT_USER_DATA_DIR;
    else process.env.XDT_USER_DATA_DIR = originalUserDataDir;
  });

  it('puts the CLI default dir first and keeps the legacy dev dir only as a read fallback', () => {
    vi.spyOn(os, 'homedir').mockReturnValue('/home/tester');
    delete process.env.CLAUDE_CONFIG_DIR;
    process.env.XDT_USER_DATA_DIR = '/data/dev-instance';

    expect(defaultClaudeConfigDirCandidates()).toEqual([
      path.join('/home/tester', '.claude'),
      path.join('/data/dev-instance', 'claude-home'),
    ]);
  });

  it('honors an explicit CLAUDE_CONFIG_DIR ahead of the default dir', () => {
    vi.spyOn(os, 'homedir').mockReturnValue('/home/tester');
    process.env.CLAUDE_CONFIG_DIR = '/custom/claude';
    delete process.env.XDT_USER_DATA_DIR;

    expect(defaultClaudeConfigDirCandidates()).toEqual([
      '/custom/claude',
      path.join('/home/tester', '.claude'),
    ]);
  });
});

describe('loadClaudeTranscriptAnchorIndex', () => {
  it('streams multi-chunk lines with CRLF and malformed entries into anchor maps', async () => {
    const configDir = await createRoot();
    const projectDir = path.join(configDir, 'projects', 'proj-a');
    await mkdir(projectDir, { recursive: true });
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const transcript = path.join(projectDir, `${sessionId}.jsonl`);
    await writeFile(
      transcript,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u-1',
          message: { role: 'user', content: [{ type: 'text', text: 'A'.repeat(140_000) }] },
        }),
        '{malformed json',
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-1',
          parentUuid: 'u-1',
          message: { id: 'req-1', role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'side-1',
          isSidechain: true,
          message: { id: 'req-side', role: 'assistant' },
        }),
      ].join('\r\n') + '\r\n',
      'utf8',
    );

    const index = await loadClaudeTranscriptAnchorIndex({
      sdkSessionId: sessionId,
      claudeConfigDir: configDir,
    });

    expect(index?.filePath).toBe(transcript);
    expect(index?.byUuid.size).toBe(2);
    expect(index?.assistantByUuid.get('a-1')?.parentUuid).toBe('u-1');
    expect(index?.assistantByRequestId.get('req-1')?.uuid).toBe('a-1');
    expect(index?.byUuid.has('side-1')).toBe(false);
  });

  it('keeps anchors for replies containing Unicode line separators', async () => {
    const configDir = await createRoot();
    const projectDir = path.join(configDir, 'projects', 'proj-a');
    await mkdir(projectDir, { recursive: true });
    const sessionId = '22222222-2222-4222-8222-222222222222';
    await writeFile(
      path.join(projectDir, `${sessionId}.jsonl`),
      [
        JSON.stringify({ type: 'user', uuid: 'u-1', message: { role: 'user', content: 'question' } }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-1',
          parentUuid: 'u-1',
          message: { id: 'req-1', role: 'assistant', content: [{ type: 'text', text: 'one\u2028two\u2029three' }] },
        }),
        JSON.stringify({ type: 'user', uuid: 'u-2', parentUuid: 'a-1', message: { role: 'user', content: 'next' } }),
      ].join('\n'),
      'utf8',
    );

    const index = await loadClaudeTranscriptAnchorIndex({
      sdkSessionId: sessionId,
      claudeConfigDir: configDir,
    });

    expect(resolveClaudeRewindAssistantAnchor('u-2', index)).toBe('a-1');
    expect(resolveClaudeForkAssistantAnchor({ requestId: 'req-1' }, index)).toBe('a-1');
  });
});
