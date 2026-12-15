import { SCHEDULE_PREFIX } from '@cindy/maker-shared/session-list';

import {
  isDbSlimmingScope,
  isDbSlimmingWorkingDirList,
  type DbSlimmingScope,
} from '../../shared/localDbMaintenance';
import type { DbSlimmingRequestRecord } from './maintenanceStore';

export interface DbSlimmingTargetCriteria {
  archivedBeforeMs: number;
  includeActiveTasks: boolean;
  scope: DbSlimmingScope;
  includeCompanionTasks: boolean;
  workingDirs: string[];
}

export type DbSlimmingSqlParams = Record<string, number | string>;

export interface DbSlimmingSqlQuery {
  sql: string;
  params: DbSlimmingSqlParams;
}

export type DbSlimmingCompanionFilter = 'exclude' | 'include' | 'only';

export interface DbSlimmingSessionPredicateOptions {
  companions: DbSlimmingCompanionFilter;
  projects: 'filter' | 'ignore';
}

export class InvalidDbSlimmingTargetCriteriaError extends Error {
  constructor() {
    super('invalid database slimming target criteria');
    this.name = 'InvalidDbSlimmingTargetCriteriaError';
  }
}

const ROUTINE_LINK_SQL = `EXISTS (
          SELECT 1 FROM bot_session_links link
           WHERE link.session_id = s.id AND link.role = 'routine'
        )`;

export const DB_SLIMMING_AUTOMATION_SESSION_SQL = `(s.source = 'scheduler'
        OR substr(s.title, 1, length(@scheduleTitlePrefix)) = @scheduleTitlePrefix
        OR ${ROUTINE_LINK_SQL})`;

export const DB_SLIMMING_PROTECTED_COMPANION_SESSION_SQL = `(EXISTS (
          SELECT 1 FROM bot_session_links link
           WHERE link.session_id = s.id AND link.role IS NOT 'routine'
        )
        OR (s.source = 'bot' AND NOT ${ROUTINE_LINK_SQL}))`;

const ELIGIBLE_SESSION_SQL = `((s.status = 'deleted' AND s.updated_at <= @archivedBeforeMs)
          OR (s.status = 'archived' AND s.updated_at <= @archivedBeforeMs)
          OR (@includeActiveTasks = 1 AND s.status = 'active' AND s.updated_at <= @archivedBeforeMs))
        AND EXISTS (SELECT 1 FROM messages message WHERE message.session_id = s.id)`;

const PROJECT_SESSION_SQL = 's.working_dir IN (SELECT value FROM json_each(@workingDirs))';

export function assertDbSlimmingTargetCriteria(value: unknown): DbSlimmingTargetCriteria {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidDbSlimmingTargetCriteriaError();
  }
  const criteria = value as Record<string, unknown>;
  if (
    typeof criteria.archivedBeforeMs !== 'number' ||
    !Number.isFinite(criteria.archivedBeforeMs) ||
    typeof criteria.includeActiveTasks !== 'boolean' ||
    !isDbSlimmingScope(criteria.scope) ||
    typeof criteria.includeCompanionTasks !== 'boolean' ||
    !isDbSlimmingWorkingDirList(criteria.workingDirs)
  ) {
    throw new InvalidDbSlimmingTargetCriteriaError();
  }
  return {
    archivedBeforeMs: criteria.archivedBeforeMs,
    includeActiveTasks: criteria.includeActiveTasks,
    scope: criteria.scope,
    includeCompanionTasks: criteria.includeCompanionTasks,
    workingDirs: [...criteria.workingDirs],
  };
}

export function dbSlimmingRequestTargetCriteria(
  request: DbSlimmingRequestRecord,
): DbSlimmingTargetCriteria {
  if (request.version === 1) {
    return assertDbSlimmingTargetCriteria({
      archivedBeforeMs: request.archivedBeforeMs,
      includeActiveTasks: request.includeActiveTasks === true,
      scope: 'all',
      includeCompanionTasks: true,
      workingDirs: [],
    });
  }
  if (request.version === 2) {
    return assertDbSlimmingTargetCriteria({
      archivedBeforeMs: request.archivedBeforeMs,
      includeActiveTasks: request.includeActiveTasks,
      scope: request.scope,
      includeCompanionTasks: request.includeCompanionTasks,
      workingDirs: request.workingDirs,
    });
  }
  throw new InvalidDbSlimmingTargetCriteriaError();
}

export function dbSlimmingTargetCompanionFilter(
  criteria: DbSlimmingTargetCriteria,
): DbSlimmingCompanionFilter {
  return criteria.includeCompanionTasks ? 'include' : 'exclude';
}

export function dbSlimmingSessionPredicate(
  criteria: DbSlimmingTargetCriteria,
  options: DbSlimmingSessionPredicateOptions,
): string {
  const predicates = [
    ELIGIBLE_SESSION_SQL,
    criteria.scope === 'automation' ? DB_SLIMMING_AUTOMATION_SESSION_SQL : null,
    options.companions === 'exclude' ? `NOT ${DB_SLIMMING_PROTECTED_COMPANION_SESSION_SQL}` : null,
    options.companions === 'only' ? DB_SLIMMING_PROTECTED_COMPANION_SESSION_SQL : null,
    options.projects === 'filter' && criteria.workingDirs.length > 0 ? PROJECT_SESSION_SQL : null,
  ];
  return predicates
    .filter((predicate): predicate is string => predicate !== null)
    .map((predicate) => `(${predicate})`)
    .join('\n      AND ');
}

export function dbSlimmingSqlQuery(
  sql: string,
  criteria: DbSlimmingTargetCriteria,
  extraParams: DbSlimmingSqlParams = {},
): DbSlimmingSqlQuery {
  const available: DbSlimmingSqlParams = {
    archivedBeforeMs: criteria.archivedBeforeMs,
    includeActiveTasks: criteria.includeActiveTasks ? 1 : 0,
    scheduleTitlePrefix: SCHEDULE_PREFIX,
    workingDirs: JSON.stringify(criteria.workingDirs),
    ...extraParams,
  };
  const params: DbSlimmingSqlParams = {};
  for (const [, name] of sql.matchAll(/@([A-Za-z][A-Za-z0-9]*)/g)) {
    if (!Object.hasOwn(available, name)) {
      throw new Error(`database slimming query parameter is unavailable: ${name}`);
    }
    params[name] = available[name];
  }
  return { sql, params };
}

export function dbSlimmingTargetFilter(input: unknown): DbSlimmingSqlQuery {
  const criteria = assertDbSlimmingTargetCriteria(input);
  return dbSlimmingSqlQuery(
    `SELECT s.id AS id, s.status AS status
       FROM sessions s
      WHERE ${dbSlimmingSessionPredicate(criteria, {
        companions: dbSlimmingTargetCompanionFilter(criteria),
        projects: 'filter',
      })}`,
    criteria,
  );
}
