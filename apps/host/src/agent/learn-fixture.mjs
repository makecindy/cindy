import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostAgentGraph } from './runtime.ts';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { createHostLearnInvocationCapture } from './learn-capture.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { prepareBuiltInSkills, builtInSkillDescriptors } from '../../../desktop/src/main/maker-host/built-in-skills.ts';
import { createManagedSkills } from '../../../desktop/src/main/maker-host/managedSkillsCore.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';

export const BUNDLED = fileURLToPath(new URL('../../../desktop/resources/system-skills', import.meta.url));

function fakeCodexScript(log) {
  return `
const fs = require('node:fs');
const readline = require('node:readline');
const ephemeral = process.argv.includes('cli_auth_credentials_store="ephemeral"');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined || !message.method) return;
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: message.method, codexHome: process.env.CODEX_HOME, home: process.env.HOME }) + '\\n');
  if (message.method === 'initialize') {
    send({ id: message.id, result: { userAgent: 'fake-codex', codexHome: process.env.CODEX_HOME, platformOs: process.platform } });
  } else if (message.method === 'config/read') {
    send({ id: message.id, result: { config: ephemeral ? { cli_auth_credentials_store: 'ephemeral' } : {} } });
  } else if (message.method === 'skills/list') {
    send({ id: message.id, result: { data: (message.params?.cwds ?? []).map((cwd) => ({ cwd, skills: [], errors: [] })) } });
  } else {
    send({ id: message.id, error: { code: -32601, message: 'not in the fake' } });
  }
}).on('close', () => process.exit(0));
`;
}

export async function learnFixture(t, { publish = true } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-learn-capture-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  process.env.HOME = process.env.USERPROFILE = home;
  t.mock.method(os, 'homedir', () => home);
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
  const profile = path.join(root, 'profile');
  const appData = path.join(root, 'app-data');
  const project = path.join(root, 'project');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(project, '.git'));
  configureHostOwner({ userDataDir: profile, ownerId: 'learn-capture-owner' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  configureAppDataDir(appData);
  if (publish) await prepareBuiltInSkills({ bundledRoot: BUNDLED, userDataDir: profile, appDataDir: appData, homeDir: home });
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE bot_session_links(id TEXT PRIMARY KEY, session_id TEXT NOT NULL)');
  const db = { drizzle: drizzle(sqlite) };
  setCurrentDbClient(db, 'learn-capture-owner');
  t.after(() => clearCurrentDbClient(db));
  const catalog = createManagedSkills({ listAvailableGhosts: async () => [],
    getGhostManager: () => ({ verifyApprovedSkillSnapshot: async () => false }),
    loadGhostFirstPartyFactsForGhost: () => ({ kind: 'missing' }) });
  const harnessRoot = path.join(profile, 'harnesses');
  const rgDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(rgDir, { recursive: true });
  fs.writeFileSync(path.join(rgDir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  const codexRequests = path.join(root, 'codex-requests.jsonl');
  if (process.platform !== 'win32') {
    fs.writeFileSync(path.join(root, 'codex.cjs'), fakeCodexScript(codexRequests));
    fs.writeFileSync(path.join(root, 'codex'), `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$0.cjs" "$@"\n`, { mode: 0o755 });
  }
  const sessions = new Map();
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  const graph = createHostAgentGraph({ userDataDir: profile, harnessRoot, gateway: null,
    getManagedSkills: () => catalog.listCindyManagedSkills(),
    binaryPath: () => path.join(root, 'claude'), codexBinaryPath: () => path.join(root, 'codex'), piBinaryPath: path.join(root, 'pi'),
    mcpRuntime: mcp, mcpProviders: [],
    storage: { get: async id => (sessions.has(id) ? { id, agentKind: sessions.get(id).agentKind, reviewMode: false, remoteHostId: null } : null) },
    providerConfig: {
      grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
      list: async () => [], readKey: () => null,
      oauth: { readCachedGenericOAuthAccessToken: () => null },
      codexAccounts: { setCodexAccountRetirement: () => {}, isCodexAccountProvider: () => false, codexAccountState: () => ({ authenticated: false }) },
    } });
  t.after(() => graph.maker.shutdown?.());
  const maker = {
    getSession: id => sessions.get(id) ?? null,
    listAgentRuntimeSkills: (...args) => graph.maker.listAgentRuntimeSkills(...args),
    listAgentSkills: (...args) => graph.maker.listAgentSkills(...args),
  };
  const session = (id, agentKind, extra = {}) => {
    const value = { id, instanceId: `instance-${id}`, agentKind, workDir: project, remoteHostId: null, getStatus: () => 'active', ...extra };
    sessions.set(id, value);
    return value;
  };
  const readCodexRequests = () => (fs.existsSync(codexRequests)
    ? fs.readFileSync(codexRequests, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []);
  return { root, home, profile, appData, project, sqlite, sessions, maker, session, graph, readCodexRequests,
    capture: createHostLearnInvocationCapture({ getMaker: () => maker }) };
}

export const learnDescriptor = (f) => builtInSkillDescriptors(f.profile, f.appData).find(d => d.name === 'learn');
export const inside = (root, file) => fs.realpathSync.native(file).startsWith(`${fs.realpathSync.native(root)}${path.sep}`);

