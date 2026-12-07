/** #16147: ordinary dialogue /learn through the persisted grant, Learn host, Maker and
 * Claude Code. Only the SDK transport generates the reply; no account or network is used. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, it, vi } from 'vitest';
import { Maker, ClaudeCodeAgent, type Logger } from '@cindy/maker-core';
import { stringifyUserContent } from '../../../renderer/lib/imageRef';
import { writeMessageRow } from '../../localDb/messageWrite';
import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import { configureMigrationRuntime } from '../../localDb/migrationRuntime';
import { runMigrations } from '../../localDb/migrate';
import * as schema from '../../localDb/schema';
import { OwnerSessionStorage } from '../../localDb/sessionStorageAdapter';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../localDb/sqliteVecLoader';
import { createCindyLearnInvocationCapture } from '../captureInvocation';
import { canGrantUnqualifiedClaudeLearnInvocation, consumeLearnInvocationGrant, parseDirectLearnInvocation } from '../invocationGrant';
import { startLearnHost, resetLearnController } from '../index';
import { resolveLenientRoute } from '../../maker-host/model-route-guard';
import { buildRegistry, type Catalog } from '@cindy/model-providers';

const h = vi.hoisted(() => ({ root: '', query: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: h.query, forkSession: vi.fn() }));
vi.mock('../../maker-ipc/register', () => ({ wireSessionToIpc: vi.fn() }));
vi.mock('../../authManager', () => ({ getCurrentDataOwnerId: () => 'fixture' }));
vi.mock('../../appSessionState', () => ({ ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, ...parts) }));
vi.mock('../../maker-host/memory-settings-store', () => ({ readMemorySettings: () => ({ maker: false }) }));
vi.mock('../../localDb/chatHistorySearch', () => ({ searchChatHistoryHybrid: async () => ({ hits: [] }) }));
vi.mock('../apply', () => ({ applyProposal: vi.fn(), resolveInstalledSkillDir: (name: string) => path.join(h.root, 'installed', name) }));
vi.mock('../skillsIndex', () => ({ listInstalledSkills: async () => ({ entries: [] }), formatSkillsIndexBlock: () => '' }));
vi.mock('../../maker-host/model-route-guard-live', () => ({
  resolveNewTaskDefaultModelRoute: async () => null,
  resolveLenientSessionRoute: (agent: 'claude-code', model: string, provider: string | null) =>
    resolveLenientRoute(buildRegistry(catalog, { anthropic: true, xd: true }, {}, { disabledProviders: { xd: true } }), agent, model, provider),
}));

const model = 'claude-opus-5-5';
const catalog: Catalog = {
  version: 'fixture',
  providers: ['anthropic', 'xd'].map<Catalog['providers'][number]>(id => ({
    id, name: id, source: 'builtin',
    agents: ['claude-code'], auth: { method: id === 'anthropic' ? 'oauth' : 'managed' },
    routing: { 'claude-code': {
      upstream: 'https://fixture.invalid', wireProtocol: 'anthropic-messages',
      authStrategy: id === 'anthropic' ? 'oauth-passthrough' : 'gateway-key',
    } },
    models: { 'claude-code': [{ id: model, name: model, contextWindow: 200000, efforts: [], defaultEffort: null }] },
  })),
};

// The second origin has a disabled source: only the route guard's reconciled
// provider can start a native subscription turn, copying the origin id cannot.
it.each(['anthropic', 'xd'])('distills an ordinary %s dialogue on the admitted native Claude route', async originProvider => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-learn-subscription-'));
  h.root = root;
  vi.stubEnv('CLAUDE_CONFIG_DIR', root);
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  const file = path.join(root, 'tasks.db');
  const db = createBetterSqliteDatabase(file);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'fixture');
  const originId = 'ordinary-dialogue';
  const command = '/learn 记录一条示例工作偏好';
  const reply = '已整理示例工作偏好。';
  const storage = new OwnerSessionStorage({ db: () => client });
  const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
  const agent = new ClaudeCodeAgent({
    logger, binaryPath: process.execPath, runtimeConfig: { endpoint: 'http://127.0.0.1:1' },
    auth: {
      // A signed-in CLI plus a configured gateway: an unspecified source takes
      // the desktop adapter's implicit gateway path despite the CLI login.
      getState: async opts => opts?.providerId === 'anthropic' && opts.credentialMode === 'oauth-bearer'
        ? { authenticated: true, authSource: 'oauth' } : { authenticated: true },
      getAuthEnv: async () => ({}), logout: async () => {}, triggerLogin: async () => ({ authenticated: true }),
    },
  });
  const maker = new Maker({ agents: { 'claude-code': agent }, storage, logger });
  try {
    const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
    configureSqliteVecExtPath(fileURLToPath(new URL(`../../../../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${ext}`, import.meta.url)));
    expect(loadSqliteVec(db).loaded).toBe(true);
    configureMigrationRuntime({ drizzleDir: fileURLToPath(new URL('../../../../drizzle', import.meta.url)), isPackaged: true });
    await runMigrations(db, file);
    await storage.create({ id: originId, title: 'Dialogue', workspaceKind: 'dialogue', workDir: root,
      agentKind: 'claude-code', model, providerId: originProvider, permissionMode: 'bypassPermissions' });

    const origin = { id: originId, agentKind: 'claude-code' as const, instanceId: 'origin-instance', workDir: root, remoteHostId: null };
    const skill = path.join(root, 'SKILL.md');
    await fs.writeFile(skill, '---\nname: learn\n---\n');
    const capture = createCindyLearnInvocationCapture({
      getSession: () => origin, isSkillEnabled: () => true,
      builtInSkillDescriptors: () => [{ name: 'learn', absolutePath: root, nativeClaudePath: root }],
      listSkills: async () => ({ skills: [{ kind: 'agent-skill', name: 'learn', source: 'skill', path: skill }] }),
      canGrantUnqualifiedClaudeInvocation: canGrantUnqualifiedClaudeLearnInvocation,
    });
    const content = stringifyUserContent(command, []);
    const grant = await capture(origin, content, command);
    expect(grant?.sessionInstanceId).toBe(origin.instanceId);
    const agentMeta = { delivery: 'turn' as const, cindyLearnInvocation: grant };
    await writeMessageRow(client, origin.id, { clientId: 'user-command', role: 'user', content, agentMeta });
    const request = parseDirectLearnInvocation(command)!;
    expect(await consumeLearnInvocationGrant({ ...request, callerSessionId: origin.id }, origin.instanceId)).toEqual({ ok: true });

    h.query.mockImplementation(({ prompt, options }) => {
      expect(options.env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(options.env.CLAUDE_CODE_ENTRYPOINT).toBe('claude-desktop');
      expect(options.model).toBe(model);
      expect(options.permissionMode).toBe('acceptEdits');
      return {
        async *[Symbol.asyncIterator]() {
          for await (const message of prompt) {
            expect(JSON.stringify(message)).toContain(request.input);
            const dir = path.join(options.cwd, 'work-preference');
            await fs.mkdir(dir);
            await fs.writeFile(path.join(dir, 'SKILL.md'), '---\nname: work-preference\ndescription: Sample work preference.\n---\n\nUse clear examples.\n');
            yield { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } };
            yield { type: 'result', subtype: 'success', is_error: false, result: reply, usage: {} };
          }
        },
      };
    });
    const controller = startLearnHost({ maker, broadcast: () => {} });
    const { runId } = await controller.startLearn({ ...request, originSessionId: origin.id });
    const run = await vi.waitUntil(async () => {
      const row = (await controller.listRuns()).find(item => item.runId === runId);
      return row && ['awaiting-review', 'failed'].includes(row.status) ? row : undefined;
    }, { timeout: 5000 });
    expect(run, run.error).toMatchObject({ status: 'awaiting-review', assistantText: reply });
    expect(await storage.get(run.sessionId!)).toMatchObject({ providerId: 'anthropic', model, permissionMode: 'acceptEdits' });
  } finally {
    await resetLearnController();
    for (const session of maker.listActiveSessions()) await maker.closeSession(session.id);
    clearCurrentDbClient(client);
    db.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});
