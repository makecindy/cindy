import { isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import { activeCompanionCloud } from '../../companion-cloud/runtime.js';

import { searchConversations } from '../conversationSearch.js';
import type {
  ConversationSearchAgentFilter,
  ConversationSearchFilters,
  ConversationSearchLastActivityFilter,
  ConversationSearchSemanticMode,
  ConversationSearchSortBy,
  ConversationSearchStatusFilter,
} from '../../../shared/conversationSearch.js';
import { optionalEnum, requireBoolean, requireObject, throwIpcError } from '../../utils/ipcValidate.js';

const SORT_VALUES = ['relevance', 'activityDesc', 'activityAsc'] as const;
const SEMANTIC_MODE_VALUES = ['hybrid', 'keyword'] as const;
const STATUS_VALUES = ['active', 'archived', 'all'] as const;
const AGENT_VALUES = ['all', 'cc', 'codex', 'pi', 'acp'] as const;
const LAST_ACTIVITY_VALUES = ['all', '1d', '3d', '7d', '30d'] as const;

const CLOUD_GLOBAL_SEARCH_TIMEOUT_MS = 2_500;

export async function executeConversationSearch(payload: unknown) {
    const body = requireObject(payload, 'payload');
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    if (!query) {
      throwIpcError('INVALID_PARAMS', 'query is required');
    }
    const limit = typeof body.limit === 'number' ? body.limit : undefined;
    const includeArchived = typeof body.includeArchived === 'boolean'
      ? body.includeArchived
      : undefined;
    const sortBy = optionalEnum(body.sortBy, SORT_VALUES, 'sortBy') as
      | ConversationSearchSortBy
      | undefined;
    const semanticMode = optionalEnum(body.semanticMode, SEMANTIC_MODE_VALUES, 'semanticMode') as
      | ConversationSearchSemanticMode
      | undefined;
    const filters = parseFilters(body.filters);
    const unnamedLabel = parseUnnamedLabel(body.unnamedLabel);
    const request = {
      query,
      limit,
      includeArchived,
      sortBy,
      semanticMode,
      filters,
      unnamedLabel,
    };
    if (isDeviceLinkInvoke()) {
      return searchConversations(request, { remoteVisibleOnly: true });
    }
    const runtime = activeCompanionCloud();
    return runtime
      ? searchConversations(request, {
        searchCloudCompanions: async (botIds, searchQuery) => {
          if (botIds.length === 0) return [];
          const result = await runtime.searchLocalRooms(botIds, searchQuery, {
            timeoutMs: CLOUD_GLOBAL_SEARCH_TIMEOUT_MS,
          });
          return result.hits;
        },
      })
      : searchConversations(request);
}

const UNNAMED_LABEL_MAX_LENGTH = 120;

function parseUnnamedLabel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throwIpcError('INVALID_PARAMS', 'unnamedLabel must be a string');
  }
  if (!value.trim()) return undefined;
  if (value.length > UNNAMED_LABEL_MAX_LENGTH) {
    throwIpcError(
      'INVALID_PARAMS',
      `unnamedLabel must be at most ${UNNAMED_LABEL_MAX_LENGTH} characters`,
    );
  }
  return value;
}

function parseFilters(value: unknown): ConversationSearchFilters | undefined {
  if (value === undefined || value === null) return undefined;
  const body = requireObject(value, 'filters');
  const filters: ConversationSearchFilters = {};
  const status = optionalEnum(body.status, STATUS_VALUES, 'filters.status') as
    | ConversationSearchStatusFilter
    | undefined;
  const agentKind = optionalEnum(body.agentKind, AGENT_VALUES, 'filters.agentKind') as
    | ConversationSearchAgentFilter
    | undefined;
  const lastActivity = optionalEnum(body.lastActivity, LAST_ACTIVITY_VALUES, 'filters.lastActivity') as
    | ConversationSearchLastActivityFilter
    | undefined;

  const keys = body.pinnedProjectKeys;
  if (body.projectTasksOnly !== undefined) {
    filters.projectTasksOnly = requireBoolean(body.projectTasksOnly, 'filters.projectTasksOnly');
  }
  if (keys != null) {
    if (!Array.isArray(keys) || !keys.every(key => typeof key === 'string' && key.trim())) {
      throwIpcError('INVALID_PARAMS', 'filters.pinnedProjectKeys must be an array of project keys');
    }
    filters.pinnedProjectKeys = keys;
  }
  if (status) filters.status = status;
  if (agentKind) filters.agentKind = agentKind;
  if (lastActivity) filters.lastActivity = lastActivity;
  const pluginSource = body.pluginSource;
  if (pluginSource === 'ordinary' || pluginSource === 'plugins') {
    filters.pluginSource = pluginSource;
  } else if (pluginSource !== undefined) {
    if (!Array.isArray(pluginSource) || pluginSource.length > 100 ||
        pluginSource.some(id => typeof id !== 'string' || id.length === 0 || id.length > 256)) {
      throwIpcError('INVALID_PARAMS', 'filters.pluginSource must be ordinary, plugins, or a list of plugin instance IDs');
    }
    filters.pluginSource = pluginSource;
  }
  if (body.sessionIds !== undefined && body.sessionIds !== null) {
    if (!Array.isArray(body.sessionIds)) {
      throwIpcError('INVALID_PARAMS', 'filters.sessionIds must be an array');
    }
    filters.sessionIds = body.sessionIds.map((id, index) => {
      if (typeof id !== 'string' || id.trim() === '') {
        throwIpcError('INVALID_PARAMS', `filters.sessionIds[${index}] must be a non-empty string`);
      }
      return id.trim();
    });
  }
  if (body.workingDirs !== undefined && body.workingDirs !== null) {
    if (!Array.isArray(body.workingDirs)) {
      throwIpcError('INVALID_PARAMS', 'filters.workingDirs must be an array');
    }
    filters.workingDirs = body.workingDirs.map((dir, index) => {
      if (typeof dir !== 'string' || dir.trim() === '') {
        throwIpcError('INVALID_PARAMS', `filters.workingDirs[${index}] must be a non-empty string`);
      }
      return dir;
    });
  }
  return filters;
}
