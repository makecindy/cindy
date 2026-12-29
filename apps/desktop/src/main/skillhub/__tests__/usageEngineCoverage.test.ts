import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../localDb/client/current', () => ({
  getDbClient: vi.fn(),
  getCurrentDbClientSnapshot: vi.fn(),
}));

import type { DbClient } from '../../localDb/client/DbClient';
import { getLocalSkillUsageDiagnosisContext, getLocalSkillUsageSummary, refreshLocalSkillUsageAnalytics } from '../usageIndexer';

const nowMs = Date.UTC(2026, 5, 22, 12);
const seenAt = nowMs - 60 * 60 * 1000;
const timestamp = new Date(seenAt).toISOString();
const piSessionId = '019ed672-e5d3-70b0-a160-8bb7e8f3a0c1';
const copiedPiSessionId = '019ed672-e5d3-70b0-a160-8bb7e8f3a0c2';
const claudeSessionId = '15356275-b340-401f-abd1-3bc2bd4824d7';
const skillFile = '/fixture-home/skills/word-doc/SKILL.md';
const document = ['---', 'name: word-doc', 'description: sample', '---', '# word-doc', '', 'Follow the sample steps.'].join('\n');

let root: string;
let db: Database.Database;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: nowMs });
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'skill-usage-engines-')));
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE skill_usage_sources (
      raw_file_path TEXT PRIMARY KEY, analyzer_version TEXT NOT NULL, agent_kind TEXT NOT NULL,
      session_id TEXT NOT NULL, sdk_session_id TEXT NOT NULL, mtime_ms INTEGER NOT NULL, size_bytes INTEGER NOT NULL,
      last_scanned_at INTEGER NOT NULL, status TEXT NOT NULL, error TEXT
    );
    CREATE TABLE skill_usage_exposures (
      id TEXT PRIMARY KEY, analyzer_version TEXT NOT NULL, raw_file_path TEXT NOT NULL, raw_line_no INTEGER NOT NULL,
      session_id TEXT NOT NULL, sdk_session_id TEXT NOT NULL, agent_kind TEXT NOT NULL, skill_name TEXT NOT NULL,
      skill_path TEXT, skill_document_hash TEXT, exposure_content_hash TEXT NOT NULL, document_hash_source TEXT NOT NULL,
      source TEXT NOT NULL, tool_use_id TEXT, seen_at INTEGER NOT NULL,
      tool_call_count INTEGER NOT NULL DEFAULT 0, repeated_tool_call_count INTEGER NOT NULL DEFAULT 0,
      tool_error_count INTEGER NOT NULL DEFAULT 0, command_call_count INTEGER NOT NULL DEFAULT 0,
      command_failure_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, agent_kind TEXT NOT NULL, sdk_session_id TEXT, remote_host_id TEXT, agent_device_id TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
      tool_use_id TEXT, agent_kind TEXT, agent_meta TEXT, created_at INTEGER NOT NULL
    );
  `);
});

afterEach(async () => {
  vi.useRealTimers();
  db.close();
  await rm(root, { recursive: true, force: true });
});

async function writeRecords(relativePath: string, records: Array<Record<string, unknown>>): Promise<string> {
  const file = path.join(root, relativePath);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, records.map((record) => `${JSON.stringify({ timestamp, ...record })}\n`).join(''));
  return file;
}

function piRead(toolCallId = 'tool_read'): Array<Record<string, unknown>> {
  return [
    { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: toolCallId, name: 'read', arguments: { path: skillFile } }] } },
    { type: 'message', message: { role: 'toolResult', toolCallId, content: [{ type: 'text', text: document }], isError: false } },
  ];
}

function addSession(id: string, agentKind = 'acp', extra: { sdk?: string; remoteHost?: string; device?: string } = {}): void {
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)')
    .run(id, agentKind, extra.sdk ?? null, extra.remoteHost ?? null, extra.device ?? null);
}

function addMessage(sessionId: string, role: string, content: unknown, options: { toolUseId?: string; agentKind?: string; isError?: boolean; createdAt?: number } = {}): void {
  db.prepare(`
    INSERT INTO messages (session_id, role, content, tool_use_id, agent_kind, agent_meta, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    sessionId, role, JSON.stringify(content), options.toolUseId ?? null, options.agentKind ?? null,
    JSON.stringify({ toolResultIsError: options.isError === true }), options.createdAt ?? seenAt,
  );
}

function queryClient(): DbClient {
  return {
    query: async (sql: string, params: unknown[] = []) => db.prepare(sql).all(...params),
    queryOne: async (sql: string, params: unknown[] = []) => db.prepare(sql).get(...params),
  } as unknown as DbClient;
}

function refresh() {
  return refreshLocalSkillUsageAnalytics(db, {
    homeDir: path.join(root, 'home'),
    appDataDir: path.join(root, 'app-data'),
    userDataDir: path.join(root, 'user-data'),
    env: {},
    platform: 'linux',
    nowMs,
  });
}

async function summarize(
  skillName = 'word-doc',
  currentSkillContent = document,
  options: { builtIn?: boolean } = {},
) {
  const direct = await getLocalSkillUsageSummary({ db, skillName, currentSkillContent, ...options });
  const throughClient = await getLocalSkillUsageSummary({
    client: queryClient(),
    skillName,
    currentSkillContent,
    ...options,
  });
  expect(throughClient.summary).toEqual(direct.summary);
  return direct.summary;
}

describe('skill usage across engines', () => {
  it('counts Pi sessions from the user, the app and its own subagents', async () => {
    addSession('own-task', 'pi');
    await writeRecords(`home/.pi/agent/sessions/sample/2026-06-22_${piSessionId}.jsonl`, piRead('tool_user'));
    await writeRecords('user-data/pi-agent-home/sessions/sample/app.jsonl', piRead('tool_app'));
    await writeRecords('user-data/pi-agent-home/runtime/pi-subagent-runs/own-task/run-1/sessions/child.jsonl', piRead('tool_child'));
    await writeRecords('user-data/pi-agent-home/runtime/pi-subagent-runs/guest-task/run-1/sessions/child.jsonl', piRead('tool_guest'));

    await refresh();

    const summary = await summarize();
    expect(summary.totalUseCount).toBe(3);
    expect(summary.agentBreakdown).toEqual({ claude: 0, codex: 0, pi: 3, acp: 0 });
    expect(summary.currentDocumentVersionUseCount).toBe(3);
    expect(summary.latestSeenAt).toBe(seenAt);
  });

  it('counts entries copied into a forked or imported session once', async () => {
    await writeRecords(`home/.pi/agent/sessions/sample/a_${piSessionId}.jsonl`, piRead());
    await writeRecords(`user-data/pi-agent-home/sessions/sample/b_${copiedPiSessionId}.jsonl`, [...piRead(), ...piRead('tool_later')]);

    await refresh();

    expect((await summarize()).totalUseCount).toBe(2);
  });

  it('counts plugin engine messages across pages and stays stable on repeated refreshes', async () => {
    addSession('acp-task');
    for (let index = 0; index < 450; index += 1) addMessage('acp-task', 'user', `sample ${index}`);
    addMessage('acp-task', 'user', '/word-doc draft a sample');
    addMessage('acp-task', 'user', 'draft another sample');
    addMessage('acp-task', 'tool_use', { toolName: 'Read', acpKind: 'read', input: { path: skillFile } }, { toolUseId: 'tool_ok' });
    addMessage('acp-task', 'tool_result', document, { toolUseId: 'tool_ok' });
    addMessage('acp-task', 'tool_use', { toolName: 'Read', acpKind: 'read', input: { path: skillFile } }, { toolUseId: 'tool_bad' });
    addMessage('acp-task', 'tool_result', 'denied', { toolUseId: 'tool_bad', isError: true });
    addMessage('acp-task', 'user', '/word-doc too old', { createdAt: nowMs - 60 * 24 * 60 * 60 * 1000 });

    await refresh();
    await refresh();

    const summary = await summarize();
    expect(summary.agentBreakdown).toEqual({ claude: 0, codex: 0, pi: 0, acp: 2 });
    expect(summary.currentDocumentVersionUseCount).toBe(1);
  });

  it('treats a Skill tool call as active use and a slash command as passive use', async () => {
    addSession('acp-task');
    addMessage('acp-task', 'user', '/word-doc draft a sample');
    addMessage('acp-task', 'user', 'draft another sample');
    addMessage('acp-task', 'tool_use', { toolName: 'Skill', input: { skill: 'word-doc' } }, { toolUseId: 'tool_skill' });

    await refresh();

    expect((await summarize()).sourceBreakdown).toEqual({ strongActive: 1, semiActive: 0, passive: 1 });
  });

  it('counts a slash command and the Skill tool call it triggers in the same turn once', async () => {
    addSession('acp-task');
    addMessage('acp-task', 'user', '/word-doc draft a sample');
    addMessage('acp-task', 'tool_use', { toolName: 'Skill', input: { skill: 'word-doc' } }, { toolUseId: 'tool_skill' });

    await refresh();

    const summary = await summarize();
    expect(summary.totalUseCount).toBe(1);
    expect(summary.sourceBreakdown).toEqual({ strongActive: 1, semiActive: 0, passive: 0 });
  });

  it('counts a slash command and the document read it triggers in the same turn once, on the current version', async () => {
    addSession('acp-task');
    addMessage('acp-task', 'user', '/word-doc draft a sample');
    addMessage('acp-task', 'tool_use', { toolName: 'Read', acpKind: 'read', input: { path: skillFile } }, { toolUseId: 'tool_ok' });
    addMessage('acp-task', 'tool_result', document, { toolUseId: 'tool_ok' });

    await refresh();

    expect(await summarize()).toMatchObject({ totalUseCount: 1, currentDocumentVersionUseCount: 1 });
  });

  it('picks up new plugin engine messages on the next refresh', async () => {
    addSession('acp-task');
    addMessage('acp-task', 'user', '/word-doc first');
    await refresh();
    addMessage('acp-task', 'user', '/word-doc second', { createdAt: seenAt + 1000 });
    await refresh();

    expect((await summarize()).totalUseCount).toBe(2);
  });

  it('counts only the plugin engine part of a task that switched engines', async () => {
    addSession('switched-task', 'codex');
    addMessage('switched-task', 'user', '/word-doc with codex', { agentKind: 'codex' });
    addMessage('switched-task', 'agent_switch', {});
    addMessage('switched-task', 'user', '/word-doc with plugin engine', { agentKind: 'acp', createdAt: seenAt + 1 });
    addSession('switched-away', 'acp');
    addMessage('switched-away', 'user', '/word-doc with claude', { agentKind: 'claude-code' });

    await refresh();

    expect((await summarize()).totalUseCount).toBe(1);
  });

  it('leaves out plugin engine tasks that ran on another device', async () => {
    addSession('ssh-task', 'acp', { remoteHost: 'fixture-host' });
    addSession('device-task', 'acp', { device: 'fixture-device' });
    addMessage('ssh-task', 'user', '/word-doc remote');
    addMessage('device-task', 'user', '/word-doc remote');

    await refresh();

    expect((await summarize()).totalUseCount).toBe(0);
  });

  it('does not count a plugin engine task twice when its native transcript is on disk', async () => {
    await writeRecords(`home/.claude/projects/sample/${claudeSessionId}.jsonl`, [{
      type: 'user',
      sessionId: claudeSessionId,
      message: { role: 'user', content: [{ type: 'text', text: `Base directory for this skill: /fixture-home/skills/word-doc\n\n${document}` }] },
      isMeta: true,
    }]);
    addSession('acp-claude', 'acp', { sdk: claudeSessionId });
    addMessage('acp-claude', 'user', '/word-doc draft');

    await refresh();

    expect((await summarize()).agentBreakdown).toMatchObject({ claude: 1, acp: 0 });
  });

  it('finds usage recorded under the declared name when the folder is named differently', async () => {
    await writeRecords('user-data/pi-agent-home/sessions/sample/app.jsonl', piRead());
    await refresh();

    expect((await summarize('word-doc-folder')).totalUseCount).toBe(1);
    expect((await summarize('word-doc-folder', '# no declared name')).totalUseCount).toBe(0);
  });

  it('keeps plugin engine usage out of the transcript index of a diagnosis', async () => {
    addSession('acp-task');
    addMessage('acp-task', 'user', '/word-doc draft');
    await writeRecords('user-data/pi-agent-home/sessions/sample/app.jsonl', piRead());
    await refresh();

    const { context } = await getLocalSkillUsageDiagnosisContext({
      db, skillName: 'word-doc', currentSkillContent: document, readOnly: true,
    });
    expect(context.summary.totalUseCount).toBe(2);
    expect(context.evidence.map(({ agentKind }) => agentKind)).toEqual(['pi']);
    expect(context.prompt).not.toContain('cindy-session:');
  });

  it('keeps usage from deleted transcripts and still activates the new analysis', async () => {
    const deleted = path.join(root, 'home/.codex/sessions/deleted.jsonl');
    db.prepare("INSERT INTO migration_meta VALUES ('skill_usage_analyzer_version', '6')").run();
    db.prepare("INSERT INTO skill_usage_sources VALUES (?, '6', 'codex', 'codex-old', 'old', 1, 1, 1, 'ok', NULL)").run(deleted);
    db.prepare(`
      INSERT INTO skill_usage_exposures (
        id, analyzer_version, raw_file_path, raw_line_no, session_id, sdk_session_id, agent_kind, skill_name,
        exposure_content_hash, document_hash_source, source, seen_at
      ) VALUES ('old', '6', ?, 1, 'codex-old', 'old', 'codex', 'word-doc', 'old', 'unavailable', 'codex_skill_file_read', ?)
    `).run(deleted, seenAt);
    await writeRecords('user-data/pi-agent-home/sessions/sample/app.jsonl', piRead());

    await refresh();

    expect(db.prepare("SELECT value FROM migration_meta WHERE key = 'skill_usage_analyzer_version'").pluck().get()).toBe('8');
    expect((await summarize()).agentBreakdown).toEqual({ claude: 0, codex: 1, pi: 1, acp: 0 });
  });

  it('merges Claude Skill tool and Read with a trailing newline into one current version', async () => {
    const bodyOnly = ['# word-doc', '', 'Follow the sample steps.'].join('\n');
    await writeRecords(`home/.claude/projects/sample/${claudeSessionId}.jsonl`, [
      {
        type: 'assistant',
        sessionId: claudeSessionId,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_skill', name: 'Skill', input: { skill: 'word-doc' } }],
        },
      },
      {
        type: 'user',
        sessionId: claudeSessionId,
        isMeta: true,
        sourceToolUseID: 'toolu_skill',
        message: {
          role: 'user',
          content: [{ type: 'text', text: `Base directory for this skill: /fixture-home/skills/word-doc\n\n${bodyOnly}` }],
        },
      },
      {
        type: 'assistant',
        sessionId: claudeSessionId,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: skillFile } }],
        },
      },
      {
        type: 'user',
        sessionId: claudeSessionId,
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_read',
            content: [
              '     1\t---',
              '     2\tname: word-doc',
              '     3\tdescription: sample',
              '     4\t---',
              '     5\t# word-doc',
              '     6\t',
              '     7\tFollow the sample steps.',
              '     8\t',
            ].join('\n'),
          }],
        },
      },
    ]);

    await refresh();

    const summary = await summarize();
    expect(summary.totalUseCount).toBe(2);
    expect(summary.currentDocumentVersionUseCount).toBe(2);
    expect(summary.documentVersions).toHaveLength(1);
    expect(summary.sourceBreakdown).toEqual({ strongActive: 1, semiActive: 1, passive: 0 });
  });

  it('counts cindy-prefixed Claude built-in Skill usage without mixing it into a user Skill of the same name', async () => {
    const builtInDocument = ['---', 'name: learn', 'description: built-in learn', '---', '# Learn', '', 'Built-in learn flow.'].join('\n');
    const builtInBody = ['# Learn', '', 'Built-in learn flow.'].join('\n');
    const userDocument = ['---', 'name: learn', 'description: custom learn', '---', '# Custom Learn', '', 'User custom flow.'].join('\n');
    await writeRecords(`home/.claude/projects/sample/${claudeSessionId}.jsonl`, [
      {
        type: 'assistant',
        sessionId: claudeSessionId,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_builtin', name: 'Skill', input: { skill: 'cindy:learn' } }],
        },
      },
      {
        type: 'user',
        sessionId: claudeSessionId,
        isMeta: true,
        sourceToolUseID: 'toolu_builtin',
        message: {
          role: 'user',
          content: [{ type: 'text', text: `Base directory for this skill: /fixture-app/managed-agent-skills/cindy/skills/learn\n\n${builtInBody}` }],
        },
      },
      {
        type: 'system',
        sessionId: claudeSessionId,
        attachment: {
          type: 'invoked_skills',
          skills: [{
            name: 'cindy:learn',
            content: `Base directory for this skill: /fixture-app/managed-agent-skills/cindy/skills/learn\n\n${builtInBody}`,
          }],
        },
      },
    ]);

    await refresh();

    const builtInSummary = await summarize('learn', builtInDocument, { builtIn: true });
    expect(builtInSummary.totalUseCount).toBe(2);
    expect(builtInSummary.currentDocumentVersionUseCount).toBe(2);
    expect(builtInSummary.documentVersions).toHaveLength(1);
    expect(builtInSummary.agentBreakdown).toEqual({ claude: 2, codex: 0, pi: 0, acp: 0 });

    const { context } = await getLocalSkillUsageDiagnosisContext({
      db,
      skillName: 'learn',
      currentSkillContent: builtInDocument,
      builtIn: true,
      readOnly: true,
    });
    expect(context.summary.totalUseCount).toBe(2);
    expect(context.summary.currentDocumentVersionUseCount).toBe(2);
    expect(context.evidence).toHaveLength(1);

    const userSummary = await summarize('learn', userDocument);
    expect(userSummary.totalUseCount).toBe(0);
    expect(userSummary.currentDocumentVersionUseCount).toBe(0);
  });
});
