export type LoadedWindowIsland = {
  oldestClientId: string;
  newestClientId: string;
};

export type SearchJumpWindowState = {
  messages: readonly { clientId: string }[];
  historyWindowIslands?: readonly LoadedWindowIsland[];
};

export function mainContiguousRunStartIndex(
  messages: readonly { clientId: string }[],
  islands: readonly LoadedWindowIsland[],
): number {
  if (islands.length === 0) return 0;
  const newestIsland = islands[islands.length - 1];
  const seamIndex = messages.findIndex(
    (message) => message.clientId === newestIsland.newestClientId,
  );
  return seamIndex < 0 ? messages.length : seamIndex + 1;
}

export function isInsideMainContiguousRun(
  messages: readonly { clientId: string }[],
  islands: readonly LoadedWindowIsland[],
  targetClientId: string,
): boolean {
  const targetIndex = messages.findIndex((message) => message.clientId === targetClientId);
  if (targetIndex < 0) return false;
  return targetIndex >= mainContiguousRunStartIndex(messages, islands);
}

export function canFocusWithoutJumpLoad(
  state: SearchJumpWindowState,
  targetClientId: string,
): boolean {
  return isInsideMainContiguousRun(
    state.messages,
    state.historyWindowIslands ?? [],
    targetClientId,
  );
}
