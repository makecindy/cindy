import type { HookWorkspacePrefs, SlackHookView } from '../../shared/hookControlIpc.js';
import { applyIncomingServerWorkspacePrefs, listWorkspacePrefs, type HookPrefsChannel } from './workspacePrefsStore.js';

type PrefsBindings = Pick<SlackHookView, 'serverMultiTeam' | 'bindings' | 'binding' | 'telegram' | 'x' | 'feishu'>;

const activeSlackTeams = (view: PrefsBindings) =>
  view.bindings.filter((binding) => !binding.displaced).map((binding) => binding.teamId);

export function prefsBindingKey(view: PrefsBindings, channel: HookPrefsChannel): string | null {
  if (channel === 'slack') {
    if (view.serverMultiTeam) {
      const teamIds = activeSlackTeams(view).sort();
      return teamIds.length > 0 ? `slack:multi:${teamIds.join(',')}` : null;
    }
    const binding = view.binding;
    return binding?.state === 'confirmed'
      ? `slack:single:${binding.slackUserId ?? ''}:${binding.teamName ?? ''}`
      : null;
  }
  if (channel === 'feishu' && view.feishu.multiBindAvailable) {
    const ids = (view.feishu.bindings ?? []).map((row) => row.bindingId).sort();
    return ids.length > 0 ? `feishu:multi:${ids.join(',')}` : null;
  }
  const binding = view[channel].binding;
  return binding?.state === 'confirmed'
    ? `${channel}:${binding.bindingId}:${binding.scopeId ?? ''}`
    : null;
}

export function prefsProjectionTeams(view: PrefsBindings, channel: HookPrefsChannel): Array<string | null> {
  if (channel !== 'slack' || !view.serverMultiTeam) return [null];
  const teamIds = activeSlackTeams(view);
  return teamIds.length > 0 ? teamIds : [null];
}

export function prefsTeamIsCurrent(view: PrefsBindings, channel: HookPrefsChannel, teamId: string | null): boolean {
  if (channel !== 'slack' || teamId === null || !view.serverMultiTeam) return true;
  return activeSlackTeams(view).includes(teamId);
}

export function rowsForCurrentTeams(
  isCurrent: (teamId: string | null) => boolean,
  server: readonly HookWorkspacePrefs[],
  local: readonly HookWorkspacePrefs[],
): HookWorkspacePrefs[] {
  const here = (row: HookWorkspacePrefs) => isCurrent(row.teamId ?? null);
  return [...server.filter(here), ...local.filter((row) => !here(row))];
}

export function applyPushedWorkspacePrefs(
  view: PrefsBindings,
  channel: HookPrefsChannel,
  pushed: readonly HookWorkspacePrefs[],
): { before: HookWorkspacePrefs[]; server: HookWorkspacePrefs[] } {
  const before = listWorkspacePrefs(channel);
  const server = rowsForCurrentTeams((teamId) => prefsTeamIsCurrent(view, channel, teamId), pushed, before);
  applyIncomingServerWorkspacePrefs(channel, server);
  return { before, server };
}
