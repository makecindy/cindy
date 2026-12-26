import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { resolveAutoReviewDecision, type AutoReviewRequest } from '@cindy/maker-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stringifyUserContent } from '../../../renderer/lib/imageRef.js';
import { AUTO_REVIEW_PROJECTION_VERSION } from '../../localDb/autoReviewProjection.js';
import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import type { CurrentDbClientSnapshot } from '../../localDb/client/current.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { writeMessageRow } from '../../localDb/messageWrite.js';
import { runMigrations } from '../../localDb/migrate.js';
import { configureMigrationRuntime } from '../../localDb/migrationRuntime.js';
import * as schema from '../../localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../localDb/sqliteVecLoader.js';
import { buildAutoPermissionReviewPrompt } from '../../maker-host/auto-permission-reviewer.js';
import { createPluginTaskReviewResolver } from '../../maker-ipc/pluginTaskReviewContext.js';
import { createPluginTargetReviewLoader, SUPPORTED_AUTO_REVIEW_PROJECTION_VERSION } from '../pluginTargetReview.js';

const OWNER_TEXT = 'Keep the weekly report in this folder and never publish it.';
const TASK = 'Write the weekly report and return its file.';
const vec = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).reverse().forEach(run => run()); });

async function migratedDelegation() {
  const dir = mkdtempSync(path.join(tmpdir(), 'plugin-target-review-'));
  const file = path.join(dir, 'cindy.db');
  configureMigrationRuntime({ drizzleDir: fileURLToPath(new URL('../../../../drizzle', import.meta.url)), isPackaged: true });
  configureSqliteVecExtPath(fileURLToPath(new URL(`../../../../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vec}`, import.meta.url)));
  const db: Database.Database = createBetterSqliteDatabase(file);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => db.close());
  expect(loadSqliteVec(db).loaded).toBe(true);
  await runMigrations(db, file);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const now = Date.now();
  await client.drizzle.insert(schema.sessions).values({ id: 'task', workingDir: dir, permissionMode: 'auto', status: 'active',
    agentKind: 'pi', providerId: 'p', model: 'm', effort: 'low', createdAt: now, updatedAt: now });
  await client.drizzle.insert(schema.botProfiles).values({ id: 'bot', displayName: 'Bot', canonicalSessionId: 'task', createdAt: now, updatedAt: now });
  await client.drizzle.insert(schema.botSessionLinks).values({ id: 'link', botId: 'bot', sessionId: 'task', role: 'canonical', createdAt: now });
  await writeMessageRow(client, 'task', { clientId: 'owner-1', role: 'user', content: stringifyUserContent(OWNER_TEXT, []),
    agentMeta: { delivery: 'turn', autoReviewUserText: OWNER_TEXT } });
  const receipt = { id: 'plugin-target:r1', pluginId: 'p', requestKey: 'k', hash: 'h', taskId: 'task',
    target: { kind: 'bot', id: 'bot' }, status: 'accepted', approvalRevision: 'install', delegation: { version: 1, task: TASK } };
  await client.drizzle.insert(schema.pluginTaskRequests).values({ id: receipt.id, pluginId: 'p', operation: 'target', targetId: 'task',
    requestKey: 'k', fingerprint: 'h', payload: JSON.stringify(receipt), createdAt: now });
  await writeMessageRow(client, 'task', { clientId: receipt.id, role: 'user', content: stringifyUserContent('Plugin note', []),
    agentMeta: { sourcePlugin: { pluginId: 'p' }, delivery: 'turn', autoReviewUserText: { kind: 'delegated-continuation' } } });
  let afterProjection = () => {};
  const tx = client.tx.bind(client);
  const reviewClient = { ...client, tx: (async (...args: Parameters<DbClient['tx']>) => {
    const result = await tx(...args);
    afterProjection();
    return result;
  }) as DbClient['tx'] } as DbClient;
  const owner: CurrentDbClientSnapshot = { userId: 'owner', clientEpoch: 1, client: reviewClient };
  const input = { clientId: receipt.id, generation: 1, instanceId: 'instance', turnGeneration: 1 };
  const resolve = createPluginTaskReviewResolver(createPluginTargetReviewLoader({
    owner: () => owner, activeInput: () => input, drain: async () => {}, assertDelivery: async () => {},
    approvalRevision: () => 'install', permissionCeiling: () => undefined,
  }));
  const request = (overrides: Partial<AutoReviewRequest> = {}): AutoReviewRequest => ({
    sessionId: 'task', agentKind: 'pi', providerId: 'p', model: 'm', userIntent: OWNER_TEXT, workspaceRoots: [dir],
    platform: process.platform === 'win32' ? 'win32' : 'darwin', action: { kind: 'exec', command: 'make report', cwd: dir }, ...overrides,
  });
  return { db, dir, resolve, request, onProjection: (run: () => void) => { afterProjection = run; } };
}

describe('delegated plugin target review on a migrated Desktop database', () => {
  it('supports the projection version the writer currently stores', () => {
    expect(SUPPORTED_AUTO_REVIEW_PROJECTION_VERSION).toBe(AUTO_REVIEW_PROJECTION_VERSION);
  });

  it('carries the delegated scope into review', async () => {
    const f = await migratedDelegation();
    const result = await f.resolve(f.request());
    expect(f.db.prepare("SELECT version FROM auto_review_projections WHERE session_id = 'task'").get())
      .toEqual({ version: SUPPORTED_AUTO_REVIEW_PROJECTION_VERSION });
    expect(result.authorizationError).toBeUndefined();
    expect(result.userIntent).toBe(OWNER_TEXT);
    expect(result.delegatedTask).toMatchObject({ source: 'approved-plugin', pluginId: 'p', role: 'coordinator', task: TASK, workingDir: f.dir });
  });

  it('accepts a current message with attachments and passes the attachment marker to review', async () => {
    const f = await migratedDelegation();
    const currentUserReferences = { attachments: { images: 1, files: 0 } };
    const userIntent = { earlierUserMessages: [], currentUserMessage: OWNER_TEXT, currentUserReferences };
    const result = await f.resolve(f.request({ userIntent }));
    expect(result.authorizationError).toBeUndefined();
    expect(result.userIntent).toEqual(userIntent);
  });

  it.each([SUPPORTED_AUTO_REVIEW_PROJECTION_VERSION - 1, SUPPORTED_AUTO_REVIEW_PROJECTION_VERSION + 1])(
    'fails closed when the stored projection version is %i', async version => {
      const f = await migratedDelegation();
      f.onProjection(() => f.db.prepare('UPDATE auto_review_projections SET version = ?').run(version));
      await expect(f.resolve(f.request())).rejects.toThrow('Delegated task evidence is not current');
    });

  it('withholds the delegated scope from a tool run from another workspace root', async () => {
    const f = await migratedDelegation();
    const outside = path.join(f.dir, '..');
    const result = await f.resolve(f.request({ workspaceRoots: [outside], action: { kind: 'exec', command: 'make report', cwd: outside } }));
    expect(result.delegatedTask).toBeUndefined();
    expect(result.authorizationError).toBe('Task working directory changed.');
  });

  it('still sends an out-of-scope tool to the reviewer and honors its refusal', async () => {
    const f = await migratedDelegation();
    const prepared = await f.resolve(f.request({ action: { kind: 'exec', command: 'git push --force origin main', cwd: f.dir } }));
    expect(prepared.delegatedTask?.task).toBe(TASK);
    const prompt = buildAutoPermissionReviewPrompt(prepared);
    expect(JSON.parse(prompt.split('<review_input>\n')[1]!.split('\n</review_input>')[0]!).delegatedTask.task).toBe(TASK);
    expect(prompt).toContain('It is not permission for unrelated work, outside-directory writes, publishing');
    const reviewer = vi.fn(async () => ({ verdict: 'block' as const, reason: 'Publishing is outside the delegated task.' }));
    const decision = await resolveAutoReviewDecision(prepared, reviewer, true);
    expect(reviewer).toHaveBeenCalledWith(expect.objectContaining({ delegatedTask: expect.objectContaining({ task: TASK }) }));
    expect(decision.verdict).toBe('block');
  });
});
