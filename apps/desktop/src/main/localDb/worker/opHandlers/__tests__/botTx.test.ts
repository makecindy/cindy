import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { tx } from '../tx.js';
import { normalizeBotProfileModelChain } from '../../../ipc/botProfileVersioning';
import { createBotModelRouteReconciler } from '../../../../maker-ipc/botModelRouteReconciler';
import { createScheduledModelScope, writeScheduledModelBaselineIfProfileCurrent } from '../../../../maker-ipc/scheduledModelSelection';
import { normalizeBotModelChain } from '../../../../../shared/botModelChain';
import type { ScheduledModelSelection } from '../../../../maker-ipc/scheduledModelSelection';

describe('Bot named worker transactions', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, title_source TEXT, working_dir TEXT, project_dir TEXT, workspace_kind TEXT NOT NULL,
        model TEXT NOT NULL, effort TEXT NOT NULL, permission_mode TEXT NOT NULL, status TEXT NOT NULL,
        scheduled_model_baseline TEXT,
        sdk_session_id TEXT, total_token_usage INTEGER NOT NULL, total_cost_usd REAL NOT NULL,
        context_tokens INTEGER NOT NULL, context_window INTEGER NOT NULL, fast_mode INTEGER NOT NULL,
        plan_mode_enabled INTEGER NOT NULL, cleared_at INTEGER, pinned_at INTEGER, snoozed_until INTEGER, snoozed_at INTEGER, archived_at INTEGER, user_send_at INTEGER,
        agent_kind TEXT NOT NULL, orca_role TEXT, parent_session_id TEXT, forked_at_message_id TEXT,
        worktree_path TEXT, extra_dirs TEXT NOT NULL, remote_host_id TEXT, provider_id TEXT, agent_device_id TEXT,
        source TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE bot_profiles (
        id TEXT PRIMARY KEY, display_name TEXT NOT NULL, description TEXT NOT NULL, avatar TEXT NOT NULL,
        avatar_color TEXT NOT NULL, status TEXT NOT NULL, current_version INTEGER NOT NULL,
        hidden_at INTEGER, pinned_at INTEGER, attention_reason TEXT, attention_at INTEGER,
        canonical_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE bot_profile_versions (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, identity_source TEXT NOT NULL, capabilities_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, UNIQUE(bot_id, version)
      );
      CREATE TABLE bot_session_links (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
        profile_version INTEGER NOT NULL, role TEXT NOT NULL, route_key TEXT,
        created_at INTEGER NOT NULL, archived_at INTEGER
      );
      CREATE UNIQUE INDEX uniq_bot_canonical ON bot_session_links(bot_id) WHERE role = 'canonical';
      CREATE TABLE bot_lifecycle_events (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL, event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
    `);
  });

  afterEach(() => db.close());

  function savedModelFixture() {
    const original: ScheduledModelSelection = {
      agentKind: 'codex', model: 'old', providerId: 'connected-custom', effort: 'high', fastMode: false,
    };
    let current = { ...original, model: 'temporary' };
    let owner = 'account-a';
    const capabilities = (model: string) => JSON.stringify({ modelChain: [{
      harness: 'codex', model, providerId: 'connected-custom', effort: 'high', fastMode: false,
    }] });
    tx(db, { name: 'bots.createProfile', args: {
      id: 'saved-bot', displayName: 'Saved', description: '', avatar: '', avatarColor: 'blue',
      identitySource: 'identity', capabilitiesJson: capabilities('old'), now: 1,
    } });
    tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'saved-bot', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      session: { id: 'saved-session', title: 'Saved', workingDir: '/tmp/saved-session',
        workspaceKind: 'dialogue', model: 'temporary', effort: 'high', permissionMode: 'ask',
        agentKind: 'codex', remoteHostId: null, providerId: 'connected-custom', extraDirs: '[]',
        source: 'bot', createdAt: 2, updatedAt: 2 }, now: 2,
    } });
    const readBaseline = () => db.prepare('SELECT scheduled_model_baseline FROM sessions WHERE id = ?')
      .pluck().get('saved-session') as string | null;
    const writeBaseline = (value: string | null) => {
      db.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(value, 'saved-session');
    };
    writeBaseline(JSON.stringify({ ...original, scopeId: 'automation' }));
    const pause = (paused: boolean) => {
      db.prepare('UPDATE bot_profiles SET status = ? WHERE id = ?').run(paused ? 'paused' : 'active', 'saved-bot');
    };
    const save = (model: string, expectedCurrentVersion = 1, extra: Record<string, unknown> = {}) => tx(db, {
      name: 'bots.updateProfile', args: { id: 'saved-bot', expectedCurrentVersion,
        identitySource: 'identity', capabilitiesJson: capabilities(model), profileContentChanged: true, now: 3, ...extra },
    });
    let failApply = false;
    const reconcile = () => createBotModelRouteReconciler({
      ownerEpoch: () => owner,
      read: async () => {
        const row = db.prepare(`SELECT p.status, v.capabilities_json AS capabilities FROM bot_profiles p
          JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
          WHERE p.id = 'saved-bot'`).get() as { status: string; capabilities: string };
        const config = JSON.parse(row.capabilities);
        return row.status === 'active' ? {
          chain: normalizeBotModelChain(config.modelChain, config), current,
          hasRuntimeOverride: false, scheduledModelBaseline: readBaseline(),
        } : null;
      },
      apply: async (_id, route) => {
        if (failApply) throw new Error('provider unavailable');
        if (route.agentKind === 'acp') throw new Error('expected a built-in route in this fixture');
        current = { ...route, agentKind: route.agentKind, effort: route.effort as ScheduledModelSelection['effort'] };
      },
      onSelectionAccepted: async () => { writeBaseline(null); },
    });
    const scopeDeps: Parameters<typeof createScheduledModelScope>[0] = {
      read: async () => ({ profile: current, baseline: readBaseline(),
        profileRevision: db.prepare("SELECT json_array(id, current_version) FROM bot_profiles WHERE id = 'saved-bot'").pluck().get() as string,
      }),
      write: async (sessionId, baseline, revision, expectedBaseline) => {
        if (baseline) return writeScheduledModelBaselineIfProfileCurrent({
          exec: async (sql, params) => db.prepare(sql).run(...params),
        }, sessionId, baseline, revision ?? null, expectedBaseline);
        writeBaseline(null);
      },
      apply: async (_id, route) => { current = route; }, isBusy: () => false, createId: () => 'unused',
    };
    const scope = createScheduledModelScope(scopeDeps);
    return { original, readBaseline, pause, save, reconcile, scope, scopeDeps, writeBaseline, current: () => current,
      changeOwner: () => { owner = 'account-b'; }, failApply: (fail: boolean) => { failApply = fail; } };
  }

  it.each([false, true])('preserves the plugin route across a profile save (legacy marker: %s)', legacy => {
    const h = savedModelFixture();
    const providerId = 'acp-plugin:example:engine';
    db.prepare("UPDATE sessions SET agent_kind = 'acp', provider_id = ?, sdk_session_id = 'plugin-thread'")
      .run(providerId);
    h.writeBaseline(legacy ? JSON.stringify({ ...h.original, agentKind: 'claude-code', providerId,
      scopeId: 'saved-session:profile:1', pendingBotProfileVersion: 1 }) : null);
    h.save('new');
    expect(JSON.parse(h.readBaseline()!)).toMatchObject({ agentKind: 'acp', providerId, pendingBotProfileVersion: 2 });
    expect(db.prepare('SELECT sdk_session_id FROM sessions').pluck().get()).toBe('plugin-thread');
  });

  it.each([false, true])('preserves the fallback on a permission-only save (stale payload: %s)', async stalePayload => {
    const h = savedModelFixture();
    const baseline = h.readBaseline();
    expect(tx(db, { name: 'bots.updateProfile', args: {
      id: 'saved-bot', expectedCurrentVersion: 1, now: 3, profileContentChanged: false,
      canonicalPermissionMode: 'bypassPermissions',
      ...(stalePayload ? { capabilitiesJson: JSON.stringify({ model: 'stale' }) } : {}),
    } })).toEqual({ currentVersion: 2 });
    expect(h.readBaseline()).toBe(baseline);
    const saved = db.prepare('SELECT identity_source AS identity, capabilities_json AS config FROM bot_profile_versions WHERE version = 2')
      .get() as { identity: string; config: string };
    expect(saved.identity).toBe('identity');
    expect(JSON.parse(saved.config)).toMatchObject({ permissions: 'trusted', modelChain: [{ model: 'old' }] });
    expect(db.prepare('SELECT permission_mode FROM sessions').pluck().get()).toBe('bypassPermissions');
    await h.reconcile()('saved-session');
    await h.scope.restore('saved-session');
    expect(h.current()).toMatchObject(h.original);
  });

  it('accepts a model save without reverting a newer permission choice', async () => {
    const h = savedModelFixture();
    tx(db, { name: 'bots.persistSessionPermission', args: { sessionId: 'saved-session', mode: 'bypassPermissions' } });
    h.save('permanent');
    expect(JSON.parse(h.readBaseline()!)).toMatchObject({ pendingBotProfileVersion: 2 });
    expect(JSON.parse(db.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE version = 2').pluck().get() as string))
      .toMatchObject({ permissions: 'trusted' });
    await h.reconcile()('saved-session');
    await h.scope.restore('saved-session');
    expect(h.current().model).toBe('permanent');
    expect(h.readBaseline()).toBeNull();
    expect(db.prepare('SELECT permission_mode FROM sessions').pluck().get()).toBe('bypassPermissions');
  });

  it('keeps the baseline and permission when the expected Profile version is missing', () => {
    const h = savedModelFixture();
    const baseline = h.readBaseline();
    db.prepare('DELETE FROM bot_profile_versions').run();
    expect(() => h.save('permanent', 1, { canonicalPermissionMode: 'bypassPermissions' }))
      .toThrowError(expect.objectContaining({ code: 'PRECONDITION_FAILED' }));
    expect(h.readBaseline()).toBe(baseline);
    expect(db.prepare('SELECT permission_mode FROM sessions').pluck().get()).toBe('ask');
    expect(db.prepare('SELECT current_version FROM bot_profiles').pluck().get()).toBe(1);
  });

  it.each(['restart', 'account-change'])('accepts a paused permanent save after %s before restoring automation', async boundary => {
    const h = savedModelFixture();
    h.pause(true);
    let reconcile = h.reconcile();
    h.save('permanent');
    await reconcile.profileChanged('saved-session');
    if (boundary === 'restart') reconcile = h.reconcile();
    else h.changeOwner();
    h.pause(false);
    await reconcile('saved-session');
    await h.scope.restore('saved-session');
    expect(h.current().model).toBe('permanent');
    expect(h.readBaseline()).toBeNull();
  });

  it('accepts a same-route permanent save after restart without restoring the old provider choice', async () => {
    const h = savedModelFixture();
    h.pause(true);
    h.save('temporary');
    h.pause(false);
    await h.reconcile()('saved-session');
    await h.scope.restore('saved-session');
    expect(h.current().model).toBe('temporary');
    expect(h.readBaseline()).toBeNull();
  });

  it('keeps a legacy location-only save across restart and old automation cleanup', async () => {
    const h = savedModelFixture();
    const legacy = { harness: 'codex', model: 'old', providerId: 'connected-custom', effort: 'high', fastMode: false };
    db.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ? AND version = 1')
      .run(JSON.stringify(legacy), 'saved-bot');
    h.pause(true);
    h.save('old', 1, { capabilitiesJson: JSON.stringify({ ...legacy, agentDeviceId: 'share:new-location' }) });
    expect(JSON.parse(h.readBaseline()!)).toMatchObject({ pendingBotProfileVersion: 2 });
    await h.scope.restore('saved-session', 'automation');
    expect(h.current().model).toBe('temporary');
    h.pause(false);
    await h.reconcile()('saved-session');
    await h.scope.restore('saved-session', 'automation');
    expect(h.current()).toMatchObject({ model: 'old', agentDeviceId: 'share:new-location' });
    expect(h.readBaseline()).toBeNull();
  });

  it('keeps the durable save and old baseline on failure, without restoring it while paused', async () => {
    const h = savedModelFixture();
    h.pause(true);
    h.save('permanent');
    const pending = h.readBaseline();
    await h.scope.restore('saved-session');
    expect(h.current().model).toBe('temporary');
    expect(h.readBaseline()).toBe(pending);
    h.pause(false);
    h.failApply(true);
    await expect(h.reconcile()('saved-session')).rejects.toThrow('provider unavailable');
    expect(h.readBaseline()).toBe(pending);
    h.failApply(false);
    await h.reconcile()('saved-session');
    await h.scope.restore('saved-session');
    expect(h.current().model).toBe('permanent');
  });

  it('does not invalidate a baseline for a non-model profile edit or a rejected save', async () => {
    const h = savedModelFixture();
    const baseline = h.readBaseline();
    h.save('old', 1, { identitySource: 'new identity' });
    expect(h.readBaseline()).toBe(baseline);
    expect(() => h.save('permanent')).toThrow('Profile');
    expect(h.readBaseline()).toBe(baseline);
    await h.reconcile()('saved-session');
    await h.scope.restore('saved-session');
    expect(h.current()).toMatchObject(h.original);
  });

  it.each(['canonical', 'group', 'channel', 'thread', 'background', 'archived'])('marks only following profile links: %s', role => {
    const h = savedModelFixture();
    const baseline = h.readBaseline();
    if (role === 'archived') db.prepare('UPDATE bot_session_links SET archived_at = 4').run();
    else db.prepare('UPDATE bot_session_links SET role = ?').run(role);
    h.save('permanent');
    if (role === 'background' || role === 'archived') expect(h.readBaseline()).toBe(baseline);
    else expect(JSON.parse(h.readBaseline()!)).toMatchObject({ pendingBotProfileVersion: 2, model: 'old' });
  });

  it('rolls back the pending marker with a failed profile transaction', () => {
    const h = savedModelFixture();
    const baseline = h.readBaseline();
    expect(() => h.save('permanent', 1, { canonicalPermissionMode: 'invalid' })).toThrow('permission mode');
    expect(h.readBaseline()).toBe(baseline);
    expect(db.prepare('SELECT current_version FROM bot_profiles').pluck().get()).toBe(1);
    expect(db.prepare('SELECT count(*) FROM bot_profile_versions').pluck().get()).toBe(1);
  });

  it('persists a permanent save even before the first automation scope exists', async () => {
    const h = savedModelFixture();
    h.writeBaseline(null);
    h.save('permanent');
    expect(JSON.parse(h.readBaseline()!)).toMatchObject({ pendingBotProfileVersion: 2 });
    await h.reconcile()('saved-session');
    await h.scope.restore('saved-session');
    expect(h.current().model).toBe('permanent');
  });

  it.each(['save-before-begin', 'save-during-begin', 'save-after-begin'].flatMap(order =>
    [null, '{broken'].map(initialBaseline => ({ order, initialBaseline })),
  ))('serializes the real scope writer and permanent save: $order / $initialBaseline', async ({ order, initialBaseline }) => {
    const h = savedModelFixture();
    h.writeBaseline(initialBaseline);
    const scope = createScheduledModelScope({ ...h.scopeDeps,
      write: async (...args) => {
        if (order === 'save-during-begin') h.save('permanent');
        return h.scopeDeps.write(...args);
      },
    });
    if (order === 'save-before-begin') h.save('permanent');
    if (order === 'save-before-begin') await expect(scope.begin('saved-session')).rejects.toThrow('pending');
    else if (order === 'save-during-begin') await expect(scope.begin('saved-session')).rejects.toThrow('changed');
    else await scope.begin('saved-session');
    if (order === 'save-after-begin') h.save('permanent');
    expect(JSON.parse(h.readBaseline()!)).toMatchObject({ pendingBotProfileVersion: 2 });
    await h.reconcile()('saved-session');
    await h.scope.restore('saved-session');
    expect(h.current().model).toBe('permanent');
    expect(h.readBaseline()).toBeNull();
  });

  it('retries capture across an unrelated profile revision and preserves a rolled-back save', async () => {
    const h = savedModelFixture();
    h.writeBaseline(null);
    const scope = createScheduledModelScope({ ...h.scopeDeps, write: async (...args) => {
      expect(() => h.save('permanent', 1, { canonicalPermissionMode: 'invalid' })).toThrow('permission mode');
      h.save('old', 1, { identitySource: 'new identity' });
      return h.scopeDeps.write(...args);
    } });
    await expect(scope.begin('saved-session')).rejects.toThrow('changed');
    expect(h.readBaseline()).toBeNull();
    await expect(h.scope.begin('saved-session')).resolves.toBe('unused');
    expect(JSON.parse(h.readBaseline()!).pendingBotProfileVersion).toBeUndefined();
  });

  it('preserves runtime fallback when a non-model edit normalizes a legacy chain-only profile', async () => {
    const h = savedModelFixture();
    const fallback = { ...h.original, model: 'runtime-fallback', scopeId: 'automation' };
    h.writeBaseline(JSON.stringify(fallback));
    const previous = JSON.parse(db.prepare('SELECT capabilities_json FROM bot_profile_versions').pluck().get() as string);
    expect(previous.model).toBeUndefined();
    const next = normalizeBotProfileModelChain({ ...previous, skills: ['new-skill'] });
    h.save('old', 1, { capabilitiesJson: JSON.stringify(next), identitySource: 'edited identity' });
    expect(h.readBaseline()).toBe(JSON.stringify(fallback));
    await h.reconcile()('saved-session');
    await h.scope.restore('saved-session');
    expect(h.current().model).toBe('runtime-fallback');
  });

  it('excludes only the supplied inactive Cindy from creation and restore, preserving effective conflicts', () => {
    const args = { id: 'orphan', displayName: 'Old Cindy', description: '', avatar: '🤖', avatarColor: 'blue',
      identitySource: 'Identity', capabilitiesJson: '{"templateId":"cindy"}', now: 1 };
    tx(db, { name: 'bots.createProfile', args });
    const original = db.prepare('SELECT * FROM bot_profiles WHERE id = ?').get('orphan');
    tx(db, { name: 'bots.createProfile', args: { ...args, id: 'incoming', displayName: 'Cloud Cindy', inactiveCindyIds: ['orphan'] } });
    expect(db.prepare('SELECT * FROM bot_profiles WHERE id = ?').get('orphan')).toEqual(original);
    expect(() => tx(db, { name: 'bots.createProfile', args: { ...args, id: 'third', displayName: 'Third', inactiveCindyIds: ['orphan'] } }))
      .toThrow('matching companion');
    expect(() => tx(db, { name: 'bots.updateProfile', args: { id: 'orphan', expectedCurrentVersion: 1, now: 2,
      inactiveCindyIds: [], profileContentChanged: false } })).toThrow('matching companion');
    db.prepare("UPDATE bot_profiles SET status = 'deleting' WHERE id = 'orphan'").run();
    db.prepare("UPDATE bot_profiles SET status = 'archived' WHERE id = 'incoming'").run();
    expect(() => tx(db, { name: 'bots.createProfile', args: { ...args, id: 'third', displayName: 'Third', inactiveCindyIds: ['orphan'] } }))
      .toThrow('matching companion');
    expect(() => tx(db, { name: 'bots.createProfile', args: { ...args, id: 'third', inactiveCindyIds: true } }))
      .toThrow('inactiveCindyIds');
  });

  it('retires a cloud copy without deleting its profile version, and releases its name', () => {
    const args = { id: 'old', displayName: 'Mia', description: '', avatar: '🤖', avatarColor: 'blue', identitySource: 'Identity', capabilitiesJson: '{}', now: 1 };
    tx(db, { name: 'bots.createProfile', args });
    expect(tx(db, { name: 'bots.retireCloudCopy', args: { botId: 'old', at: 2 } })).toEqual({ changed: true });
    expect(tx(db, { name: 'bots.retireCloudCopy', args: { botId: 'old', at: 3 } })).toEqual({ changed: false });
    tx(db, { name: 'bots.createProfile', args: { ...args, id: 'new' } });
    expect(db.prepare('SELECT id,status FROM bot_profiles ORDER BY id').all()).toEqual([
      { id: 'new', status: 'active' }, { id: 'old', status: 'archived' },
    ]);
    expect(db.prepare('SELECT identity_source FROM bot_profile_versions WHERE bot_id=?').get('old')).toEqual({ identity_source: 'Identity' });
    db.prepare("UPDATE bot_profiles SET status='deleting' WHERE id='new'").run();
    expect(tx(db, { name: 'bots.retireCloudCopy', args: { botId: 'new', at: 4 } })).toEqual({ changed: false });
  });

  it('atomically rejects duplicate names and a second Cindy without touching the first profile', () => {
    const args = { id: 'first', displayName: 'Renamed', description: '', avatar: '🤖', avatarColor: 'blue', identitySource: 'Custom identity', capabilitiesJson: '{"templateId":"cindy"}', now: 1 };
    tx(db, { name: 'bots.createProfile', args });
    expect(() => tx(db, { name: 'bots.createProfile', args: { ...args, id: 'second', displayName: 'Cindy' } })).toThrow('matching companion');
    expect(() => tx(db, { name: 'bots.createProfile', args: { ...args, id: 'third', displayName: 'Ｒｅｎａｍｅｄ ', capabilitiesJson: '{}' } })).toThrow('matching companion');
    expect(db.prepare('SELECT id, display_name FROM bot_profiles').all()).toEqual([{ id: 'first', display_name: 'Renamed' }]);
    expect(db.prepare('SELECT count(*) AS n FROM bot_profile_versions').get()).toEqual({ n: 1 });
  });

  it('keeps distinct names after settings edits and allows re-adding an archived identity', () => {
    const args = { id: 'first', displayName: 'Cindy', description: '', avatar: '🤖', avatarColor: 'blue', identitySource: 'Identity', capabilitiesJson: '{"templateId":"cindy"}', now: 1 };
    tx(db, { name: 'bots.createProfile', args });
    tx(db, { name: 'bots.createProfile', args: { ...args, id: 'second', displayName: 'Mika', capabilitiesJson: '{}' } });
    expect(() => tx(db, { name: 'bots.updateProfile', args: { id: 'second', expectedCurrentVersion: 1, displayName: ' cindy ', now: 2 } })).toThrow('this name');
    db.prepare("UPDATE bot_profiles SET status = 'archived' WHERE id = 'first'").run();
    tx(db, { name: 'bots.createProfile', args: { ...args, id: 'third' } });
    expect(db.prepare('SELECT count(*) AS n FROM bot_profiles').get()).toEqual({ n: 3 });
  });

  it('keeps durable Bot attention monotonic and lets only a later success clear it', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{}', now: 1,
    } });

    expect(tx(db, { name: 'bots.updateAttention', args: {
      botId: 'bot-1', reason: 'provider_auth_or_access', observedAt: 20,
    } })).toEqual({ changed: true });
    expect(
      db.prepare('SELECT attention_reason AS reason, attention_at AS at FROM bot_profiles WHERE id = ?')
        .get('bot-1'),
    ).toEqual({ reason: 'provider_auth_or_access', at: 20 });

    expect(tx(db, { name: 'bots.updateAttention', args: {
      botId: 'bot-1', reason: null, observedAt: 19,
    } })).toEqual({ changed: false });
    expect(tx(db, { name: 'bots.updateAttention', args: {
      botId: 'bot-1', reason: 'provider_quota_limit', observedAt: 18,
    } })).toEqual({ changed: false });
    expect(
      db.prepare('SELECT attention_reason AS reason, attention_at AS at FROM bot_profiles WHERE id = ?')
        .get('bot-1'),
    ).toEqual({ reason: 'provider_auth_or_access', at: 20 });

    expect(tx(db, { name: 'bots.updateAttention', args: {
      botId: 'bot-1', reason: null, observedAt: 20,
    } })).toEqual({ changed: true });
    expect(
      db.prepare('SELECT attention_reason AS reason, attention_at AS at FROM bot_profiles WHERE id = ?')
        .get('bot-1'),
    ).toEqual({ reason: null, at: null });
  });

  it('updates roster-only hidden and pinned state without minting a ProfileVersion', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{}', now: 1,
    } });

    expect(tx(db, { name: 'bots.updateProfile', args: {
      id: 'bot-1', hiddenAt: 2, pinnedAt: 3,
      identitySource: 'identity', capabilitiesJson: '{}', profileContentChanged: false,
      expectedCurrentVersion: 1, now: 3,
    } })).toEqual({ currentVersion: 1 });
    expect(
      db.prepare('SELECT hidden_at AS hiddenAt, pinned_at AS pinnedAt, current_version AS version FROM bot_profiles WHERE id = ?')
        .get('bot-1'),
    ).toEqual({ hiddenAt: 2, pinnedAt: 3, version: 1 });

    expect(tx(db, { name: 'bots.updateProfile', args: {
      id: 'bot-1', hiddenAt: null, pinnedAt: null,
      identitySource: 'identity', capabilitiesJson: '{}', profileContentChanged: false,
      expectedCurrentVersion: 1, now: 4,
    } })).toEqual({ currentVersion: 1 });
    expect(
      db.prepare('SELECT hidden_at AS hiddenAt, pinned_at AS pinnedAt FROM bot_profiles WHERE id = ?')
        .get('bot-1'),
    ).toEqual({ hiddenAt: null, pinnedAt: null });
  });

  it('retires only active profile-following restores atomically with the model save', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{}', now: 1,
    } });
    for (const role of ['canonical', 'group', 'channel', 'thread', 'worker', 'archived']) {
      db.prepare(`INSERT INTO sessions
        (id, title, workspace_kind, model, effort, permission_mode, status, total_token_usage,
         total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled, agent_kind,
         extra_dirs, source, created_at, updated_at, scheduled_model_baseline)
        VALUES (?, 'Hermes', 'dialogue', 'temporary', 'high', 'ask', 'active',
         0, 0, 0, 0, 0, 0, 'codex', '[]', 'bot', 2, 2, 'old-route')`).run(role);
      db.prepare(`INSERT INTO bot_session_links
        (id, bot_id, session_id, profile_version, role, created_at, archived_at)
        VALUES (?, 'bot-1', ?, 1, ?, 2, ?)`).run(`link-${role}`, role, role === 'archived' ? 'channel' : role, role === 'archived' ? 3 : null);
    }
    const args = { id: 'bot-1', identitySource: 'identity', capabilitiesJson: '{"model":"new"}',
      profileContentChanged: true, expectedCurrentVersion: 1, clearScheduledModelBaseline: true, now: 4 };
    db.exec(`CREATE TRIGGER reject_permission_write BEFORE UPDATE OF permission_mode ON sessions
      BEGIN SELECT RAISE(ABORT, 'permission write failed'); END`);
    expect(() => tx(db, { name: 'bots.updateProfile', args: { ...args, canonicalPermissionMode: 'auto' } }))
      .toThrow('permission write failed');
    expect(db.prepare('SELECT current_version FROM bot_profiles').pluck().get()).toBe(1);
    expect(db.prepare('SELECT COUNT(*) FROM sessions WHERE scheduled_model_baseline IS NOT NULL').pluck().get()).toBe(6);
    db.exec('DROP TRIGGER reject_permission_write');
    tx(db, { name: 'bots.updateProfile', args });
    const restores = db.prepare('SELECT id, scheduled_model_baseline AS baseline FROM sessions ORDER BY id')
      .all() as Array<{ id: string; baseline: string }>;
    for (const row of restores) {
      if (row.id === 'archived' || row.id === 'worker') expect(row.baseline).toBe('old-route');
      else expect(JSON.parse(row.baseline)).toMatchObject({ pendingBotProfileVersion: 2, model: 'temporary' });
    }
    expect(db.prepare('SELECT current_version FROM bot_profiles').pluck().get()).toBe(2);
  });
  it.each([['ask', 'bypassPermissions', 'trusted'], ['trusted', 'ask', 'ask']])(
    'keeps the explicit permission when an older model save lands afterwards (%s → %s)',
    (previousPermission, mode, expectedPermission) => {
      tx(db, { name: 'bots.createProfile', args: {
        id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
        identitySource: 'identity', capabilitiesJson: JSON.stringify({ permissions: previousPermission, model: 'old' }), now: 1,
      } });
      db.prepare(`INSERT INTO sessions
        (id, title, workspace_kind, model, effort, permission_mode, status, total_token_usage,
         total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled, agent_kind,
         extra_dirs, source, created_at, updated_at)
        VALUES ('canonical', 'Hermes', 'dialogue', 'model', 'high', 'ask', 'active',
         0, 0, 0, 0, 0, 0, 'cc', '[]', 'bot', 2, 2)`).run();
      db.prepare(`INSERT INTO bot_session_links
        (id, bot_id, session_id, profile_version, role, created_at)
        VALUES ('link', 'bot-1', 'canonical', 1, 'canonical', 2)`).run();
      tx(db, { name: 'bots.persistSessionPermission', args: { sessionId: 'canonical', mode } });
      tx(db, { name: 'bots.updateProfile', args: {
        id: 'bot-1', expectedCurrentVersion: 1, profileContentChanged: true,
        identitySource: 'identity', capabilitiesJson: JSON.stringify({ permissions: previousPermission, model: 'new' }), now: 3,
      } });
      expect(JSON.parse(db.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE version = 2').pluck().get() as string))
        .toEqual({ permissions: expectedPermission, model: 'new' });
      expect(db.prepare("SELECT permission_mode FROM sessions WHERE id = 'canonical'").pluck().get()).toBe(mode);
    },
  );

  it('creates a local-first profile and keeps one permanent canonical Session', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{}', now: 1,
    } });

    const session = (id: string, now: number) => ({
      id, title: 'Hermes', workingDir: `/tmp/${id}`, workspaceKind: 'dialogue',
      model: 'claude-sonnet-4-6', effort: 'high', permissionMode: 'ask', agentKind: 'cc',
      remoteHostId: null, providerId: null, extraDirs: '[]', source: 'bot',
      createdAt: now, updatedAt: now,
    });
    expect(tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      session: session('session-1', 2), now: 2,
    } })).toMatchObject({ created: true, canonicalSessionId: 'session-1' });
    expect(tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'bot-1', expectedCanonicalSessionId: 'session-1', expectedProfileVersion: 1,
      session: session('session-2', 3), now: 3,
    } })).toEqual({
      created: false, canonicalSessionId: 'session-1', archivedCanonicalSessionId: null,
    });
    expect(db.prepare('SELECT status, title_source FROM sessions WHERE id = ?').get('session-1'))
      .toEqual({ status: 'active', title_source: 'default' });
    expect(db.prepare("SELECT session_id FROM bot_session_links WHERE role = 'canonical'").pluck().get())
      .toBe('session-1');
    expect(db.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(1);
  });

  it('cascades canonical permissions without changing history or delegated work', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{"permissions":"ask"}', now: 1,
    } });
    const session = (id: string) => ({ id, title: id, workingDir: '/tmp/fixture', workspaceKind: 'dialogue',
      model: 'm', effort: 'high', permissionMode: 'ask', agentKind: 'codex', extraDirs: '[]', source: 'bot', createdAt: 1, updatedAt: 1 });
    tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1, session: session('main'), now: 1,
    } });
    tx(db, { name: 'bots.createChannelLane', args: { botId: 'bot-1', routeKey: 'im:feishu:g:1', session: session('feishu') } });
    expect(db.prepare("SELECT canonical_session_id FROM bot_profiles WHERE id = 'bot-1'").pluck().get()).toBe('main');
    for (const [id, role] of [['group', 'group'], ['thread', 'thread'], ['delegation', 'delegation'], ['history', 'history'],
      ['routine', 'routine'], ['second-routine', 'routine']]) {
      db.prepare(`INSERT INTO sessions SELECT ?, title, title_source, working_dir, project_dir, workspace_kind, model, effort, permission_mode, status,
        scheduled_model_baseline, sdk_session_id, total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode,
        plan_mode_enabled, cleared_at, pinned_at, snoozed_until, snoozed_at, archived_at, user_send_at, agent_kind, orca_role, parent_session_id, forked_at_message_id,
        worktree_path, extra_dirs, remote_host_id, provider_id, agent_device_id, source, created_at, updated_at FROM sessions WHERE id = 'main'`).run(id);
      db.prepare('INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES (?, ?, ?, 1, ?, 1, ?)')
        .run(id, 'bot-1', id, role, role === 'history' ? 1 : null);
    }
    const mode = (id: string) => db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(id);
    for (const next of ['bypassPermissions', 'auto', 'ask']) {
      tx(db, { name: 'bots.persistSessionPermission', args: { sessionId: 'main', mode: next } });
      expect(['main', 'feishu', 'group', 'thread', 'routine', 'second-routine'].map(mode)).toEqual(Array(6).fill(next));
      expect(['delegation', 'history'].map(mode)).toEqual(['ask', 'ask']);
    }
    tx(db, { name: 'bots.persistSessionPermission', args: { sessionId: 'main', mode: 'bypassPermissions' } });
    tx(db, { name: 'bots.createChannelLane', args: { botId: 'bot-1', routeKey: 'im:feishu:g:2', session: session('new') } });
    expect(mode('new')).toBe('bypassPermissions');
    db.prepare("UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = 'bot-1'").run(JSON.stringify({ permissions: 'ask' }));
    expect(tx(db, { name: 'bots.reconcileLanePermission', args: { sessionId: 'feishu' } }))
      .toMatchObject({ mode: 'bypassPermissions', canonicalSessionId: 'main' });
    expect(['main', 'feishu', 'group', 'thread', 'new', 'routine', 'second-routine'].map(mode))
      .toEqual(Array(7).fill('bypassPermissions'));
    expect(JSON.parse(db.prepare('SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = ?').pluck().get('bot-1') as string).permissions)
      .toBe('trusted');
    db.prepare("UPDATE sessions SET permission_mode = 'ask' WHERE id = 'main'").run();
    expect(tx(db, { name: 'bots.reconcileLanePermission', args: { sessionId: 'main' } }))
      .toMatchObject({ mode: 'ask', canonicalSessionId: 'main' });
    expect(['main', 'feishu', 'group', 'thread', 'new', 'routine', 'second-routine'].map(mode)).toEqual(Array(7).fill('ask'));
    expect(['delegation', 'history'].map(mode)).toEqual(['ask', 'ask']);
    db.prepare("UPDATE sessions SET permission_mode = 'bypassPermissions' WHERE id = 'routine'").run();
    expect(tx(db, { name: 'bots.reconcileLanePermission', args: { sessionId: 'routine' } })).toMatchObject({ mode: 'ask', changed: true });
    expect(mode('routine')).toBe('ask');
    expect(tx(db, { name: 'bots.reconcileLanePermission', args: { sessionId: 'history' } })).toMatchObject({ mode: null });
    expect(db.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(9);
  });

  it('removes only proven-undispatched empty single-run V1 routine tasks from teammate history, once', () => {
    db.exec(`
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        rewind_at INTEGER);
      CREATE TABLE schedule_runs (id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL);
      -- A polymorphic reference: no foreign key, and a column name that says nothing about tasks.
      CREATE TABLE media_refs (id TEXT PRIMARY KEY, ref_kind TEXT NOT NULL, ref_id TEXT NOT NULL);
      CREATE VIRTUAL TABLE messages_fts USING fts5(content);
    `);
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{}', now: 1,
    } });
    tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      session: { id: 'main', title: 'Hermes', workingDir: '/tmp/fixture', workspaceKind: 'dialogue', model: 'm',
        effort: 'high', permissionMode: 'ask', agentKind: 'codex', extraDirs: '[]', source: 'bot', createdAt: 1, updatedAt: 1 },
      now: 1,
    } });
    const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const rows: Array<[id: string, role: string, routeKey: string | null, status: string]> = [
      ['empty-fresh', 'history', `routine:r1:${uuid}`, 'archived'],
      ['empty-persistent', 'history', 'routine:r2', 'archived'],
      ['empty-unproven', 'history', `routine:r1:${uuid.replace('0f', '6f')}`, 'archived'],
      ['with-message', 'history', `routine:r1:${uuid.replace('0f', '1f')}`, 'archived'],
      ['with-rewound', 'history', `routine:r1:${uuid.replace('0f', '2f')}`, 'archived'],
      ['with-run', 'history', `routine:r1:${uuid.replace('0f', '3f')}`, 'archived'],
      ['with-media', 'history', `routine:r1:${uuid.replace('0f', '5f')}`, 'archived'],
      ['old-canonical', 'history', null, 'archived'],
      ['delegated', 'history', 'delegation:d1', 'archived'],
      ['restored', 'history', `routine:r1:${uuid.replace('0f', '4f')}`, 'active'],
      ['routine-lane', 'routine', 'routine:r3', 'archived'],
    ];
    for (const [id, role, routeKey, status] of rows) {
      db.prepare(`INSERT INTO sessions SELECT ?, title, title_source, working_dir, project_dir, workspace_kind, model, effort, permission_mode, ?,
        scheduled_model_baseline, sdk_session_id, total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode,
        plan_mode_enabled, cleared_at, pinned_at, snoozed_until, snoozed_at, archived_at, user_send_at, agent_kind, orca_role, parent_session_id, forked_at_message_id,
        worktree_path, extra_dirs, remote_host_id, provider_id, agent_device_id, source, created_at, updated_at FROM sessions WHERE id = 'main'`).run(id, status);
      db.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, route_key, created_at, archived_at)
        VALUES (?, 'bot-1', ?, 1, ?, ?, 1, ?)`).run(id, id, role, routeKey, role === 'history' ? 2 : null);
    }
    db.prepare("INSERT INTO messages (id, session_id, rewind_at) VALUES ('m1', 'with-message', NULL), ('m2', 'with-rewound', 5)").run();
    db.prepare("INSERT INTO schedule_runs (id, session_id) VALUES ('run-1', 'with-run')").run();
    db.prepare("INSERT INTO media_refs (id, ref_kind, ref_id) VALUES ('ref-1', 'session-attachment', 'with-media')").run();
    const remaining = () => db.prepare('SELECT id FROM sessions ORDER BY id').pluck().all();
    const kept = ['delegated', 'empty-persistent', 'empty-unproven', 'main', 'old-canonical', 'restored', 'routine-lane',
      'with-media', 'with-message', 'with-rewound', 'with-run'];
    const args = { neverDispatchedSessionIds: rows.map(([id]) => id).filter((id) => id !== 'empty-unproven') };

    expect(tx(db, { name: 'bots.pruneEmptyLegacyRoutineHistory', args })).toEqual({ removed: 1, botIds: ['bot-1'] });
    expect(remaining()).toEqual(kept);
    expect(db.prepare("SELECT COUNT(*) FROM bot_session_links WHERE session_id = 'empty-fresh'").pluck().get()).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM messages').pluck().get()).toBe(2);
    expect(tx(db, { name: 'bots.pruneEmptyLegacyRoutineHistory', args })).toEqual({ removed: 0, botIds: [] });
    expect(remaining()).toEqual(kept);
  });

  it('does not insert a losing canonical CAS session', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{}', now: 1,
    } });
    const result = tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'bot-1', expectedCanonicalSessionId: 'stale', expectedProfileVersion: 1,
      session: {
        id: 'loser', title: 'Hermes', workingDir: '/tmp/loser', workspaceKind: 'dialogue',
        model: 'claude-sonnet-4-6', effort: 'high', permissionMode: 'ask', agentKind: 'cc',
        remoteHostId: null, providerId: null, extraDirs: '[]', source: 'bot', createdAt: 2, updatedAt: 2,
      }, now: 2,
    } });
    expect(result).toEqual({ created: false, canonicalSessionId: null, archivedCanonicalSessionId: null });
    expect(db.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(0);
  });

  it('never escalates :policy:ro above ask or :policy:auto above auto during permission propagation', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Ask Cindy', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{"permissions":"trusted"}', now: 1,
    } });
    const session = (id: string, permissionMode = 'bypassPermissions') => ({
      id, title: id, workingDir: '/tmp/fixture', workspaceKind: 'dialogue',
      model: 'm', effort: 'high', permissionMode, agentKind: 'codex', extraDirs: '[]', source: 'bot', createdAt: 1, updatedAt: 1,
    });
    tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'bot-1', expectedCanonicalSessionId: null, expectedProfileVersion: 1, session: session('main', 'bypassPermissions'), now: 1,
    } });
    const addLane = (id: string, routeKey: string, permissionMode: string) => {
      db.prepare(`INSERT INTO sessions SELECT ?, title, title_source, working_dir, project_dir, workspace_kind, model, effort, ?, status,
        scheduled_model_baseline, sdk_session_id, total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode,
        plan_mode_enabled, cleared_at, pinned_at, snoozed_until, snoozed_at, archived_at, user_send_at, agent_kind, orca_role, parent_session_id, forked_at_message_id,
        worktree_path, extra_dirs, remote_host_id, provider_id, agent_device_id, source, created_at, updated_at FROM sessions WHERE id = 'main'`).run(id, permissionMode);
      db.prepare('INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, route_key, created_at) VALUES (?, ?, ?, 1, ?, ?, 1)')
        .run(id, 'bot-1', id, 'group', routeKey);
    };
    addLane('ro-lane', 'group:g1:access:tools:2:policy:ro', 'ask');
    addLane('auto-lane', 'group:g1:access:tools:2:policy:auto', 'auto');
    addLane('full-lane', 'group:g1:access:tools:2:policy:full', 'bypassPermissions');

    const mode = (id: string) => db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(id);

    tx(db, { name: 'bots.persistSessionPermission', args: { sessionId: 'main', mode: 'bypassPermissions' } });
    expect(mode('main')).toBe('bypassPermissions');
    expect(mode('ro-lane')).toBe('ask');
    expect(mode('auto-lane')).toBe('auto');
    expect(mode('full-lane')).toBe('bypassPermissions');

    db.prepare("UPDATE sessions SET permission_mode = 'bypassPermissions' WHERE id IN ('ro-lane', 'auto-lane')").run();
    tx(db, { name: 'bots.reconcileLanePermission', args: { sessionId: 'ro-lane' } });
    expect(mode('main')).toBe('bypassPermissions');
    expect(mode('ro-lane')).toBe('ask');
    expect(mode('auto-lane')).toBe('auto');
    expect(mode('full-lane')).toBe('bypassPermissions');

    tx(db, { name: 'bots.persistSessionPermission', args: { sessionId: 'main', mode: 'ask' } });
    expect(['main', 'ro-lane', 'auto-lane', 'full-lane'].map(mode)).toEqual(['ask', 'ask', 'ask', 'ask']);
  });

  it('treats the canonical link as authority and repairs only the compatibility mirror', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{}', now: 1,
    } });
    db.prepare(`INSERT INTO sessions
      (id, title, workspace_kind, model, effort, permission_mode, status, total_token_usage,
       total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled, agent_kind,
       extra_dirs, source, created_at, updated_at)
      VALUES ('canonical', 'Hermes', 'dialogue', 'claude-sonnet-4-6', 'high', 'ask', 'active',
       0, 0, 0, 0, 0, 0, 'cc', '[]', 'bot', 2, 2)`).run();
    db.prepare(`INSERT INTO bot_session_links
      (id, bot_id, session_id, profile_version, role, created_at)
      VALUES ('link-canonical', 'bot-1', 'canonical', 1, 'canonical', 2)`).run();
    db.prepare(`INSERT INTO sessions
      (id, title, workspace_kind, model, effort, permission_mode, status, total_token_usage,
       total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled, agent_kind,
       extra_dirs, source, created_at, updated_at)
      VALUES ('stale', 'Old', 'dialogue', 'claude-sonnet-4-6', 'high', 'ask', 'archived',
       0, 0, 0, 0, 0, 0, 'cc', '[]', 'bot', 2, 2)`).run();
    db.prepare("UPDATE bot_profiles SET canonical_session_id = 'stale' WHERE id = 'bot-1'").run();

    expect(tx(db, { name: 'bots.reconcileCanonicalLink', args: { botId: 'bot-1', now: 3 } }))
      .toEqual({ status: 'repaired-mirror', canonicalSessionId: 'canonical' });
    expect(db.prepare('SELECT canonical_session_id FROM bot_profiles WHERE id = ?').pluck().get('bot-1'))
      .toBe('canonical');
    expect(tx(db, { name: 'bots.reconcileCanonicalLink', args: { botId: 'bot-1', now: 4 } }))
      .toEqual({ status: 'unchanged', canonicalSessionId: 'canonical' });
  });

  it('migrates a valid legacy pointer into the canonical link exactly once', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{}', now: 1,
    } });
    db.prepare(`INSERT INTO sessions
      (id, title, workspace_kind, model, effort, permission_mode, status, total_token_usage,
       total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled, agent_kind,
       extra_dirs, source, created_at, updated_at)
      VALUES ('legacy', 'Hermes', 'dialogue', 'claude-sonnet-4-6', 'high', 'ask', 'active',
       0, 0, 0, 0, 0, 0, 'cc', '[]', 'bot', 2, 2)`).run();
    db.prepare("UPDATE bot_profiles SET canonical_session_id = 'legacy' WHERE id = 'bot-1'").run();

    expect(tx(db, { name: 'bots.reconcileCanonicalLink', args: { botId: 'bot-1', now: 3 } }))
      .toEqual({ status: 'migrated', canonicalSessionId: 'legacy' });
    expect(db.prepare("SELECT role, session_id FROM bot_session_links WHERE bot_id = 'bot-1'").get())
      .toEqual({ role: 'canonical', session_id: 'legacy' });
    expect(tx(db, { name: 'bots.reconcileCanonicalLink', args: { botId: 'bot-1', now: 4 } }))
      .toEqual({ status: 'unchanged', canonicalSessionId: 'legacy' });
    expect(db.prepare("SELECT COUNT(*) FROM bot_session_links WHERE bot_id = 'bot-1'").pluck().get())
      .toBe(1);
  });

  it('restores an archived canonical session only while its active bot still owns the canonical link', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{}', now: 1,
    } });
    db.prepare(`INSERT INTO sessions
      (id, title, workspace_kind, model, effort, permission_mode, status, total_token_usage,
       total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled, agent_kind,
       extra_dirs, source, created_at, updated_at, archived_at)
      VALUES ('canonical', 'Hermes', 'dialogue', 'claude-sonnet-4-6', 'high', 'ask', 'archived',
       0, 0, 0, 0, 0, 0, 'cc', '[]', 'bot', 2, 2, 2)`).run();
    db.prepare(`INSERT INTO bot_session_links
      (id, bot_id, session_id, profile_version, role, created_at)
      VALUES ('link-canonical', 'bot-1', 'canonical', 1, 'canonical', 2)`).run();
    db.prepare("UPDATE bot_profiles SET canonical_session_id = 'canonical' WHERE id = 'bot-1'").run();

    expect(tx(db, { name: 'bots.reconcileCanonicalLink', args: { botId: 'bot-1', now: 3 } }))
      .toEqual({ status: 'unchanged', canonicalSessionId: 'canonical' });
    expect(db.prepare('SELECT status, archived_at FROM sessions WHERE id = ?').get('canonical'))
      .toEqual({ status: 'active', archived_at: null });
    expect(db.prepare("SELECT COUNT(*) FROM bot_session_links WHERE role = 'canonical'").pluck().get())
      .toBe(1);
    expect(tx(db, { name: 'bots.reconcileCanonicalLink', args: { botId: 'bot-1', now: 4 } }))
      .toEqual({ status: 'unchanged', canonicalSessionId: 'canonical' });

    db.prepare("UPDATE sessions SET status = 'archived', archived_at = 5 WHERE id = 'canonical'").run();
    db.prepare("UPDATE bot_profiles SET status = 'paused' WHERE id = 'bot-1'").run();
    expect(tx(db, { name: 'bots.reconcileCanonicalLink', args: { botId: 'bot-1', now: 6 } }))
      .toEqual({ status: 'unchanged', canonicalSessionId: 'canonical' });
    expect(db.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get('canonical')).toBe('archived');

    db.prepare("UPDATE bot_profiles SET status = 'active' WHERE id = 'bot-1'").run();
    db.prepare('UPDATE bot_session_links SET archived_at = 7 WHERE session_id = ?').run('canonical');
    expect(tx(db, { name: 'bots.reconcileCanonicalLink', args: { botId: 'bot-1', now: 8 } }))
      .toEqual({ status: 'unchanged', canonicalSessionId: 'canonical' });
    expect(db.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get('canonical')).toBe('archived');

    db.prepare('UPDATE bot_session_links SET archived_at = NULL WHERE session_id = ?').run('canonical');
    expect(tx(db, { name: 'bots.reconcileCanonicalLink', args: { botId: 'bot-1', now: 9, restoreArchived: false } }))
      .toEqual({ status: 'unchanged', canonicalSessionId: 'canonical' });
    expect(db.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get('canonical')).toBe('archived');
  });

  it('fails closed when the legacy pointer is missing or points at an existing non-canonical link', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'bot-1', displayName: 'Hermes', description: '', avatar: '🤖', avatarColor: 'violet',
      identitySource: 'identity', capabilitiesJson: '{}', now: 1,
    } });
    db.prepare(`INSERT INTO sessions
      (id, title, workspace_kind, model, effort, permission_mode, status, total_token_usage,
       total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled, agent_kind,
       extra_dirs, source, created_at, updated_at)
      VALUES ('gone', 'Gone', 'dialogue', 'claude-sonnet-4-6', 'high', 'ask', 'deleted',
       0, 0, 0, 0, 0, 0, 'cc', '[]', 'bot', 2, 2)`).run();
    db.prepare("UPDATE bot_profiles SET canonical_session_id = 'gone' WHERE id = 'bot-1'").run();
    expect(tx(db, { name: 'bots.reconcileCanonicalLink', args: { botId: 'bot-1', now: 2 } }))
      .toEqual({ status: 'missing-session', canonicalSessionId: null });
    expect(db.prepare("SELECT COUNT(*) FROM bot_session_links WHERE bot_id = 'bot-1'").pluck().get())
      .toBe(0);

    db.prepare(`INSERT INTO sessions
      (id, title, workspace_kind, model, effort, permission_mode, status, total_token_usage,
       total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled, agent_kind,
       extra_dirs, source, created_at, updated_at)
      VALUES ('route-session', 'Hermes', 'dialogue', 'claude-sonnet-4-6', 'high', 'ask', 'active',
       0, 0, 0, 0, 0, 0, 'cc', '[]', 'bot', 3, 3)`).run();
    db.prepare("UPDATE bot_profiles SET canonical_session_id = 'route-session' WHERE id = 'bot-1'").run();
    db.prepare(`INSERT INTO bot_session_links
      (id, bot_id, session_id, profile_version, role, created_at)
      VALUES ('link-route', 'bot-1', 'route-session', 1, 'route', 3)`).run();
    expect(tx(db, { name: 'bots.reconcileCanonicalLink', args: { botId: 'bot-1', now: 4 } }))
      .toEqual({ status: 'conflict', canonicalSessionId: null });
    expect(db.prepare("SELECT role FROM bot_session_links WHERE bot_id = 'bot-1'").pluck().get())
      .toBe('route');
  });
  it('renames the canonical chat together with the buddy', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'renamed-bot', displayName: 'Old Name', description: '', avatar: '', avatarColor: 'blue',
      identitySource: 'identity', capabilitiesJson: JSON.stringify({ modelChain: [] }), now: 1,
    } });
    tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'renamed-bot', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      session: { id: 'renamed-session', title: 'Old Name', workingDir: '/tmp/renamed-session',
        workspaceKind: 'dialogue', model: 'temporary', effort: 'high', permissionMode: 'ask',
        agentKind: 'codex', remoteHostId: null, providerId: null, extraDirs: '[]',
        source: 'bot', createdAt: 2, updatedAt: 2 }, now: 2,
    } });
    tx(db, { name: 'bots.updateProfile', args: {
      id: 'renamed-bot', expectedCurrentVersion: 1, now: 3,
      displayName: 'New Name', profileContentChanged: false,
    } });
    expect(db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('renamed-session'))
      .toBe('New Name');
  });

  it('updates scheduled_model_baseline permissionMode without corrupting a temporary plugin row', () => {
    const baseline = JSON.stringify({
      scopeId: 'scope-1',
      agentKind: 'claude-code',
      agentDeviceId: null,
      model: 'claude-sonnet-4-6',
      providerId: null,
      effort: 'high',
      fastMode: false,
      permissionMode: 'acceptEdits',
    });
    db.prepare(`INSERT INTO sessions
      (id, title, workspace_kind, model, effort, permission_mode, status, scheduled_model_baseline,
       total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled,
       agent_kind, extra_dirs, source, created_at, updated_at)
      VALUES ('temp-acp', 'Task', 'dialogue', 'gemini-4', '', 'default', 'active', ?,
       0, 0, 0, 0, 0, 0, 'acp', '[]', 'desktop', 1, 1)`).run(baseline);

    expect(tx(db, { name: 'bots.persistSessionPermission', args: { sessionId: 'temp-acp', mode: 'bypassPermissions' } }))
      .toEqual({ updated: true });
    const row = db.prepare('SELECT permission_mode, scheduled_model_baseline FROM sessions WHERE id = ?')
      .get('temp-acp') as { permission_mode: string; scheduled_model_baseline: string };
    expect(row.permission_mode).toBe('default');
    expect(JSON.parse(row.scheduled_model_baseline)).toMatchObject({
      agentKind: 'claude-code',
      permissionMode: 'bypassPermissions',
    });

    db.prepare(`INSERT INTO sessions
      (id, title, workspace_kind, model, effort, permission_mode, status, scheduled_model_baseline,
       total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled,
       agent_kind, extra_dirs, source, created_at, updated_at)
      VALUES ('temp-codex', 'Task 2', 'dialogue', 'gpt-5.4', 'high', 'acceptEdits', 'active', ?,
       0, 0, 0, 0, 0, 0, 'codex', '[]', 'desktop', 1, 1)`).run(baseline);
    expect(tx(db, { name: 'bots.persistSessionPermission', args: { sessionId: 'temp-codex', mode: 'ask' } }))
      .toEqual({ updated: true });
    const builtinRow = db.prepare('SELECT permission_mode, scheduled_model_baseline FROM sessions WHERE id = ?')
      .get('temp-codex') as { permission_mode: string; scheduled_model_baseline: string };
    expect(builtinRow.permission_mode).toBe('ask');
    expect(JSON.parse(builtinRow.scheduled_model_baseline)).toMatchObject({
      agentKind: 'claude-code',
      permissionMode: 'ask',
    });
  });

  it('never replaces an active canonical session via bots.replaceCanonicalSession', () => {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'rotate-bot', displayName: 'Rotate Bot', description: '', avatar: '', avatarColor: 'blue',
      identitySource: 'identity', capabilitiesJson: JSON.stringify({ modelChain: [] }), now: 1,
    } });
    const first = tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'rotate-bot', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      session: { id: 'rotate-session-1', title: 'Rotate Bot', workingDir: '/tmp/rotate-1',
        workspaceKind: 'dialogue', model: 'temporary', effort: 'high', permissionMode: 'ask',
        agentKind: 'codex', remoteHostId: null, providerId: null, extraDirs: '[]',
        source: 'bot', createdAt: 2, updatedAt: 2 }, now: 2,
    } });
    expect(first).toEqual({ created: true, canonicalSessionId: 'rotate-session-1', archivedCanonicalSessionId: null });

    const skipped = tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'rotate-bot', expectedCanonicalSessionId: 'rotate-session-1', expectedProfileVersion: 1,
      session: { id: 'rotate-session-ignored', title: 'Rotate Bot', workingDir: '/tmp/rotate-ignored',
        workspaceKind: 'dialogue', model: 'temporary', effort: 'high', permissionMode: 'ask',
        agentKind: 'codex', remoteHostId: null, providerId: null, extraDirs: '[]',
        source: 'bot', createdAt: 3, updatedAt: 3 }, now: 3,
    } });
    expect(skipped).toEqual({ created: false, canonicalSessionId: 'rotate-session-1', archivedCanonicalSessionId: null });
    expect(db.prepare('SELECT canonical_session_id FROM bot_profiles WHERE id = ?').pluck().get('rotate-bot'))
      .toBe('rotate-session-1');
    expect(db.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get('rotate-session-1'))
      .toBe('active');
  });

  function seedLegacyRotation() {
    db.exec(`
      ALTER TABLE sessions ADD COLUMN writable_dirs TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE sessions ADD COLUMN notifications_muted INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN used_project_context INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN created_by_session TEXT;
      ALTER TABLE sessions ADD COLUMN last_activity_at INTEGER;
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        target_session_id TEXT,
        skip_log_session_id TEXT,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE im_bindings (
        channel TEXT NOT NULL,
        bot_context_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        scope_key TEXT NOT NULL DEFAULT '',
        target_session_id TEXT NOT NULL,
        attached_at INTEGER NOT NULL,
        PRIMARY KEY (channel, bot_context_id, user_id, scope_key)
      );
      CREATE TABLE bot_delegations (
        id TEXT PRIMARY KEY,
        requesting_bot_id TEXT NOT NULL,
        target_bot_id TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        child_session_id TEXT,
        status TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        client_id TEXT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        rewind_at INTEGER
      );
      CREATE UNIQUE INDEX uniq_messages_session_client ON messages (session_id, client_id);
    `);

    tx(db, { name: 'bots.createProfile', args: {
      id: 'mig-bot', displayName: 'Mig Bot', description: '', avatar: '', avatarColor: 'blue',
      identitySource: 'identity', capabilitiesJson: '{}', now: 1,
    } });
    tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'mig-bot', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      session: { id: 'mig-s1', title: 'Mig Bot', workingDir: '/tmp/mig',
        workspaceKind: 'dialogue', model: 'gemini-4', effort: '', permissionMode: 'auto',
        agentKind: 'acp', remoteHostId: null, providerId: 'acp-1', extraDirs: '[]',
        source: 'bot', createdAt: 2, updatedAt: 2 }, now: 2,
    } });

    db.prepare(`INSERT INTO sessions
      (id, title, workspace_kind, model, effort, permission_mode, status, sdk_session_id,
       total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled,
       agent_kind, extra_dirs, writable_dirs, notifications_muted, pinned_at, snoozed_until, snoozed_at,
       used_project_context, source, last_activity_at, created_at, updated_at)
      VALUES ('mig-s2', 'Mig Bot', 'dialogue', 'gemini-4', '', 'auto', 'active', 'sdk-new',
       0, 0, 1200, 0, 0, 1, 'acp', '["/data/extra"]', '["/data/write"]', 1, 99, 500, 10,
       1, 'bot', 30, 10, 10)`).run();
    db.prepare("UPDATE sessions SET status = 'archived', sdk_session_id = 'sdk-old', context_tokens = 50000, last_activity_at = 9 WHERE id = 'mig-s1'").run();
    db.prepare("UPDATE bot_session_links SET role = 'history', archived_at = 10 WHERE bot_id = 'mig-bot' AND session_id = 'mig-s1'").run();
    db.prepare("INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at) VALUES ('mig-bot:mig-s2', 'mig-bot', 'mig-s2', 1, 'canonical', 10)").run();
    db.prepare("UPDATE bot_profiles SET canonical_session_id = 'mig-s2' WHERE id = 'mig-bot'").run();
    db.prepare(`INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at)
      VALUES ('mig-bot:canonical-rotated:mig-s2', 'mig-bot', 'mig-s2', 'canonical-rotated', ?, 10)`).run(
      JSON.stringify({ previousCanonicalSessionId: 'mig-s1', profileVersion: 1 }),
    );
    return (transientSessionIds = ['mig-s2']) => tx(db, { name: 'bots.restoreRotatedCanonicalSession', args: {
      botId: 'mig-bot', currentCanonicalSessionId: 'mig-s2', targetCanonicalSessionId: 'mig-s1',
      transientSessionIds, now: 30,
    } });
  }

  it.each([
    ['ask', 'auto'],
    ['bypassPermissions', 'ask'],
    ['ask', 'bypassPermissions'],
    ['auto', 'plan'],
    ['auto', 'default'],
    ['ask', 'acceptEdits'],
  ])('restores the current permission change from %s to %s without reviving the archived mode', (previous, current) => {
    const restore = seedLegacyRotation();
    db.prepare("UPDATE sessions SET permission_mode = ? WHERE id = 'mig-s1'").run(previous);
    tx(db, { name: 'bots.updateProfile', args: {
      id: 'mig-bot', expectedCurrentVersion: 1, identitySource: 'updated', profileContentChanged: true,
      capabilitiesJson: '{}', now: 20,
    } });
    tx(db, { name: 'bots.persistSessionPermission', args: { sessionId: 'mig-s2', mode: current } });
    const readCanonical = () => db.prepare(`SELECT l.session_id, l.profile_version, s.permission_mode
      FROM bot_session_links l JOIN sessions s ON s.id = l.session_id
      WHERE l.bot_id = 'mig-bot' AND l.role = 'canonical' AND l.archived_at IS NULL`).all();
    expect(readCanonical()).toEqual([{ session_id: 'mig-s2', profile_version: 2, permission_mode: current }]);
    expect(restore()).toMatchObject({
      restored: true, canonicalSessionId: 'mig-s1', restoredPatch: { permissionMode: current },
    });
    expect(restore()).toMatchObject({ restored: false, canonicalSessionId: 'mig-s1' });
    expect(readCanonical()).toEqual([{ session_id: 'mig-s1', profile_version: 2, permission_mode: current }]);
  });

  function seedOtherBot() {
    tx(db, { name: 'bots.createProfile', args: {
      id: 'other', displayName: 'Other', description: '', avatar: '', avatarColor: 'red',
      identitySource: 'identity', capabilitiesJson: '{}', now: 15,
    } });
  }

  it.each([
    "UPDATE sessions SET source = 'user' WHERE id = 'mig-s2'",
    "UPDATE sessions SET status = 'deleted' WHERE id = 'mig-s2'",
    "UPDATE sessions SET permission_mode = 'invalid' WHERE id = 'mig-s2'",
    "UPDATE bot_session_links SET archived_at = 20 WHERE session_id = 'mig-s2'",
    "UPDATE bot_session_links SET profile_version = 9 WHERE session_id = 'mig-s2'",
    "UPDATE bot_profiles SET current_version = 2 WHERE id = 'mig-bot'",
    "DELETE FROM bot_profile_versions WHERE bot_id = 'mig-bot'",
    "UPDATE bot_profiles SET canonical_session_id = NULL WHERE id = 'mig-bot'",
    "UPDATE bot_session_links SET bot_id = 'other' WHERE session_id = 'mig-s2'",
    "UPDATE bot_session_links SET bot_id = 'other' WHERE session_id = 'mig-s1'",
  ])('leaves archived permissions untouched for an invalid canonical source (%s)', invalidate => {
    const restore = seedLegacyRotation();
    seedOtherBot();
    db.prepare("UPDATE sessions SET permission_mode = 'ask' WHERE id = 'mig-s1'").run();
    db.exec(invalidate);
    expect(restore()).toMatchObject({ restored: false });
    expect(db.prepare("SELECT status, permission_mode, pinned_at FROM sessions WHERE id = 'mig-s1'").get())
      .toEqual({ status: 'archived', permission_mode: 'ask', pinned_at: null });
  });

  it('does not merge a foreign intermediate session even when both endpoints belong to the bot', () => {
    const restore = seedLegacyRotation();
    seedOtherBot();
    db.exec(`INSERT INTO sessions
      (id, title, workspace_kind, model, effort, permission_mode, status, total_token_usage, total_cost_usd,
       context_tokens, context_window, fast_mode, plan_mode_enabled, agent_kind, extra_dirs, source, created_at, updated_at)
      VALUES ('foreign-session', 'Other', 'dialogue', 'other', '', 'ask', 'archived',
        0, 0, 0, 0, 0, 0, 'pi', '[]', 'bot', 1, 2);
      INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at)
      VALUES ('foreign', 'other', 'foreign-session', 1, 'history', 1, 2)`);
    expect(restore(['foreign-session', 'mig-s2'])).toMatchObject({ restored: false });
    expect(db.prepare("SELECT status FROM sessions WHERE id = 'foreign-session'").pluck().get()).toBe('archived');
    expect(db.prepare("SELECT pinned_at FROM sessions WHERE id = 'mig-s2'").pluck().get()).toBe(99);
  });

  it('rolls back the permission, link version and retiring session if restore fails at the final event', () => {
    const restore = seedLegacyRotation();
    tx(db, { name: 'bots.updateProfile', args: {
      id: 'mig-bot', expectedCurrentVersion: 1, canonicalPermissionMode: 'ask', now: 20,
    } });
    db.exec(`CREATE TRIGGER reject_restore BEFORE INSERT ON bot_lifecycle_events
      WHEN NEW.event_type = 'canonical-rotation-reverted' BEGIN SELECT RAISE(ABORT, 'restore rejected'); END`);
    expect(restore).toThrow('restore rejected');
    expect(db.prepare(`SELECT s.id, s.status, s.permission_mode, l.role, l.profile_version
      FROM sessions s JOIN bot_session_links l ON s.id = l.session_id ORDER BY s.id`).all()).toEqual([
      { id: 'mig-s1', status: 'archived', permission_mode: 'auto', role: 'history', profile_version: 1 },
      { id: 'mig-s2', status: 'active', permission_mode: 'ask', role: 'canonical', profile_version: 2 },
    ]);
    expect(db.prepare('SELECT canonical_session_id FROM bot_profiles').pluck().get()).toBe('mig-s2');
  });

  it('restores a legacy rotated canonical session with all messages, preferences, and references intact', () => {
    seedLegacyRotation();

    db.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
      VALUES ('m-old-1', 'c-1', 'mig-s1', 'user', 'original question', 5, NULL),
             ('m-old-2', 'c-2', 'mig-s1', 'assistant', 'original answer', 6, NULL),
             ('m-rebuild-transient', 'c-rebuild-old', 'mig-s2', 'context_rebuild', '{}', 10, 10),
             ('m-new-1', 'c-1', 'mig-s2', 'user', 'where did my history go?', 20, NULL),
             ('m-new-2', 'c-new-2', 'mig-s2', 'assistant', 'checking now', 25, NULL)`).run();

    db.prepare(`INSERT INTO schedules (id, name, target_session_id, skip_log_session_id, status, updated_at)
      VALUES ('sched-active', 'Active Cron', 'mig-s2', 'mig-s2', 'active', 10),
             ('sched-paused', 'Paused Cron', 'mig-s2', NULL, 'paused', 10),
             ('sched-expired', 'Expired Cron', 'mig-s2', 'mig-s2', 'expired', 10)`).run();

    db.prepare(`INSERT INTO im_bindings (channel, bot_context_id, user_id, scope_key, target_session_id, attached_at)
      VALUES ('feishu', 'app-1', 'ou_1', '', 'mig-s2', 10)`).run();

    db.prepare(`INSERT INTO bot_delegations (id, requesting_bot_id, target_bot_id, parent_session_id, child_session_id, status)
      VALUES ('del-run', 'mig-bot', 'helper-bot', 'mig-s2', 'child-1', 'running'),
             ('del-done', 'mig-bot', 'helper-bot', 'mig-s2', 'child-2', 'completed')`).run();

    const childOrigin = JSON.stringify({ kind: 'session', sessionId: 'mig-s2', botId: 'mig-bot', title: 'Mig Bot' });
    const otherBotOrigin = JSON.stringify({ kind: 'session', sessionId: 'mig-s2', botId: 'other-bot', title: 'Other' });
    db.prepare(`INSERT INTO sessions
      (id, title, workspace_kind, model, effort, permission_mode, status,
       total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled,
       agent_kind, extra_dirs, source, created_by_session, created_at, updated_at)
      VALUES ('child-1', 'Child 1', 'dialogue', 'gemini-4', '', 'auto', 'active', 0, 0, 0, 0, 0, 0, 'acp', '[]', 'desktop', ?, 12, 12),
             ('child-other', 'Child Other', 'dialogue', 'gemini-4', '', 'auto', 'active', 0, 0, 0, 0, 0, 0, 'acp', '[]', 'desktop', ?, 12, 12)`).run(
      childOrigin,
      otherBotOrigin,
    );

    const markerContent = JSON.stringify({
      handoff: 'restored carry-over context',
      handoffCoverage: 'condensed',
      consumed: false,
      reason: 'canonical-rotation',
      sourceUserClientId: 'c-1',
    });
    const restored = tx(db, { name: 'bots.restoreRotatedCanonicalSession', args: {
      botId: 'mig-bot',
      currentCanonicalSessionId: 'mig-s2',
      targetCanonicalSessionId: 'mig-s1',
      transientSessionIds: ['mig-s2'],
      handoffMarker: { id: 'marker-restore', clientId: 'context-rebuild:restore:1', content: markerContent },
      now: 40,
    } });

    expect(restored).toMatchObject({
      restored: true,
      canonicalSessionId: 'mig-s1',
      restoredPatch: { permissionMode: 'auto' },
      restoredMessageCount: 2,
      updatedAt: 40,
      clearedAt: null,
      retargetedScheduleIds: ['sched-active', 'sched-paused'],
      retargetedImBindings: 1,
      retargetedDelegations: 2,
    });

    expect(db.prepare('SELECT canonical_session_id FROM bot_profiles WHERE id = ?').pluck().get('mig-bot'))
      .toBe('mig-s1');
    expect(db.prepare(`SELECT status, sdk_session_id, context_tokens, working_dir, extra_dirs, writable_dirs,
      notifications_muted, pinned_at, snoozed_until, snoozed_at, plan_mode_enabled, used_project_context, last_activity_at
      FROM sessions WHERE id = 'mig-s1'`).get()).toEqual({
      status: 'active',
      sdk_session_id: null,
      context_tokens: 0,
      working_dir: '/tmp/mig',
      extra_dirs: '["/data/extra"]',
      writable_dirs: '["/data/write"]',
      notifications_muted: 1,
      pinned_at: 99,
      snoozed_until: 500,
      snoozed_at: 10,
      plan_mode_enabled: 1,
      used_project_context: 1,
      last_activity_at: 30,
    });
    expect(db.prepare("SELECT status, pinned_at FROM sessions WHERE id = 'mig-s2'").get()).toEqual({
      status: 'deleted',
      pinned_at: null,
    });
    expect(db.prepare("SELECT session_id, role, archived_at FROM bot_session_links WHERE bot_id = 'mig-bot'").all()).toEqual([
      { session_id: 'mig-s1', role: 'canonical', archived_at: null },
    ]);
    expect(db.prepare("SELECT id, role, content FROM messages WHERE session_id = 'mig-s1' ORDER BY created_at ASC").all()).toEqual([
      { id: 'm-old-1', role: 'user', content: 'original question' },
      { id: 'm-old-2', role: 'assistant', content: 'original answer' },
      { id: 'm-new-1', role: 'user', content: 'where did my history go?' },
      { id: 'm-new-2', role: 'assistant', content: 'checking now' },
      { id: 'marker-restore', role: 'context_rebuild', content: markerContent },
    ]);
    expect(db.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 'mig-s2'").pluck().get()).toBe(0);
    expect(db.prepare('SELECT id, target_session_id, skip_log_session_id FROM schedules ORDER BY id').all()).toEqual([
      { id: 'sched-active', target_session_id: 'mig-s1', skip_log_session_id: 'mig-s1' },
      { id: 'sched-expired', target_session_id: 'mig-s2', skip_log_session_id: 'mig-s2' },
      { id: 'sched-paused', target_session_id: 'mig-s1', skip_log_session_id: null },
    ]);
    expect(db.prepare('SELECT target_session_id FROM im_bindings').pluck().get()).toBe('mig-s1');
    expect(db.prepare('SELECT id, parent_session_id FROM bot_delegations ORDER BY id').all()).toEqual([
      { id: 'del-done', parent_session_id: 'mig-s2' },
      { id: 'del-run', parent_session_id: 'mig-s1' },
    ]);
    expect(JSON.parse(db.prepare("SELECT created_by_session FROM sessions WHERE id = 'child-1'").pluck().get() as string))
      .toMatchObject({ kind: 'session', sessionId: 'mig-s1', botId: 'mig-bot' });
    expect(JSON.parse(db.prepare("SELECT created_by_session FROM sessions WHERE id = 'child-other'").pluck().get() as string))
      .toMatchObject({ kind: 'session', sessionId: 'mig-s2', botId: 'other-bot' });
    expect(
      db.prepare("SELECT event_type FROM bot_lifecycle_events WHERE session_id = 'mig-s1' AND event_type = 'canonical-rotation-reverted'").pluck().get(),
    ).toBe('canonical-rotation-reverted');
  });

  it('bots.restoreRotatedCanonicalSession preserves current profile version, updated session settings, and target ledger', () => {
    db.exec(`
      ALTER TABLE sessions ADD COLUMN last_turn_ended_at INTEGER;
      ALTER TABLE sessions ADD COLUMN codex_history_has_product_prompt INTEGER;
    `);
    tx(db, { name: 'bots.createProfile', args: {
      id: 'prof-bot', displayName: 'Old Name', description: '', avatar: '', avatarColor: 'blue',
      identitySource: 'v1', capabilitiesJson: JSON.stringify({ modelChain: [{ harness: 'claude-code', model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'high', fastMode: false }] }), now: 1,
    } });
    tx(db, { name: 'bots.replaceCanonicalSession', args: {
      botId: 'prof-bot', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
      session: { id: 'prof-s1', title: 'Old Name', workingDir: '/tmp/v1',
        workspaceKind: 'dialogue', model: 'claude-sonnet-4-6', effort: 'high', permissionMode: 'auto',
        agentKind: 'cc', remoteHostId: null, providerId: 'anthropic', extraDirs: '[]',
        source: 'bot', createdAt: 2, updatedAt: 2 }, now: 2,
    } });
    db.prepare(`UPDATE sessions
      SET status = 'archived', total_token_usage = 9000, total_cost_usd = 4.25,
          codex_history_has_product_prompt = 1, user_send_at = 8, last_turn_ended_at = 9
      WHERE id = 'prof-s1'`).run();
    db.prepare("UPDATE bot_session_links SET role = 'history', archived_at = 10 WHERE bot_id = 'prof-bot' AND session_id = 'prof-s1'").run();
    db.prepare(`INSERT INTO sessions
      (id, title, working_dir, project_dir, workspace_kind, model, effort, permission_mode, status,
       total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled,
       agent_kind, extra_dirs, provider_id, scheduled_model_baseline, user_send_at, last_turn_ended_at,
       source, created_at, updated_at)
      VALUES ('prof-s2', 'Old Name', '/tmp/v2', '/tmp/proj', 'project', 'gpt-5', 'xhigh', 'auto', 'active',
       100, 0.5, 500, 400000, 1, 0, 'codex', '[]', 'openai', '{"scopeId":"prof-s2:profile:2"}', 22, 25,
       'bot', 10, 25)`).run();
    db.prepare("INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at) VALUES ('prof-bot:prof-s2', 'prof-bot', 'prof-s2', 1, 'canonical', 10)").run();
    db.prepare("UPDATE bot_profiles SET canonical_session_id = 'prof-s2' WHERE id = 'prof-bot'").run();
    db.prepare(`INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at)
      VALUES ('prof-bot:canonical-rotated:prof-s2', 'prof-bot', 'prof-s2', 'canonical-rotated', ?, 10)`).run(
      JSON.stringify({ previousCanonicalSessionId: 'prof-s1', profileVersion: 1 }),
    );

    tx(db, { name: 'bots.updateProfile', args: {
      id: 'prof-bot',
      expectedCurrentVersion: 1,
      displayName: 'New Name',
      profileContentChanged: true,
      identitySource: 'v2',
      capabilitiesJson: JSON.stringify({ modelChain: [{ harness: 'codex', model: 'gpt-5', providerId: 'openai', effort: 'xhigh', fastMode: true }] }),
      canonicalPermissionMode: 'bypassPermissions',
      now: 20,
    } });

    const restored = tx(db, { name: 'bots.restoreRotatedCanonicalSession', args: {
      botId: 'prof-bot',
      currentCanonicalSessionId: 'prof-s2',
      targetCanonicalSessionId: 'prof-s1',
      transientSessionIds: ['prof-s2'],
      handoffMarker: null,
      now: 40,
    } });

    expect(restored).toMatchObject({
      restored: true,
      canonicalSessionId: 'prof-s1',
      restoredPatch: expect.objectContaining({
        title: 'New Name',
        permissionMode: 'bypassPermissions',
        model: 'gpt-5',
        agentKind: 'codex',
        providerId: 'openai',
        effort: 'xhigh',
        fastMode: true,
        workingDir: '/tmp/v2',
        projectDir: '/tmp/proj',
        workspaceKind: 'project',
      }),
    });
    expect(db.prepare("SELECT session_id, role, profile_version, archived_at FROM bot_session_links WHERE bot_id = 'prof-bot'").all()).toEqual([
      { session_id: 'prof-s1', role: 'canonical', profile_version: 2, archived_at: null },
    ]);
    expect(db.prepare(`SELECT title, permission_mode, model, agent_kind, provider_id, effort, fast_mode,
      working_dir, project_dir, workspace_kind, total_token_usage, total_cost_usd,
      user_send_at, last_turn_ended_at, codex_history_has_product_prompt
      FROM sessions WHERE id = 'prof-s1'`).get()).toEqual({
      title: 'New Name',
      permission_mode: 'bypassPermissions',
      model: 'gpt-5',
      agent_kind: 'codex',
      provider_id: 'openai',
      effort: 'xhigh',
      fast_mode: 1,
      working_dir: '/tmp/v2',
      project_dir: '/tmp/proj',
      workspace_kind: 'project',
      total_token_usage: 9000,
      total_cost_usd: 4.25,
      user_send_at: 22,
      last_turn_ended_at: 25,
      codex_history_has_product_prompt: null,
    });
  });

  it('bots.restoreRotatedCanonicalSession preserves cleared_at across chains, suppresses empty handoff, and orders post-clear markers', () => {
    db.exec(`
      ALTER TABLE sessions ADD COLUMN summary TEXT;
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        rewind_at INTEGER
      );
      CREATE UNIQUE INDEX uniq_messages_session_client ON messages (session_id, client_id);
    `);

    const setupChain = (
      botId: string,
      options: {
        s1ClearedAt?: number | null;
        s2ClearedAt?: number | null;
        s2ArchivedAt?: number;
        s3ClearedAt?: number | null;
        s3Summary?: string | null;
        postClearMessageAt?: number | null;
        rewoundFutureMessageAt?: number | null;
      },
    ) => {
      tx(db, { name: 'bots.createProfile', args: {
        id: botId, displayName: botId, description: '', avatar: '', avatarColor: 'blue',
        identitySource: 'id', capabilitiesJson: JSON.stringify({ modelChain: [] }), now: 1,
      } });
      tx(db, { name: 'bots.replaceCanonicalSession', args: {
        botId, expectedCanonicalSessionId: null, expectedProfileVersion: 1,
        session: { id: `${botId}-s1`, title: botId, workingDir: '/tmp/c',
          workspaceKind: 'dialogue', model: 'm', effort: '', permissionMode: 'auto',
          agentKind: 'cc', remoteHostId: null, providerId: null, extraDirs: '[]',
          source: 'bot', createdAt: 2, updatedAt: 2 }, now: 2,
      } });
      db.prepare("UPDATE sessions SET status = 'archived', archived_at = 20, cleared_at = ? WHERE id = ?").run(
        options.s1ClearedAt ?? 10,
        `${botId}-s1`,
      );
      db.prepare("UPDATE bot_session_links SET role = 'history', archived_at = 20 WHERE bot_id = ? AND session_id = ?").run(botId, `${botId}-s1`);
      const s2ArchivedAt = options.s2ArchivedAt ?? 60;
      db.prepare(`INSERT INTO sessions
        (id, title, workspace_kind, model, effort, permission_mode, status,
         total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled,
         agent_kind, extra_dirs, cleared_at, archived_at, summary, source, created_at, updated_at)
        VALUES (?, ?, 'dialogue', 'm', '', 'auto', 'archived', 0, 0, 0, 0, 0, 0, 'cc', '[]', ?, ?, NULL, 'bot', 20, ?),
               (?, ?, 'dialogue', 'm', '', 'auto', 'active', 0, 0, 0, 0, 0, 0, 'cc', '[]', ?, NULL, ?, 'bot', ?, ?)`).run(
        `${botId}-s2`, botId, options.s2ClearedAt ?? null, s2ArchivedAt, s2ArchivedAt,
        `${botId}-s3`, botId, options.s3ClearedAt ?? null, options.s3Summary ?? null, s2ArchivedAt, s2ArchivedAt,
      );
      db.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at)
        VALUES (?, ?, ?, 1, 'history', 20, ?), (?, ?, ?, 1, 'canonical', ?, NULL)`).run(
        `${botId}:${botId}-s2`, botId, `${botId}-s2`, s2ArchivedAt,
        `${botId}:${botId}-s3`, botId, `${botId}-s3`, s2ArchivedAt,
      );
      db.prepare('UPDATE bot_profiles SET canonical_session_id = ? WHERE id = ?').run(`${botId}-s3`, botId);
      db.prepare(`INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at)
        VALUES (?, ?, ?, 'canonical-rotated', ?, 20), (?, ?, ?, 'canonical-rotated', ?, ?)`).run(
        `${botId}:r1`, botId, `${botId}-s2`, JSON.stringify({ previousCanonicalSessionId: `${botId}-s1` }),
        `${botId}:r2`, botId, `${botId}-s3`, JSON.stringify({ previousCanonicalSessionId: `${botId}-s2` }), s2ArchivedAt,
      );
      db.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
        VALUES (?, 'c-old', ?, 'user', 'before clear', 15, NULL),
               (?, 'c-rb', ?, 'context_rebuild', '{}', 18, 18),
               (?, 'c-s2', ?, 'user', 'mid before clear', 40, NULL)`).run(
        `${botId}-m1`, `${botId}-s1`,
        `${botId}-rb`, `${botId}-s1`,
        `${botId}-m2`, `${botId}-s2`,
      );
      if (options.postClearMessageAt !== undefined && options.postClearMessageAt !== null) {
        db.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
          VALUES (?, 'c-post', ?, 'user', 'after clear', ?, NULL)`).run(
          `${botId}-m3`, `${botId}-s3`, options.postClearMessageAt,
        );
      }
      if (options.rewoundFutureMessageAt !== undefined && options.rewoundFutureMessageAt !== null) {
        db.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
          VALUES (?, 'c-rewound', ?, 'user', 'rewound future', ?, ?)`).run(
          `${botId}-m-rw`, `${botId}-s3`, options.rewoundFutureMessageAt, options.rewoundFutureMessageAt,
        );
      }
    };

    setupChain('clr-empty', { s2ClearedAt: 50, s2ArchivedAt: 60 });
    const emptyRes = tx(db, { name: 'bots.restoreRotatedCanonicalSession', args: {
      botId: 'clr-empty',
      currentCanonicalSessionId: 'clr-empty-s3',
      targetCanonicalSessionId: 'clr-empty-s1',
      transientSessionIds: ['clr-empty-s2', 'clr-empty-s3'],
      handoffMarker: { id: 'stale-marker', clientId: 'context-rebuild:stale', content: '{"handoff":"stale"}' },
      now: 70,
    } });
    expect(emptyRes).toMatchObject({
      restored: true,
      clearedAt: 50,
      restoredPatch: expect.objectContaining({ clearedAt: new Date(50).toISOString(), preview: null }),
    });
    expect(db.prepare("SELECT cleared_at FROM sessions WHERE id = 'clr-empty-s1'").pluck().get()).toBe(50);
    expect(db.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 'clr-empty-s1' AND role = 'context_rebuild'").pluck().get()).toBe(0);

    setupChain('clr-skew', {
      s3ClearedAt: 500,
      s3Summary: 'stale pre-clear summary',
      postClearMessageAt: 550,
      rewoundFutureMessageAt: 9999,
    });
    const skewRes = tx(db, { name: 'bots.restoreRotatedCanonicalSession', args: {
      botId: 'clr-skew',
      currentCanonicalSessionId: 'clr-skew-s3',
      targetCanonicalSessionId: 'clr-skew-s1',
      transientSessionIds: ['clr-skew-s2', 'clr-skew-s3'],
      handoffMarker: { id: 'post-marker', clientId: 'context-rebuild:post', content: '{"handoff":"post"}' },
      now: 400,
    } });
    expect(skewRes).toMatchObject({ restored: true, clearedAt: 500, updatedAt: 551 });
    expect(db.prepare("SELECT cleared_at, updated_at, summary FROM sessions WHERE id = 'clr-skew-s1'").get()).toEqual({
      cleared_at: 500,
      updated_at: 551,
      summary: null,
    });
    expect(db.prepare("SELECT id, created_at, rewind_at FROM messages WHERE session_id = 'clr-skew-s1' AND role = 'context_rebuild'").all()).toEqual([
      { id: 'post-marker', created_at: 551, rewind_at: 551 },
    ]);
    expect(skewRes).toMatchObject({
      restoredPatch: expect.objectContaining({ preview: null, summary: null }),
    });

    setupChain('clr-race', { s3ClearedAt: 500, postClearMessageAt: 550 });
    const raceRes = tx(db, { name: 'bots.restoreRotatedCanonicalSession', args: {
      botId: 'clr-race',
      currentCanonicalSessionId: 'clr-race-s3',
      targetCanonicalSessionId: 'clr-race-s1',
      transientSessionIds: ['clr-race-s2', 'clr-race-s3'],
      handoffMarker: {
        id: 'stale-race-marker',
        clientId: 'context-rebuild:stale-race',
        content: '{"handoff":"built before concurrent clear"}',
        expectedClearedAt: 10,
      },
      now: 600,
    } });
    expect(raceRes).toMatchObject({ restored: true, clearedAt: 500 });
    expect(db.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 'clr-race-s1' AND role = 'context_rebuild'").pluck().get()).toBe(0);

    setupChain('clr-slim', {
      s1ClearedAt: 800,
      s2ClearedAt: 800,
      s2ArchivedAt: 30,
      s3ClearedAt: null,
      postClearMessageAt: 250,
    });
    db.prepare("DELETE FROM messages WHERE session_id IN ('clr-slim-s1', 'clr-slim-s2')").run();
    const slimRes = tx(db, { name: 'bots.restoreRotatedCanonicalSession', args: {
      botId: 'clr-slim',
      currentCanonicalSessionId: 'clr-slim-s3',
      targetCanonicalSessionId: 'clr-slim-s1',
      transientSessionIds: ['clr-slim-s2', 'clr-slim-s3'],
      handoffMarker: {
        id: 'slim-marker',
        clientId: 'context-rebuild:slim',
        content: '{"handoff":"live c3 msg"}',
        expectedClearedAt: null,
      },
      now: 900,
    } });
    expect(slimRes).toMatchObject({
      restored: true,
      clearedAt: null,
      restoredPatch: expect.objectContaining({ clearedAt: null }),
    });
    expect(db.prepare("SELECT cleared_at FROM sessions WHERE id = 'clr-slim-s1'").pluck().get()).toBeNull();
    expect(db.prepare("SELECT id FROM messages WHERE session_id = 'clr-slim-s1' AND id = 'slim-marker'").pluck().get()).toBe('slim-marker');

    setupChain('clr-archived-clear', {
      s1ClearedAt: 800,
      s2ClearedAt: null,
      s2ArchivedAt: 30,
      s3ClearedAt: null,
      postClearMessageAt: 250,
    });
    const archivedClearRes = tx(db, { name: 'bots.restoreRotatedCanonicalSession', args: {
      botId: 'clr-archived-clear',
      currentCanonicalSessionId: 'clr-archived-clear-s3',
      targetCanonicalSessionId: 'clr-archived-clear-s1',
      transientSessionIds: ['clr-archived-clear-s2', 'clr-archived-clear-s3'],
      handoffMarker: {
        id: 'archived-clear-marker',
        clientId: 'context-rebuild:archived-clear',
        content: '{"handoff":"stale"}',
        expectedClearedAt: 800,
      },
      now: 900,
    } });
    expect(archivedClearRes).toMatchObject({
      restored: true,
      clearedAt: 800,
      restoredPatch: expect.objectContaining({ clearedAt: new Date(800).toISOString(), preview: null }),
    });
    expect(db.prepare("SELECT cleared_at FROM sessions WHERE id = 'clr-archived-clear-s1'").pluck().get()).toBe(800);
    expect(db.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 'clr-archived-clear-s1' AND role = 'context_rebuild'").pluck().get()).toBe(0);
  });

});
