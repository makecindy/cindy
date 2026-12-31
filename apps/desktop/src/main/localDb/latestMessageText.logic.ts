import { isRuntimeNoticeMeta } from '@cindy/maker-shared/runtime-notice';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';

export interface TitleMessageCandidate {
  role: 'user' | 'assistant';
  text: string;
  createdAt: number | null;
  rowid: number;
  toolUseId?: string | null;
  agentMeta: Record<string, unknown> | null;
}

export interface SelectedTitleMessage {
  role: 'user' | 'assistant';
  text: string;
  createdAt: number | null;
  rowid: number;
}

const EXPLICIT_TOOL_PARENT_META_KEYS = ['parentToolUseId', 'parent_tool_use_id'] as const;

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isTopLevelTitleAssistant(
  meta: Record<string, unknown> | null,
  knownToolUseIds: ReadonlySet<string> = new Set(),
): boolean {
  if (!meta) return true;
  if (EXPLICIT_TOOL_PARENT_META_KEYS.some((key) => hasNonEmptyString(meta[key]))) return false;
  if (typeof meta.parentUuid !== 'string' || !meta.parentUuid.trim()) return true;
  const parentUuid = meta.parentUuid.trim();
  return !knownToolUseIds.has(parentUuid) && !isSubagentParentToolUseId(parentUuid);
}

export function hasTitleTurnBoundaryMeta(meta: Record<string, unknown> | null): boolean {
  if (!meta) return false;
  return (
    Object.prototype.hasOwnProperty.call(meta, 'turnCompleted') ||
    Object.prototype.hasOwnProperty.call(meta, 'turnCostUsd') ||
    Object.prototype.hasOwnProperty.call(meta, 'turnMoney') ||
    Object.prototype.hasOwnProperty.call(meta, 'turnUsageDetails')
  );
}

export function isTitleTurnCompleted(meta: Record<string, unknown> | null): boolean {
  if (!meta) return false;
  if (Object.prototype.hasOwnProperty.call(meta, 'turnCompleted')) {
    return meta.turnCompleted === true;
  }
  if (typeof meta.turnCostUsd === 'number' && meta.turnCostUsd > 0) return true;
  if (
    meta.turnMoney &&
    typeof meta.turnMoney === 'object' &&
    !Array.isArray(meta.turnMoney) &&
    typeof (meta.turnMoney as { amount?: unknown }).amount === 'number' &&
    (meta.turnMoney as { amount: number }).amount > 0
  ) {
    return true;
  }
  return meta.turnUsageDetails !== undefined;
}

function isInternalTitleAssistant(meta: Record<string, unknown> | null): boolean {
  if (!meta) return false;
  return (
    meta.goalCompletion !== undefined ||
    meta.cindyMakeCompletion !== undefined ||
    meta.goalNotice !== undefined ||
    isRuntimeNoticeMeta(meta) ||
    meta.reviewRun !== undefined ||
    meta.scheduleSkip !== undefined ||
    isBotCollaborationCardRow(meta)
  );
}

function isBotCollaborationCardRow(meta: Record<string, unknown>): boolean {
  const collaboration = meta.botCollaboration;
  if (!collaboration || typeof collaboration !== 'object' || Array.isArray(collaboration)) {
    return false;
  }
  const role = (collaboration as { role?: unknown }).role;
  return role === 'delegation-request' || role === 'delegation-result' || role === 'interjection';
}

export function isTitleTurnBoundaryUser(meta: Record<string, unknown> | null): boolean {
  return meta?.delivery !== 'steer' && isVisibleTitleUser(meta);
}

export function isVisibleTitleUser(meta: Record<string, unknown> | null): boolean {
  return meta?.autoResume !== true;
}

function compareTitleRows(a: TitleMessageCandidate, b: TitleMessageCandidate): number {
  const at = a.createdAt ?? 0;
  const bt = b.createdAt ?? 0;
  return at === bt ? a.rowid - b.rowid : at - bt;
}

interface TitleTurn {
  users: TitleMessageCandidate[];
  assistants: TitleMessageCandidate[];
}

interface EffectiveTitleGroup {
  messages: SelectedTitleMessage[];
}

function pickTurnAssistant(
  turn: TitleTurn,
  unsealedTurnIsInFlight: boolean,
  knownToolUseIds: ReadonlySet<string>,
): SelectedTitleMessage | null {
  const assistants = turn.assistants.filter(
    (row) =>
      row.text &&
      isTopLevelTitleAssistant(row.agentMeta, knownToolUseIds) &&
      !isInternalTitleAssistant(row.agentMeta),
  );
  if (assistants.length === 0) return null;

  const completed = assistants.filter((row) => isTitleTurnCompleted(row.agentMeta));
  if (completed.length > 0) {
    const last = completed[completed.length - 1];
    return { role: 'assistant', text: last.text, createdAt: last.createdAt, rowid: last.rowid };
  }

  if (unsealedTurnIsInFlight || assistants.some((row) => hasTitleTurnBoundaryMeta(row.agentMeta))) {
    return null;
  }

  const last = assistants[assistants.length - 1];
  return { role: 'assistant', text: last.text, createdAt: last.createdAt, rowid: last.rowid };
}

export function selectRecentTitleMessages(
  inputRows: readonly TitleMessageCandidate[],
  limit: number,
  knownToolUseIds: ReadonlySet<string> = new Set(),
  latestTurnIsInFlight = false,
): SelectedTitleMessage[] {
  if (limit <= 0 || inputRows.length === 0) return [];

  const rows = [...inputRows].sort(compareTitleRows);
  const turns: TitleTurn[] = [];
  let current: TitleTurn | null = null;
  for (const row of rows) {
    if (!row.text) continue;
    if (row.role === 'user') {
      if (!isVisibleTitleUser(row.agentMeta)) continue;
      if (row.agentMeta?.delivery === 'steer') {
        current ??= { users: [], assistants: [] };
        current.users.push(row);
        continue;
      }
      if (current) turns.push(current);
      current = { users: [row], assistants: [] };
    } else if (current) {
      current.assistants.push(row);
    } else {
      current = { users: [], assistants: [row] };
    }
  }
  if (current) turns.push(current);

  let lastCompletedTurnIndex = -1;
  turns.forEach((turn, index) => {
    const hasCompletedAssistant = turn.assistants.some(
      (row) =>
        isTopLevelTitleAssistant(row.agentMeta, knownToolUseIds) &&
        !isInternalTitleAssistant(row.agentMeta) &&
        isTitleTurnCompleted(row.agentMeta),
    );
    if (hasCompletedAssistant) lastCompletedTurnIndex = index;
  });

  const groups: EffectiveTitleGroup[] = [];
  const latestTurnIndex = turns.length - 1;
  for (const [index, turn] of turns.entries()) {
    const unsealedTurnIsInFlight =
      (lastCompletedTurnIndex >= 0 && index > lastCompletedTurnIndex) ||
      (latestTurnIsInFlight && index === latestTurnIndex);
    const assistant = pickTurnAssistant(turn, unsealedTurnIsInFlight, knownToolUseIds);
    const selected: SelectedTitleMessage[] = [];
    for (const user of turn.users) {
      selected.push({
        role: 'user',
        text: user.text,
        createdAt: user.createdAt,
        rowid: user.rowid,
      });
    }
    if (assistant) selected.push(assistant);
    if (selected.length > 0) groups.push({ messages: selected });
  }

  const selectedGroups: EffectiveTitleGroup[] = [];
  let selectedCount = 0;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (selectedGroups.length > 0 && selectedCount + group.messages.length > limit) break;
    selectedGroups.unshift(group);
    selectedCount += group.messages.length;
  }
  return selectedGroups.flatMap((group) => group.messages);
}
