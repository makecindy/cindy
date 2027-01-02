import type { RemoteTaskSuggestionsMode } from './remoteTaskSuggestionsModel';

export interface HomeFooterHintPreferences {
  taskSuggestionFooterDismissed?: boolean;
  inboxClearedHintHidden?: boolean;
}

export interface HomeFooterHints {
  menu: HomeFooterHintPreferences;
  hideTaskSuggestions: boolean;
  hideInboxCleared: boolean;
}

export function resolveHomeFooterHints(input: {
  platform: string;
  owner: string;
  hydrated: boolean;
  ready: boolean;
  preferences: HomeFooterHintPreferences;
}): HomeFooterHints {
  const android = input.platform === 'android';
  if ((input.platform !== 'ios' && !android) || !input.owner) {
    return { menu: {}, hideTaskSuggestions: false, hideInboxCleared: false };
  }
  const taskSuggestionFooterDismissed = input.preferences.taskSuggestionFooterDismissed === true;
  const inboxClearedHintHidden = input.preferences.inboxClearedHintHidden === true;
  return {
    menu: input.ready
      ? { taskSuggestionFooterDismissed, ...(android ? {} : { inboxClearedHintHidden }) }
      : {},
    hideTaskSuggestions: !input.hydrated || taskSuggestionFooterDismissed,
    hideInboxCleared: !android && (!input.hydrated || inboxClearedHintHidden),
  };
}

export function showsTaskSuggestionsFooter(mode: RemoteTaskSuggestionsMode, hints: HomeFooterHints): boolean {
  return mode === 'footer' && !hints.hideTaskSuggestions;
}

export function inboxFooterKind(input: {
  pendingCount: number | undefined;
  collapsed: boolean;
  loading: boolean;
  narrowFiltered: boolean;
  hints: HomeFooterHints;
}): 'filterEmpty' | 'cleared' | null {
  if (input.pendingCount !== 0 || input.collapsed || input.loading) return null;
  if (input.narrowFiltered) return 'filterEmpty';
  return input.hints.hideInboxCleared ? null : 'cleared';
}
