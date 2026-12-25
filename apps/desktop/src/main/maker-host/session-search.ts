import type { SessionSearchOptions, SessionSearchHit, SessionSearchFn } from '@cindy/mcps';

import { getDeviceId } from '../authManager.js';
import { searchSessionsWithBotScopeCore } from './sessionSearchCore.js';

export const searchSessionsFn: SessionSearchFn = async (
  query: string,
  opts: SessionSearchOptions = {},
): Promise<SessionSearchHit[]> => searchSessionsWithBotScope(query, opts, { botAccountWide: false });

export async function searchSessionsWithBotScope(
  query: string,
  opts: SessionSearchOptions,
  scopeOptions: { botAccountWide: boolean },
): Promise<SessionSearchHit[]> {
  return searchSessionsWithBotScopeCore(query, opts, { ...scopeOptions, readDeviceId: getDeviceId });
}
