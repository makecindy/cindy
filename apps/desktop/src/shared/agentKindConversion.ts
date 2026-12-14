export type DbAgentKind = 'cc' | 'codex' | 'pi';
export type MakerAgentKindWire = 'claude-code' | 'codex' | 'pi';

export function dbToMakerAgentKind(db: string | null | undefined): MakerAgentKindWire {
  if (db === 'codex') return 'codex';
  if (db === 'pi') return 'pi';
  return 'claude-code';
}

export function makerToDbAgentKind(maker: string | null | undefined): DbAgentKind {
  if (maker === 'codex') return 'codex';
  if (maker === 'pi') return 'pi';
  return 'cc';
}

export function normalizeDbAgentKind(value: string | null | undefined): DbAgentKind {
  return value === 'codex' || value === 'pi' ? value : 'cc';
}

export type DbEngineKind = DbAgentKind | 'acp';
export type MakerEngineKindWire = MakerAgentKindWire | 'acp';

export const ALL_DB_ENGINE_KINDS: readonly DbEngineKind[] = ['cc', 'codex', 'pi', 'acp'];
export const ALL_MAKER_ENGINE_KINDS: readonly MakerEngineKindWire[] = ['claude-code', 'codex', 'pi', 'acp'];

export function isDbEngineKind(value: unknown): value is DbEngineKind {
  return value === 'cc' || value === 'codex' || value === 'pi' || value === 'acp';
}

export function isMakerEngineKind(value: unknown): value is MakerEngineKindWire {
  return value === 'claude-code' || value === 'codex' || value === 'pi' || value === 'acp';
}

export function dbToMakerEngineKind(db: string | null | undefined): MakerEngineKindWire {
  return db === 'acp' ? 'acp' : dbToMakerAgentKind(db);
}

export function makerToDbEngineKind(maker: string | null | undefined): DbEngineKind {
  return maker === 'acp' ? 'acp' : makerToDbAgentKind(maker);
}

export function isPluginEngineKind(kind: string | null | undefined): kind is 'acp' {
  return kind === 'acp';
}

export function normalizeDbEngineKind(value: string | null | undefined): DbEngineKind {
  return value === 'acp' ? 'acp' : normalizeDbAgentKind(value);
}

export function matchDbEngineKind<T>(kind: DbEngineKind, handlers: Readonly<Record<DbEngineKind, () => T>>): T {
  switch (kind) {
    case 'cc':
      return handlers.cc();
    case 'codex':
      return handlers.codex();
    case 'pi':
      return handlers.pi();
    case 'acp':
      return handlers.acp();
    default: {
      const unexpected: never = kind;
      throw new Error(`Unhandled DbEngineKind: ${String(unexpected)}`);
    }
  }
}

export function matchMakerEngineKind<T>(
  kind: MakerEngineKindWire,
  handlers: Readonly<Record<MakerEngineKindWire, () => T>>,
): T {
  switch (kind) {
    case 'claude-code':
      return handlers['claude-code']();
    case 'codex':
      return handlers.codex();
    case 'pi':
      return handlers.pi();
    case 'acp':
      return handlers.acp();
    default: {
      const unexpected: never = kind;
      throw new Error(`Unhandled MakerEngineKindWire: ${String(unexpected)}`);
    }
  }
}
