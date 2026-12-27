import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const owner = vi.hoisted(() => ({ root: '', id: 'owner-a' }));

vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(owner.root, owner.id, ...parts),
  activeOwnerScopeKey: () => owner.id,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

const cindy = await import('../cindyPrefsStore.js');
const task = await import('../pluginTaskPrefsStore.js');
const { desktopTaskWriter } = await import('../../maker-ipc/pluginTaskWriterCore.js');

const CINDY_FILE = 'ghost-cindy-prefs.json';
const TASK_FILE = 'ghost-errand-prefs.json';

function writeJson(file: string, value: unknown): void {
  const target = path.join(owner.root, owner.id, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(value));
}

function readJson(file: string): unknown {
  const target = path.join(owner.root, owner.id, file);
  return fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : undefined;
}

beforeEach(() => {
  owner.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-model-migration-'));
  owner.id = 'owner-a';
  cindy.__testing.resetStore();
  task.__testing.resetLegacyPinMigration();
});

afterEach(() => {
  fs.rmSync(owner.root, { recursive: true, force: true });
});

describe('legacy per-ability pins → plugin model preference', () => {
  it('migrates catalog pins, drops profile keys and media overrides, keeps other keys', () => {
    writeJson(CINDY_FILE, {
      overrides: {
        writer: { 'text.oneshot': 'cat:openai:codex:gpt-5.5', 'image.generate': 'gpt-image-2' },
        claude: { 'text.oneshot': 'cat:my%3Arelay:claude-code:claude/sonnet:latest' },
        profile: { 'text.oneshot': 'codex-gpt-5.4-mini' },
        broken: { 'text.oneshot': 'cat:broken' },
        art: { 'image.edit': 'media:xd:gpt-image-2', 'embed.text': 'emb-1' },
        chosen: { 'text.oneshot': 'cat:xd:codex:gpt-5.5' },
      },
      inflightLimits: { writer: 2 },
      futureKey: { keep: true },
    });
    writeJson(TASK_FILE, {
      errand: {
        writer: { permissionMode: 'acceptEdits', workingDir: '/project', effort: 'high', fastMode: true },
        chosen: { agentKind: 'pi', providerId: 'local', model: 'qwen', permissionMode: 'auto' },
      },
      sessions: { writer: 'session-1' },
    });

    expect(task.readPluginTaskConfig('writer')).toEqual({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-5.5',
      permissionMode: 'acceptEdits',
      workingDir: '/project',
    });
    expect(task.readPluginTaskConfig('claude')).toEqual({
      agentKind: 'cc',
      providerId: 'my:relay',
      model: 'claude/sonnet:latest',
    });
    expect(task.readPluginTaskConfig('chosen')).toEqual({
      agentKind: 'pi', providerId: 'local', model: 'qwen', permissionMode: 'auto',
    });
    expect(task.readPluginTaskConfig('profile')).toEqual({});
    expect(task.readPluginTaskConfig('broken')).toEqual({});
    expect(task.readPluginTaskConfig('art')).toEqual({});
    expect(task.readGhostErrandSessionId('writer')).toBe('session-1');

    expect(readJson(CINDY_FILE)).toEqual({ inflightLimits: { writer: 2 }, futureKey: { keep: true } });
    expect(cindy.readGhostCindyInflightLimit('writer')).toBe(2);
    expect(cindy.readLegacyOneshotPins()).toBeNull();
  });

  it('is idempotent and never re-applies a pin after the user changes the model', () => {
    writeJson(CINDY_FILE, { overrides: { writer: { 'text.oneshot': 'cat:xd:codex:gpt-5.5' } } });
    expect(task.readPluginTaskConfig('writer')).toMatchObject({ model: 'gpt-5.5' });
    expect(readJson(CINDY_FILE)).toBeUndefined();
    task.writePluginTaskConfig('writer', null);
    task.__testing.resetLegacyPinMigration();
    expect(task.readPluginTaskConfig('writer')).toEqual({});
  });

  it('runs on first write too, before the written config is computed', () => {
    writeJson(CINDY_FILE, { overrides: { writer: { 'text.oneshot': 'cat:xd:codex:gpt-5.5' } } });
    expect(task.writePluginTaskConfig('other', { permissionMode: 'auto' })).toEqual({ permissionMode: 'auto' });
    expect(readJson(TASK_FILE)).toMatchObject({
      errand: {
        writer: { agentKind: 'codex', providerId: 'xd', model: 'gpt-5.5' },
        other: { permissionMode: 'auto' },
      },
    });
  });

  it('projects un-migrated pins into the read-only snapshot without writing either file', () => {
    writeJson(CINDY_FILE, { overrides: { writer: { 'text.oneshot': 'cat:openai:codex:synth-model' } } });
    writeJson(TASK_FILE, { errand: { writer: { permissionMode: 'acceptEdits' }, keep: { model: 'mine', providerId: 'xd' } } });
    const cindyBefore = fs.readFileSync(path.join(owner.root, owner.id, CINDY_FILE), 'utf8');
    const taskBefore = fs.readFileSync(path.join(owner.root, owner.id, TASK_FILE), 'utf8');

    expect(task.readAllPluginTaskConfigs({ allowMigrate: false })).toEqual({
      writer: { agentKind: 'codex', providerId: 'openai', model: 'synth-model', permissionMode: 'acceptEdits' },
      keep: { model: 'mine', providerId: 'xd' },
    });
    expect(fs.readFileSync(path.join(owner.root, owner.id, CINDY_FILE), 'utf8')).toBe(cindyBefore);
    expect(fs.readFileSync(path.join(owner.root, owner.id, TASK_FILE), 'utf8')).toBe(taskBefore);
    expect(task.readPluginTaskConfig('writer')).toMatchObject({ model: 'synth-model' });
  });

  it('keeps the projected pin when the settings card saves only its permission', () => {
    writeJson(CINDY_FILE, { overrides: { writer: { 'text.oneshot': 'cat:openai:codex:synth-model' } } });
    writeJson(TASK_FILE, { errand: {} });
    const card = task.readAllPluginTaskConfigs({ allowMigrate: false }).writer;
    expect(card).toMatchObject({ agentKind: 'codex', providerId: 'openai', model: 'synth-model' });

    expect(task.writePluginTaskConfig('writer', { ...card, permissionMode: 'auto' })).toEqual({
      agentKind: 'codex', providerId: 'openai', model: 'synth-model', permissionMode: 'auto',
    });
    expect(task.readAllPluginTaskConfigs({ allowMigrate: false }).writer).toEqual({
      agentKind: 'codex', providerId: 'openai', model: 'synth-model', permissionMode: 'auto',
    });
    expect(readJson(CINDY_FILE)).toBeUndefined();
  });

  it('keeps an explicitly chosen model when the legacy pin disagrees', () => {
    writeJson(CINDY_FILE, { overrides: { writer: { 'text.oneshot': 'cat:openai:codex:legacy' } } });
    writeJson(TASK_FILE, { errand: { writer: { agentKind: 'pi', providerId: 'local', model: 'chosen' } } });
    expect(task.readAllPluginTaskConfigs({ allowMigrate: false }).writer).toEqual({
      agentKind: 'pi', providerId: 'local', model: 'chosen',
    });
  });

  it('migrates each owner scope separately', () => {
    writeJson(CINDY_FILE, { overrides: { writer: { 'text.oneshot': 'cat:xd:codex:gpt-5.5' } } });
    expect(task.readPluginTaskConfig('writer')).toMatchObject({ model: 'gpt-5.5' });
    owner.id = 'owner-b';
    writeJson(CINDY_FILE, { overrides: { writer: { 'text.oneshot': 'cat:openai:codex:gpt-5.4' } } });
    expect(task.readPluginTaskConfig('writer')).toMatchObject({ providerId: 'openai', model: 'gpt-5.4' });
  });

  it('leaves an unreadable legacy file untouched and reads current config', () => {
    const target = path.join(owner.root, owner.id, CINDY_FILE);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '{not json');
    writeJson(TASK_FILE, { errand: { writer: { permissionMode: 'auto' } } });
    expect(task.readPluginTaskConfig('writer', { allowMigrate: false })).toEqual({ permissionMode: 'auto' });
    expect(task.readPluginTaskConfig('writer')).toEqual({ permissionMode: 'auto' });
    expect(fs.readFileSync(target, 'utf8')).toBe('{not json');
  });

  it('projects single-plugin reads including pi pins without writing either file and tracks external changes', () => {
    writeJson(CINDY_FILE, {
      overrides: {
        writer: { 'text.oneshot': 'cat:openai:codex:synth-model' },
        piPlugin: { 'text.oneshot': 'cat:local:pi:qwen-3' },
        keep: { 'text.oneshot': 'cat:openai:codex:legacy' },
      },
    });
    writeJson(TASK_FILE, {
      errand: {
        writer: { permissionMode: 'acceptEdits', workingDir: '/project', effort: 'high', fastMode: true },
        keep: { agentKind: 'pi', providerId: 'local', model: 'chosen' },
      },
    });
    const cindyPath = path.join(owner.root, owner.id, CINDY_FILE);
    const taskPath = path.join(owner.root, owner.id, TASK_FILE);
    const cindyBefore = fs.readFileSync(cindyPath, 'utf8');
    const taskBefore = fs.readFileSync(taskPath, 'utf8');

    const writerConfig = task.readPluginTaskConfig('writer', { allowMigrate: false });
    expect(writerConfig).toEqual({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'synth-model',
      permissionMode: 'acceptEdits',
      workingDir: '/project',
    });
    expect(task.readPluginTaskConfig('piPlugin', { allowMigrate: false })).toEqual({
      agentKind: 'pi',
      providerId: 'local',
      model: 'qwen-3',
    });
    const keepConfig = task.readPluginTaskConfig('keep', { allowMigrate: false });
    expect(keepConfig).toEqual({ agentKind: 'pi', providerId: 'local', model: 'chosen' });
    keepConfig.model = 'mutated';
    expect(task.readPluginTaskConfig('keep', { allowMigrate: false })).toEqual({
      agentKind: 'pi',
      providerId: 'local',
      model: 'chosen',
    });
    expect(fs.readFileSync(cindyPath, 'utf8')).toBe(cindyBefore);
    expect(fs.readFileSync(taskPath, 'utf8')).toBe(taskBefore);

    writeJson(CINDY_FILE, {
      overrides: {
        writer: { 'text.oneshot': 'cat:anthropic:claude-code:claude-sonnet-4-6' },
      },
    });
    expect(task.readPluginTaskConfig('writer', { allowMigrate: false })).toEqual({
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      permissionMode: 'acceptEdits',
      workingDir: '/project',
    });

    fs.rmSync(cindyPath);
    expect(task.readPluginTaskConfig('writer', { allowMigrate: false })).toEqual({
      permissionMode: 'acceptEdits',
      workingDir: '/project',
      effort: 'high',
      fastMode: true,
    });
  });

  it('falls back to read-only projection when desktopTaskWriter is not accepting migrations', () => {
    writeJson(CINDY_FILE, { overrides: { writer: { 'text.oneshot': 'cat:openai:codex:gpt-5.5' } } });
    writeJson(TASK_FILE, { errand: { writer: { permissionMode: 'auto' } } });
    const cindyPath = path.join(owner.root, owner.id, CINDY_FILE);
    const taskPath = path.join(owner.root, owner.id, TASK_FILE);
    const cindyBefore = fs.readFileSync(cindyPath, 'utf8');
    const taskBefore = fs.readFileSync(taskPath, 'utf8');
    const acceptingSpy = vi.spyOn(desktopTaskWriter, 'accepting', 'get').mockReturnValue(false);
    try {
      expect(task.readPluginTaskConfig('writer')).toEqual({
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-5.5',
        permissionMode: 'auto',
      });
      expect(task.readAllPluginTaskConfigs().writer).toEqual({
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-5.5',
        permissionMode: 'auto',
      });
      expect(fs.readFileSync(cindyPath, 'utf8')).toBe(cindyBefore);
      expect(fs.readFileSync(taskPath, 'utf8')).toBe(taskBefore);
    } finally {
      acceptingSpy.mockRestore();
    }
  });

  it('keeps the effective pin when another process completes migration mid-read', () => {
    writeJson(CINDY_FILE, { overrides: { writer: { 'text.oneshot': 'cat:openai:codex:gpt-5.5' } } });
    writeJson(TASK_FILE, { errand: { writer: { permissionMode: 'auto' } } });
    const cindyPath = path.join(owner.root, owner.id, CINDY_FILE);
    const errandStore = task.getHostPluginErrandStore();
    const originalRead = errandStore.read.bind(errandStore);
    const readSpy = vi.spyOn(errandStore, 'read').mockImplementation(() => {
      const snapshot = originalRead();
      writeJson(TASK_FILE, {
        errand: {
          writer: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', permissionMode: 'auto' },
        },
      });
      if (fs.existsSync(cindyPath)) fs.rmSync(cindyPath);
      return snapshot;
    });
    try {
      expect(task.readPluginTaskConfig('writer', { allowMigrate: false })).toEqual({
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-5.5',
        permissionMode: 'auto',
      });
    } finally {
      readSpy.mockRestore();
    }
  });
});
