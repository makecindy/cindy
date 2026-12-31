import type Database from 'better-sqlite3';
import type { normalizeBotName } from '../../../../shared/botCreation.js';
import type { inferBotTemplatePresetId } from '../../../../shared/botTemplatePreset.js';

interface BotProfileTransactionDependencies {
  asRecord(value: unknown, label: string): Record<string, unknown>;
  expectString(value: unknown, label: string): string;
  expectNumber(value: unknown, label: string): number;
  invalidArgs(message: string): Error;
  normalizeBotName: typeof normalizeBotName;
  inferBotTemplatePresetId: typeof inferBotTemplatePresetId;
}

export function createBotProfileTransactions({
  asRecord, expectString, expectNumber, invalidArgs, normalizeBotName, inferBotTemplatePresetId,
}: BotProfileTransactionDependencies) {
  function expectOptionalFlag(value: unknown, name: string): boolean {
    if (value === undefined) return false;
    if (typeof value !== 'boolean') throw invalidArgs(`${name} must be a boolean`);
    return value;
  }

  function inactiveCindyIds(value: unknown): Set<string> {
    if (value === undefined) return new Set();
    if (!Array.isArray(value)) throw invalidArgs('inactiveCindyIds must be a string array');
    return new Set(value.map(id => expectString(id, 'inactiveCindyIds item')));
  }

  function botsCreateProfile(db: Database.Database, args: unknown): void {
    const p = asRecord(args, 'bots.createProfile args');
    const id = expectString(p.id, 'id');
    const now = expectNumber(p.now, 'now');
    const allowDuplicateName = expectOptionalFlag(p.allowDuplicateName, 'allowDuplicateName');
    const inactive = inactiveCindyIds(p.inactiveCindyIds);
    db.transaction(() => {
      const config = JSON.parse(expectString(p.capabilitiesJson, 'capabilitiesJson'));
      const rows = db.prepare(`SELECT p.id, p.status, p.display_name AS name, v.capabilities_json AS config, v.identity_source AS identity
        FROM bot_profiles p JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
        WHERE p.status != 'archived'`).all() as Array<{ id: string; status: string; name: string; config: string; identity: string }>;
      if ((!allowDuplicateName && rows.some(row => normalizeBotName(row.name) === normalizeBotName(expectString(p.displayName, 'displayName')))) ||
          (config.templateId === 'cindy' && rows.some(row => (row.status === 'deleting' || !inactive.has(row.id))
            && (JSON.parse(row.config).templateId === 'cindy' || inferBotTemplatePresetId(row.identity) === 'cindy')))) {
        throw Object.assign(new Error('A matching companion already exists'), { code: 'ALREADY_EXISTS' });
      }
      db.prepare(`INSERT INTO bot_profiles
        (id, display_name, description, avatar, avatar_color, status, current_version,
         canonical_session_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'active', 1, NULL, ?, ?)`)
        .run(id, expectString(p.displayName, 'displayName'), expectString(p.description, 'description'),
          expectString(p.avatar, 'avatar'), expectString(p.avatarColor, 'avatarColor'), now, now);
      db.prepare(`INSERT INTO bot_profile_versions
        (id, bot_id, version, identity_source, capabilities_json, created_at)
        VALUES (?, ?, 1, ?, ?, ?)`)
        .run(`${id}:v1`, id, expectString(p.identitySource, 'identitySource'),
          expectString(p.capabilitiesJson, 'capabilitiesJson'), now);
      if (p.botAvatarRef !== undefined) {
        const ref = asRecord(p.botAvatarRef, 'botAvatarRef');
        const hash = expectString(ref.hash, 'botAvatarRef.hash');
        if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('botAvatarRef.hash is invalid');
        db.prepare(`INSERT INTO media_refs
          (id, hash, ref_kind, ref_id, origin_kind, created_at)
          VALUES (?, ?, 'bot-avatar', ?, 'user', ?)`)
          .run(expectString(ref.id, 'botAvatarRef.id'), hash, id, expectNumber(ref.createdAt, 'botAvatarRef.createdAt'));
      }
      db.prepare(`INSERT INTO bot_lifecycle_events
        (id, bot_id, session_id, event_type, payload_json, created_at)
        VALUES (?, ?, NULL, 'created', '{}', ?)`)
        .run(`${id}:created:${now}`, id, now);
    })();
  }

  return { botsCreateProfile, expectOptionalFlag, inactiveCindyIds };
}
