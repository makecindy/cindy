import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { MobileMakerTransport } from '../device-link/mobileMakerTransport';
import { mobileDebugLog } from '../debug/mobileDebugLog';
import {
  classifyNavIndexError,
  filterNavIndexByBoundary,
  mapNavIndexEntryToMyQuestion,
  normalizeNavIndexPageResult,
  prependOlderNavIndexQuestions,
  shouldFetchMobileNavIndex,
  type MobileNavIndexCursor,
  type MobileNavIndexPageOptions,
} from './mobileNavIndex';
import type { MyQuestion } from './myQuestions';

const UNSUPPORTED_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_KEYS = 200;
const unsupportedUntil = new Map<string, number>();
const loggedDiagnostics = new Set<string>();

function rememberUnsupported(key: string) {
  unsupportedUntil.delete(key);
  unsupportedUntil.set(key, Date.now() + UNSUPPORTED_TTL_MS);
  if (unsupportedUntil.size > MAX_CACHE_KEYS) unsupportedUntil.delete(unsupportedUntil.keys().next().value!);
}

function isUnsupported(key: string) {
  const until = unsupportedUntil.get(key);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  unsupportedUntil.delete(key);
  return false;
}

function reportFailure(sessionKey: string, stage: 'first' | 'older', error: unknown) {
  const failure = classifyNavIndexError(error);
  if (failure.kind === 'aborted') return failure.kind;
  const key = JSON.stringify(failure.kind === 'unsupported' || failure.kind === 'denied'
    ? [sessionKey, failure.kind] : [sessionKey, stage, failure.code]);
  if (!loggedDiagnostics.has(key)) {
    loggedDiagnostics.add(key);
    if (loggedDiagnostics.size > MAX_CACHE_KEYS) loggedDiagnostics.delete(loggedDiagnostics.values().next().value!);
    mobileDebugLog('warn', 'device-link', '[nav-index]', { stage, code: failure.code });
  }
  return failure.kind;
}

type Input = Parameters<typeof shouldFetchMobileNavIndex>[0] & {
  accountGeneration: number;
  clearedAtMs: number | null;
  sideChatBoundary?: number;
  historyRevision?: number;
  readNavIndex: MobileMakerTransport['readNavIndex'];
};

interface PageState {
  questions: MyQuestion[];
  cursor: MobileNavIndexCursor | null;
  clearedAtMs: number | null;
}

type LoadError = 'retry' | 'unavailable' | null;

interface Scope {
  key: string;
  generation: number;
  abort: AbortController;
  page: PageState | null;
  loadingOlder: boolean;
  restarted: boolean;
}

export function useMobileNavIndex(input: Input) {
  const { accountGeneration, deviceId, sessionId, clearedAtMs, sideChatBoundary, historyRevision, readNavIndex } = input;
  const enabled = shouldFetchMobileNavIndex(input);
  const deviceKey = `${accountGeneration}:${deviceId}`;
  const sessionKey = JSON.stringify([deviceKey, sessionId]);
  const key = enabled ? JSON.stringify([sessionKey, clearedAtMs, sideChatBoundary, historyRevision]) : null;
  const scopeGeneration = useRef(0);
  const scopeRef = useRef<Scope | null>(null);
  const [state, setState] = useState<{ scope: Scope; page: PageState | null; loadingOlder: boolean; error: LoadError } | null>(null);
  const isCurrent = useCallback((scope: Scope) =>
    scopeGeneration.current === scope.generation && !scope.abort.signal.aborted, []);
  const publish = useCallback((scope: Scope, page: PageState | null, loadingOlder = false, error: LoadError = null) => {
    scope.page = page;
    scope.loadingOlder = loadingOlder;
    setState({ scope, page, loadingOlder, error });
  }, []);

  const readPage = useCallback(async (scope: Scope, opts?: MobileNavIndexPageOptions) => {
    const raw = await readNavIndex(sessionId!, opts, scope.abort.signal);
    const page = normalizeNavIndexPageResult(raw, opts?.clearedAtMs ?? clearedAtMs);
    if (!page) throw { code: 'INVALID_NAV_INDEX_PAYLOAD' };
    const filtered = filterNavIndexByBoundary(page.entries, sideChatBoundary);
    const cursor = page.hasMore && !filtered.hitBoundary
      && !(page.nextCursor && sideChatBoundary !== undefined && page.nextCursor.createdAt < sideChatBoundary)
      ? page.nextCursor : null;
    return {
      questions: filtered.entries.map(mapNavIndexEntryToMyQuestion),
      cursor,
      clearedAtMs: page.clearedAtMs,
    };
  }, [readNavIndex, sessionId, clearedAtMs, sideChatBoundary]);

  const readFirst = useCallback(async (scope: Scope, boundary = clearedAtMs) => {
    try {
      const page = await readPage(scope, boundary === null ? undefined : { clearedAtMs: boundary });
      if (isCurrent(scope)) publish(scope, page);
    } catch (error) {
      if (!isCurrent(scope)) return;
      const failure = reportFailure(sessionKey, 'first', error);
      if (failure === 'unsupported') rememberUnsupported(deviceKey);
      publish(scope, null, false, failure === 'unsupported' ? null : 'unavailable');
    }
  }, [clearedAtMs, deviceKey, isCurrent, publish, readPage, sessionKey]);

  useLayoutEffect(() => {
    setState(null);
    if (!key || isUnsupported(deviceKey)) return;
    const scope: Scope = {
      key, generation: ++scopeGeneration.current, abort: new AbortController(),
      page: null, loadingOlder: false, restarted: false,
    };
    scopeRef.current = scope;
    void readFirst(scope);
    return () => {
      scopeGeneration.current += 1;
      scope.abort.abort();
      scopeRef.current = null;
    };
  }, [deviceKey, key, readFirst]);

  const loadOlder = useCallback(async () => {
    const scope = scopeRef.current;
    const previous = scope?.page;
    if (!scope || scope.key !== key || !isCurrent(scope) || !previous?.cursor || scope.loadingOlder) return;
    publish(scope, previous, true);
    try {
      const page = await readPage(scope, { before: previous.cursor, clearedAtMs: previous.clearedAtMs });
      if (!isCurrent(scope)) return;
      if (page.clearedAtMs !== previous.clearedAtMs) {
        if (scope.restarted) {
          publish(scope, null);
          return;
        }
        scope.restarted = true;
        publish(scope, null);
        await readFirst(scope, page.clearedAtMs);
        return;
      }
      if (page.cursor && (page.cursor.createdAt > previous.cursor.createdAt
        || (page.cursor.createdAt === previous.cursor.createdAt && page.cursor.rowid >= previous.cursor.rowid))) {
        throw { code: 'INVALID_NAV_INDEX_PAYLOAD' };
      }
      publish(scope, { ...page, questions: prependOlderNavIndexQuestions(previous.questions, page.questions) });
    } catch (error) {
      if (!isCurrent(scope)) return;
      const failure = reportFailure(sessionKey, 'older', error);
      if (failure === 'unsupported') rememberUnsupported(deviceKey);
      const loadError = failure === 'unsupported' ? null : failure === 'denied' || failure === 'oversized' ? 'unavailable' : 'retry';
      publish(scope, failure === 'unsupported' || loadError === 'unavailable' ? null : previous, false, loadError);
    }
  }, [deviceKey, isCurrent, key, publish, readFirst, readPage, sessionKey]);

  const current = key && state?.scope.key === key ? state : null;
  return {
    active: current?.page != null,
    indexedQuestions: current?.page?.questions ?? null,
    hasMore: current?.page?.cursor != null,
    loadingOlder: current?.loadingOlder ?? false,
    error: current?.error ?? null,
    loadOlder,
  };
}
