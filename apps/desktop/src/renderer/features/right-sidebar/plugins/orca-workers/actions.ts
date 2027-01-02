import {
  addTab,
  closeTab,
  ensureHydrated,
  getBucket,
  patchTabState,
  setActiveTab,
} from '../../store';
import { captureSidebarSelection, requestRevealSessionTab } from '../../globalTabs';
import { requestRightSidebarVisibility } from '../../lib/sidebarCommands';
import { routeSidebarCommand } from '../../lib/detachedSidebarRouting';
import {
  parseConversationSearchJump,
  type ConversationSearchJump,
} from '../../../../../shared/conversationSearchJump';
import type {
  RsbWindowCommand,
  RsbWindowCommandRouteResult,
} from '../../../../../shared/rightSidebarWindow';

export interface OrcaWorkersState {
  focusWorkerSessionId?: string | null;
  focusWorkerHintRevision?: number;
  searchJump?: ConversationSearchJump | null;
}

export function hydrateOrcaWorkersState(raw: unknown): OrcaWorkersState {
  if (!raw || typeof raw !== 'object') return {};
  const source = raw as Record<string, unknown>;
  const state: OrcaWorkersState = {};
  if (Object.prototype.hasOwnProperty.call(source, 'focusWorkerSessionId')) {
    state.focusWorkerSessionId =
      typeof source.focusWorkerSessionId === 'string' && source.focusWorkerSessionId
        ? source.focusWorkerSessionId
        : null;
  }
  if (
    typeof source.focusWorkerHintRevision === 'number' &&
    Number.isSafeInteger(source.focusWorkerHintRevision) &&
    source.focusWorkerHintRevision >= 0
  ) {
    state.focusWorkerHintRevision = source.focusWorkerHintRevision;
  } else if (typeof state.focusWorkerSessionId === 'string') {
    state.focusWorkerHintRevision = 1;
  }
  if (Object.prototype.hasOwnProperty.call(source, 'searchJump')) {
    state.searchJump = parseConversationSearchJump(source.searchJump);
  }
  return state;
}

export interface OrcaWorkersTabOptions {
  focusWorkerSessionId?: string | null;
  searchJump?: ConversationSearchJump | null;
  focusTab?: boolean;
  animate?: boolean;
}

function withWorkerOpenIntent(
  current: unknown,
  opts: Pick<OrcaWorkersTabOptions, 'focusWorkerSessionId' | 'searchJump'>,
): OrcaWorkersState {
  const state = hydrateOrcaWorkersState(current);
  const hasFocusIntent = opts.focusWorkerSessionId !== undefined;
  const hasSearchJump = opts.searchJump !== undefined;
  if (!hasFocusIntent && !hasSearchJump) return state;

  const next: OrcaWorkersState = { ...state };
  next.focusWorkerHintRevision = (state.focusWorkerHintRevision ?? 0) + 1;
  if (hasFocusIntent) {
    next.focusWorkerSessionId = opts.focusWorkerSessionId ?? null;
    if (!hasSearchJump && (next.focusWorkerSessionId === null ||
        (state.searchJump && next.focusWorkerSessionId !== state.focusWorkerSessionId))) {
      next.searchJump = null;
    }
  }
  if (hasSearchJump) {
    next.searchJump = parseConversationSearchJump(opts.searchJump);
    if (!hasFocusIntent && next.searchJump) {
      next.focusWorkerSessionId = next.searchJump.sessionId;
    }
  }
  return next;
}

async function routeDetachedOrcaWorkersCommand(
  leadSessionId: string,
  opts: OrcaWorkersTabOptions,
  allowOpen: boolean,
): Promise<RsbWindowCommandRouteResult> {
  const command: RsbWindowCommand = {
    type: 'ensure-orca-workers-tab',
    sessionId: leadSessionId,
    focusTab: opts.focusTab === true,
  };
  if (opts.focusWorkerSessionId !== undefined) {
    command.focusWorkerSessionId = opts.focusWorkerSessionId;
  }
  if (opts.searchJump !== undefined) command.searchJump = opts.searchJump;
  return routeSidebarCommand(command, { allowOpen });
}

async function ensureOrcaWorkersTabLocal(
  leadSessionId: string,
  opts: OrcaWorkersTabOptions,
  selectionCurrent: () => boolean,
): Promise<boolean> {
  if (opts.focusTab && !selectionCurrent()) return false;
  await ensureHydrated(leadSessionId);
  if (opts.focusTab && !selectionCurrent()) return false;
  const revealIfCurrent = (id: string) => {
    if (!opts.focusTab) return true;
    if (!selectionCurrent() || getBucket(leadSessionId).activeTabId !== id) return false;
    requestRevealSessionTab(leadSessionId, id);
    return true;
  };
  const bucket = getBucket(leadSessionId);
  const existing = bucket.tabs.find((candidate) => candidate.kind === 'orca-workers');
  if (existing) {
    if (opts.focusWorkerSessionId !== undefined || opts.searchJump !== undefined) {
      await patchTabState(leadSessionId, existing.id, (state) => withWorkerOpenIntent(state, opts));
    }
    if (opts.focusTab && !selectionCurrent()) return false;
    if (opts.focusTab && bucket.activeTabId !== existing.id) {
      await setActiveTab(leadSessionId, existing.id);
    }
    return revealIfCurrent(existing.id);
  }

  const created = await addTab(leadSessionId, 'orca-workers', withWorkerOpenIntent({}, opts), {
    activate: opts.focusTab === true || bucket.tabs.length === 0,
  });
  return revealIfCurrent(created.id);
}

export async function ensureOrcaWorkersTab(
  leadSessionId: string,
  opts: OrcaWorkersTabOptions = {},
): Promise<void> {
  const selectionCurrent = captureSidebarSelection();
  const routeResult = await routeDetachedOrcaWorkersCommand(
    leadSessionId,
    opts,
    opts.focusTab === true,
  );
  if (routeResult !== 'attached') return;
  await ensureOrcaWorkersTabLocal(leadSessionId, opts, selectionCurrent);
}

export async function revealOrcaWorkersTab(
  leadSessionId: string,
  opts: OrcaWorkersTabOptions = {},
): Promise<RsbWindowCommandRouteResult> {
  const revealOpts = { ...opts, focusTab: true };
  const selectionCurrent = captureSidebarSelection();
  const routeResult = await routeDetachedOrcaWorkersCommand(leadSessionId, revealOpts, true);
  if (routeResult === 'attached') {
    if (!await ensureOrcaWorkersTabLocal(leadSessionId, revealOpts, selectionCurrent)) return routeResult;
  } else if (routeResult !== 'routed') {
    return routeResult;
  }
  requestRightSidebarVisibility('open', {
    sessionId: leadSessionId,
    ...(opts.animate === false ? { animate: false } : {}),
  });
  return routeResult;
}

export async function closeOrcaWorkersTabAfterTeamEnd(leadSessionId: string): Promise<void> {
  const routeResult = await routeSidebarCommand(
    {
      type: 'close-orca-workers-tab',
      sessionId: leadSessionId,
    },
    { allowOpen: false },
  );
  if (routeResult !== 'attached') return;

  await ensureHydrated(leadSessionId);
  const tab = getBucket(leadSessionId).tabs.find((candidate) => candidate.kind === 'orca-workers');
  if (!tab) return;
  await closeTab(leadSessionId, tab.id, { skipBeforeClose: true });
}

export async function writeOrcaWorkersFocusIntent(
  leadSessionId: string,
  tabId: string,
  workerSessionId: string,
): Promise<number | null> {
  let revision: number | null = null;
  await patchTabState(leadSessionId, tabId, (state) => {
    const next = withWorkerOpenIntent(state, { focusWorkerSessionId: workerSessionId });
    revision = next.focusWorkerHintRevision ?? null;
    return next;
  });
  return revision;
}

async function consumeOrcaWorkersIntent(
  leadSessionId: string,
  tabId: string,
  revision: number,
  consume: (state: OrcaWorkersState) => OrcaWorkersState,
): Promise<void> {
  await patchTabState(leadSessionId, tabId, (raw) => {
    const state = hydrateOrcaWorkersState(raw);
    if ((state.focusWorkerHintRevision ?? 0) !== revision) return raw;
    return consume(state);
  });
}

export async function consumeOrcaWorkersFocusHint(
  leadSessionId: string,
  tabId: string,
  revision: number,
): Promise<void> {
  await consumeOrcaWorkersIntent(leadSessionId, tabId, revision, (state) => ({
    ...state,
    focusWorkerSessionId: state.searchJump ? state.focusWorkerSessionId : null,
    focusWorkerHintRevision: revision,
  }));
}

export async function consumeOrcaWorkersSearchJump(
  leadSessionId: string,
  tabId: string,
  revision: number,
): Promise<void> {
  await consumeOrcaWorkersIntent(leadSessionId, tabId, revision, (state) => ({
    ...state,
    focusWorkerSessionId: state.searchJump ? null : state.focusWorkerSessionId,
    searchJump: null,
  }));
}

export async function clearOrcaWorkersSelectionIntent(
  leadSessionId: string,
  tabId: string,
  revision: number,
): Promise<void> {
  await consumeOrcaWorkersIntent(leadSessionId, tabId, revision, (state) => ({
    ...state,
    focusWorkerSessionId: null,
    focusWorkerHintRevision: revision,
    searchJump: null,
  }));
}
