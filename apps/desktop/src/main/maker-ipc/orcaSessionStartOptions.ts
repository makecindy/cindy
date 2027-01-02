import { ORCA_WORKER_USER_QUESTION_RULE } from '@cindy/maker-shared/session-identity';
import { LOCAL_AGENT_CLIENT, type Session, type EngineKind } from '@cindy/maker-core';
import {
  parseOrcaInitialWorkerRef,
  renderOrcaLeadSystemPrompt,
  renderOrcaWorkerSystemPrompt,
} from '@cindy/orca-workflow';

import {
  getActiveTeamByLead, getSessionOrcaRole, getWorkerLink, getRemoteOrcaSession, listWorkersByLead, type OrcaWorkerRecord,
} from '../localDb/orcaTeamStore.js';
import type { OrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import { createLogger } from '../logger.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import { collabProjectUnavailableReason } from './collabProjectPolicy.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';
import {
  clearOrcaMcpHydrated,
  knownNonOrcaSessionIds,
  markOrcaMcpHydratedIfNeeded,
  readOrcaRoleFromVendorOptions,
  rememberOrcaSessionRole,
} from './orcaMcpHydrationCache.js';

type OrcaRole = 'lead' | 'worker';

const workerStartupInstructions = Symbol('orcaWorkerStartupInstructions');
type WorkerStartupOptions = MakerSessionCreateOpts & {
  [workerStartupInstructions]?: {
    prompt?: { start: number; text: string; original: string | undefined };
    briefing?: { value: string | undefined; original: string | undefined };
    trustedCaller?: { original: MakerSessionCreateOpts['pluginEngineTrustedCaller'] };
  };
};

function startupInstructions(options: WorkerStartupOptions) {
  return options[workerStartupInstructions] ??= {};
}

function removeWorkerStartupInstructions(options: WorkerStartupOptions): void {
  const previous = options[workerStartupInstructions];
  if (!previous) return;
  delete options[workerStartupInstructions];
  const prompt = previous.prompt;
  const currentPrompt = options.userPrompt;
  if (prompt && currentPrompt?.startsWith((prompt.original ?? '') + prompt.text)) {
    options.userPrompt = currentPrompt === (prompt.original ?? '') + prompt.text
      ? prompt.original
      : currentPrompt.slice(0, prompt.start) + currentPrompt.slice(prompt.start + prompt.text.length);
    if (prompt.start === 0 && options.userPrompt?.startsWith('\n\n')) options.userPrompt = options.userPrompt.slice(2);
  }
  if (previous.briefing && options.pluginEngineBriefing === previous.briefing.value) {
    options.pluginEngineBriefing = previous.briefing.original;
  }
  if (previous.trustedCaller && options.pluginEngineTrustedCaller === true) {
    options.pluginEngineTrustedCaller = previous.trustedCaller.original;
  }
}

interface OrcaWorkerLink {
  workerId: string;
  teamId: string;
  leadSessionId: string;
}

export interface OrcaSessionStartOptionsDeps {
  getSessionRole(sessionId: string): Promise<OrcaRole | null>;
  getWorkerLink(workerSessionId: string): Promise<OrcaWorkerLink | null>;
  getRemoteLead?(sessionId: string): Promise<OrcaRemoteLead | null>;
  listWorkersByLead?(sessionId: string): Promise<ReadonlyArray<Pick<OrcaWorkerRecord, 'id' | 'sessionId' | 'teamId'>>>;
  warn(message: string, meta: Record<string, unknown>): void;
}

const log = createLogger('maker-ipc:orca-session-start');

const defaultDeps: OrcaSessionStartOptionsDeps = {
  getSessionRole: getSessionOrcaRole,
  getWorkerLink: (workerSessionId) => getWorkerLink({ workerSessionId }),
  getRemoteLead: async sessionId => (await getRemoteOrcaSession(sessionId))?.orcaRemoteLead ?? null,
  listWorkersByLead,
  warn: (message, meta) => log.warn(message, meta),
};

export async function synthesizeOrcaVendorOptionsFromDb(
  sessionId: string,
  o: MakerSessionCreateOpts,
  deps: OrcaSessionStartOptionsDeps = defaultDeps,
): Promise<boolean> {
  const existingRole = readOrcaRoleFromVendorOptions(o.vendorOptions);
  if (deps.getRemoteLead && (o.vendorOptions?.orcaRemoteWorker || o.vendorOptions?.orcaRemoteLead)) {
    const { orcaRemoteWorker: _worker, orcaRemoteLead: _lead, ...rest } = o.vendorOptions;
    o.vendorOptions = rest;
  }
  if (existingRole === 'lead') {
    o.orcaRole ??= 'lead';
    if (typeof o.vendorOptions?.orcaLeadSessionId !== 'string') {
      o.vendorOptions = { ...(o.vendorOptions ?? {}), orcaLeadSessionId: sessionId };
    }
    return true;
  }
  if (existingRole === 'worker') {
    o.orcaRole ??= 'worker';
    return true;
  }

  const hasExplicitRole = o.orcaRole === 'lead' || o.orcaRole === 'worker';
  if (hasExplicitRole) {
    knownNonOrcaSessionIds.delete(sessionId);
  }

  const persistedRole = !hasExplicitRole && knownNonOrcaSessionIds.has(sessionId)
    ? null
    : await deps.getSessionRole(sessionId);
  if (persistedRole === 'lead') {
    o.orcaRole = 'lead';
    o.vendorOptions = {
      ...(o.vendorOptions ?? {}),
      orcaRole: 'lead',
      orcaLeadSessionId: sessionId,
    };
    return true;
  }
  if (persistedRole === 'worker') {
    const link = await deps.getWorkerLink(sessionId);
    if (!link) {
      deps.warn('orca resume: worker link missing for persisted worker session', { sessionId });
      o.orcaRole = 'worker';
      o.vendorOptions = { ...o.vendorOptions, orcaRole: 'worker' };
      return true;
    }
    o.orcaRole = 'worker';
    o.vendorOptions = {
      ...(o.vendorOptions ?? {}),
      orcaRole: 'worker',
      orcaWorkflowId: link.teamId,
      orcaLeadSessionId: link.leadSessionId,
      orcaWorkerId: link.workerId,
      orcaWorkerSessionId: sessionId,
    };
    return true;
  }
  if (!hasExplicitRole) {
    const lead = await deps.getRemoteLead?.(sessionId);
    if (lead && lead.releasedAt == null) {
      knownNonOrcaSessionIds.delete(sessionId);
      o.vendorOptions = { ...(o.vendorOptions ?? {}), orcaRemoteWorker: true, orcaRemoteLead: lead };
      if (o.agentKind === 'acp' && !o.agentDeviceId && !o.remoteHostId && !o.deviceHosted &&
          !o.reviewMode && !o.botRuntimeProfile && !o[LOCAL_AGENT_CLIENT]) {
        const startup = startupInstructions(o);
        startup.trustedCaller ??= { original: o.pluginEngineTrustedCaller };
        o.pluginEngineTrustedCaller = true;
      }
      return true;
    }
    knownNonOrcaSessionIds.add(sessionId);
  }
  return false;
}

const orcaDiscoveryPrompt =
  'Cindy Orca teams have independent Worker sessions the user can see and follow up with. ' +
  'When the user asks to start a collaboration team or to use Orca Workers, use start_team on cindy_orca. ' +
  'Orca Workers are separate from engine-native subagents; do not use Orca teams as a substitute for native subagents.';

export const ORCA_DIRECT_TASK_CREATE = Symbol('orca-direct-task-create');

type OrcaDiscoveryStartOptions = Pick<MakerSessionCreateOpts,
  'agentKind' | 'reviewMode' | 'botRuntimeProfile' | 'orcaRole' | 'vendorOptions' |
  'workingDir' | 'workspaceKind' | 'remoteHostId' | 'agentDeviceId' | 'deviceHosted' |
  'userPrompt' | 'bindPluginEngineOrcaDiscoveryBriefing' | 'resumeSessionId' | 'id' | typeof LOCAL_AGENT_CLIENT
> & { [ORCA_DIRECT_TASK_CREATE]?: true };

export function isLocalAcpOrcaDiscoveryStartup(opts: OrcaDiscoveryStartOptions): boolean {
  return opts.agentKind === 'acp' && !opts.remoteHostId && !opts.agentDeviceId &&
    !opts.deviceHosted && !opts.reviewMode && !opts.botRuntimeProfile && !opts[LOCAL_AGENT_CLIENT] &&
    !opts.orcaRole && !opts.vendorOptions?.orcaRole && !opts.vendorOptions?.orcaRemoteWorker;
}

export function createAcpOrcaDiscoveryHandoff(currentOwner: () => string | null) {
  let owner: string | null = null;
  const pending = new Map<string, { nativeId: string }>();
  const scope = () => {
    const next = currentOwner();
    if (next !== owner) pending.clear();
    owner = next;
    return next;
  };
  return {
    hasPending(id: string) { return scope() !== null && pending.has(id); },
    consume(id: string) {
      scope();
      pending.delete(id);
    },
    forStart(id: string, eligible: boolean, mayStage: boolean): OrcaDiscoveryStartOptions['bindPluginEngineOrcaDiscoveryBriefing'] {
      const capturedOwner = scope();
      if (capturedOwner === null || (!mayStage && !pending.has(id))) return;
      return ({ nativeId, fresh, hasOrca }) => {
        if (scope() !== capturedOwner) return;
        if (mayStage && fresh && hasOrca) pending.set(id, { nativeId });
        const entry = pending.get(id);
        if (entry?.nativeId !== nativeId) return;
        return () => {
          if (scope() !== capturedOwner || pending.get(id) !== entry) return;
          return {
            text: eligible && hasOrca ? orcaDiscoveryPrompt : '',
            onSent: () => { if (pending.get(id) === entry) pending.delete(id); },
          };
        };
      };
    },
  };
}

export const acpOrcaDiscoveryHandoff = createAcpOrcaDiscoveryHandoff(
  () => isAppSessionBoundaryPending() ? null : activeOwnerScopeKey(),
);

export function appendOrcaDiscoveryPrompt(
  opts: OrcaDiscoveryStartOptions,
  row: Pick<SessionRowSnapshot, 'workingDir' | 'workspaceKind' | 'remoteHostId' | 'agentDeviceId' |
    'source' | 'orcaRole' | 'orcaRemoteLead' | 'sdkSessionId'> | null | undefined,
  isPluginEnabled: (pluginId: 'collab', workingDir?: string) => boolean,
  isManagedDialogueWorkspace: (workingDir: string) => boolean,
  sessionId = opts.id,
  discoveryHandoff = acpOrcaDiscoveryHandoff,
): void {
  if (row === null && opts[ORCA_DIRECT_TASK_CREATE] && !opts.resumeSessionId) {
    row = { source: 'desktop', workingDir: null, workspaceKind: null };
  }
  const acp = opts.agentKind === 'acp';
  if (acp) {
    delete opts.bindPluginEngineOrcaDiscoveryBriefing;
    if (sessionId && (opts.orcaRole || opts.vendorOptions?.orcaRole || row?.orcaRole)) discoveryHandoff.consume(sessionId);
    if (row === undefined && sessionId && opts.resumeSessionId && isLocalAcpOrcaDiscoveryStartup(opts)) {
      opts.bindPluginEngineOrcaDiscoveryBriefing = discoveryHandoff.forStart(sessionId, false, false);
    }
  }
  if (!row || opts.reviewMode || opts.botRuntimeProfile || opts[LOCAL_AGENT_CLIENT] ||
      opts.orcaRole || opts.vendorOptions?.orcaRole || opts.vendorOptions?.orcaRemoteWorker ||
      row.orcaRole || row.orcaRemoteLead ||
      (row.source !== 'desktop' && row.source !== 'side-chat')) return;
  if (acp && (!isLocalAcpOrcaDiscoveryStartup(opts) || row.agentDeviceId || row.remoteHostId)) return;
  const context = {
    workingDir: row.workingDir ?? opts.workingDir,
    workspaceKind: opts.workspaceKind ?? row.workspaceKind,
    remoteHostId: opts.remoteHostId ?? row.remoteHostId,
  };
  const projectUnavailable = collabProjectUnavailableReason(context, isPluginEnabled, isManagedDialogueWorkspace);
  if (acp) {
    const eligible = !projectUnavailable && isPluginEnabled('collab');
    if (sessionId) opts.bindPluginEngineOrcaDiscoveryBriefing = discoveryHandoff.forStart(
      sessionId, eligible, eligible && !opts.resumeSessionId && !row.sdkSessionId,
    );
    return;
  }
  if (projectUnavailable) return;
  if ((opts.agentKind === 'pi' || opts.agentDeviceId) && !context.remoteHostId && !isPluginEnabled('collab')) return;
  opts.userPrompt = opts.userPrompt ? `${opts.userPrompt}\n\n${orcaDiscoveryPrompt}` : orcaDiscoveryPrompt;
}

export function renderOrcaRoleInstructions(o: MakerSessionCreateOpts): string | null {
  const vendorOptions = o.vendorOptions;
  if (!vendorOptions) return null;
  const role = vendorOptions.orcaRole;
  let prompt: string | null = null;
  if (role === 'lead') {
    const initialWorker = parseOrcaInitialWorkerRef(vendorOptions.initialWorker);
    prompt = renderOrcaLeadSystemPrompt(initialWorker);
  } else if (role === 'worker') {
    const workerId = typeof vendorOptions.orcaWorkerId === 'string'
      ? vendorOptions.orcaWorkerId
      : null;
    const sessionId = typeof vendorOptions.orcaWorkerSessionId === 'string'
      ? vendorOptions.orcaWorkerSessionId
      : typeof o.id === 'string'
        ? o.id
        : null;
    const teamId = typeof vendorOptions.orcaWorkflowId === 'string'
      ? vendorOptions.orcaWorkflowId
      : null;
    const leadSessionId = typeof vendorOptions.orcaLeadSessionId === 'string'
      ? vendorOptions.orcaLeadSessionId
      : null;
    if (workerId && sessionId && teamId && leadSessionId) {
      prompt = renderOrcaWorkerSystemPrompt({
        workerId,
        sessionId,
        workflowId: teamId,
        leadSessionId,
      });
    } else {
      prompt = ORCA_WORKER_USER_QUESTION_RULE;
    }
  } else if (vendorOptions.orcaRemoteWorker === true) {
    prompt = [
      ORCA_WORKER_USER_QUESTION_RULE,
      'Use the actual worker_id in your latest Bridge note when calling send_to_lead.',
      'If the bridge or worker_id is unavailable, or the call fails, state the blocker and question in your final reply for the Lead. Do not claim delivery, poll, or ask the user.',
    ].join('\n');
  }
  if (prompt && o.agentKind === 'pi') {
    prompt += '\nFor a named Orca tool, inspect its schema once with cindy_mcp_list_tools using both server and tool, then invoke it with cindy_mcp_call_tool.';
  }
  return prompt;
}

export function createAcpLeadBriefingHandoff(deps: {
  currentOwner(): string | null;
  readActiveTeamId(sessionId: string): Promise<string | undefined>;
  readRole(sessionId: string): Promise<OrcaRole | null>;
}) {
  const pendingBySession = new Map<string, { owner: string; teamId: string }>();
  function makeReader(id: string, pending: { owner: string; teamId: string }, text: string) {
    return () => {
      if (pendingBySession.get(id) !== pending || pending.owner !== deps.currentOwner()) return;
      return { text, onSent: () => {
        if (pendingBySession.get(id) === pending) pendingBySession.delete(id);
      } };
    };
  }
  return {
    hasPending(id: string) {
      const pending = pendingBySession.get(id);
      return pending !== undefined && pending.owner === deps.currentOwner();
    },
    stage(id: string, teamId: string, text?: string) {
      const owner = deps.currentOwner();
      if (owner === null) return;
      const pending = { owner, teamId };
      pendingBySession.set(id, pending);
      return text ? makeReader(id, pending, text) : undefined;
    },
    revoke(id: string) { pendingBySession.delete(id); },
    async forStart(id: string, text: string) {
      const pending = pendingBySession.get(id);
      if (!pending || deps.currentOwner() !== pending.owner) return;
      const teamId = await deps.readActiveTeamId(id);
      const role = teamId === pending.teamId ? await deps.readRole(id) : null;
      if (pendingBySession.get(id) !== pending || deps.currentOwner() !== pending.owner) return;
      if (role === 'lead') return makeReader(id, pending, text);
      pendingBySession.delete(id);
    },
  };
}

type AcpLeadBriefingHandoff = ReturnType<typeof createAcpLeadBriefingHandoff>;

export const acpLeadBriefings = createAcpLeadBriefingHandoff({
  currentOwner: () => isAppSessionBoundaryPending() ? null : activeOwnerScopeKey(),
  readActiveTeamId: async id => (await getActiveTeamByLead(id))?.id,
  readRole: getSessionOrcaRole,
});

export async function applyLeadVendorOptions(
  handoff: AcpLeadBriefingHandoff,
  input: { leadSessionId: string; teamId: string; newTeam?: true; admittedLeadAgentKind?: EngineKind;
    workerId?: string; workerSessionId?: string },
  live: { agentKind: EngineKind; workDir: string; agentDeviceId?: string | null;
    hasAcceptedMcpServer?(name: string): boolean | undefined;
    setVendorOptions(patch: Record<string, unknown>): Promise<void> } | null | undefined,
  clearOrcaMcpHydrated: (sessionId: string) => void,
): Promise<void> {
  const { leadSessionId, teamId, workerId, workerSessionId } = input;
  const agentKind = live?.agentKind ?? input.admittedLeadAgentKind;
  if (agentKind === 'acp' && isAppSessionBoundaryPending()) return;
  const liveAcpHasOrcaTools = live?.agentKind === 'acp' && !live.agentDeviceId
    && live.hasAcceptedMcpServer?.('cindy_orca') === true;
  const patch: Record<string, unknown> = {
    orcaRole: 'lead', orcaWorkflowId: teamId, orcaLeadSessionId: leadSessionId,
    ...(workerId && workerSessionId ? { initialWorker: { workerId, sessionId: workerSessionId } } : {}),
  };
  let leadBriefingStaged = false;
  if (live?.agentKind === 'acp' && live.agentDeviceId) {
    const briefing = renderOrcaRoleInstructions({
      id: leadSessionId, agentKind: 'acp', workingDir: live.workDir, model: '', vendorOptions: patch,
    });
    if (briefing) patch.pluginEngineRoleBriefing = briefing;
  } else if (agentKind === 'acp' && input.newTeam) {
    acpOrcaDiscoveryHandoff.consume(leadSessionId);
    const briefing = live ? renderOrcaRoleInstructions({
      id: leadSessionId, agentKind: 'acp', workingDir: live.workDir, model: '', vendorOptions: patch,
    }) : undefined;
    const read = handoff.stage(leadSessionId, teamId, briefing ?? undefined);
    if (read) patch.pluginEngineRoleBriefing = read;
    leadBriefingStaged = read !== undefined;
    if (!liveAcpHasOrcaTools || !leadBriefingStaged) clearOrcaMcpHydrated(leadSessionId);
  }
  if (live) {
    await live.setVendorOptions(patch);
    if (liveAcpHasOrcaTools && leadBriefingStaged) markOrcaMcpHydratedIfNeeded(leadSessionId, { vendorOptions: patch });
    else rememberOrcaSessionRole(leadSessionId, 'lead');
  }
}

export async function prepareAcpRoleBriefingForStart(o: MakerSessionCreateOpts, handoff: AcpLeadBriefingHandoff) {
  delete o.readPluginEngineRoleBriefing;
  if (o.agentKind !== 'acp' || o.reviewMode === true) return;
  if (o.vendorOptions?.orcaRemoteWorker === true) {
    const briefing = renderOrcaRoleInstructions(o) ?? undefined;
    const startup = startupInstructions(o);
    startup.briefing ??= { value: briefing, original: o.pluginEngineBriefing };
    startup.briefing.value = briefing;
    o.pluginEngineBriefing = briefing;
    return;
  }
  if (o.vendorOptions?.orcaRole !== 'worker' && o.vendorOptions?.orcaRole !== 'lead') return;
  const briefing = renderOrcaRoleInstructions(o);
  if (!briefing) return;
  const read = o.id && !o.agentDeviceId && o.vendorOptions.orcaRole === 'lead' ? await handoff.forStart(o.id, briefing) : undefined;
  o.pluginEngineBriefing = read ? undefined : briefing;
  if (!o.agentDeviceId) o.readPluginEngineRoleBriefing = read;
  o.pluginEngineTrustedCaller = true;
  return read;
}

export async function applyOrcaInstructions(
  o: MakerSessionCreateOpts,
  deps: OrcaSessionStartOptionsDeps = defaultDeps,
): Promise<boolean> {
  let prompt = renderOrcaRoleInstructions(o);
  if (!prompt) return false;
  if (o.userPrompt && `\n\n${o.userPrompt}\n\n`.includes(`\n\n${prompt}\n\n`)) return true;
  const vendor = o.vendorOptions;
  if (vendor?.orcaRole === 'lead' && o.id && vendor.orcaLeadSessionId === o.id && deps.listWorkersByLead) {
    let route = null;
    try {
      const active = await deps.listWorkersByLead(o.id);
      const team = vendor.orcaWorkflowId ? active.filter(w => w.teamId === vendor.orcaWorkflowId) : active;
      const initial = parseOrcaInitialWorkerRef(vendor.initialWorker);
      const soleWorker = team.length === 1 ? team[0] : undefined;
      const target = initial ? team.find(w => w.id === initial.workerId && w.sessionId === initial.sessionId) : soleWorker;
      if (target) {
        route = parseOrcaInitialWorkerRef({ workerId: target.id, sessionId: target.sessionId });
      }
    } catch {
      deps.warn('orca lead startup: could not read the active Worker route', { sessionId: o.id });
    }
    o.vendorOptions = { ...vendor, initialWorker: route };
    prompt = renderOrcaRoleInstructions(o) ?? prompt;
  }
  const chunk = o.userPrompt ? `\n\n${prompt}` : prompt;
  if (vendor?.orcaRemoteWorker === true || vendor?.orcaRole === 'worker') {
    startupInstructions(o).prompt = { start: o.userPrompt?.length ?? 0, text: chunk, original: o.userPrompt };
  }
  o.userPrompt = (o.userPrompt ?? '') + chunk;
  return true;
}

export async function reconcileOrcaRemoteWorkerBeforePublish(
  sessionId: string,
  options: MakerSessionCreateOpts,
  session: Pick<Session, 'setVendorOptions'>,
  readRemoteLead = defaultDeps.getRemoteLead!,
): Promise<void> {
  if (options.vendorOptions?.orcaRemoteWorker !== true) return;
  const owner = activeOwnerScopeKey();
  const assertOwner = () => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
      throw new Error('Orca Worker owner changed during startup');
    }
  };
  assertOwner();
  const lead = await readRemoteLead(sessionId);
  assertOwner();
  if (lead && lead.releasedAt == null) return;
  const patch = { orcaRemoteWorker: false, orcaRemoteLead: null };
  await session.setVendorOptions(patch);
  assertOwner();
  removeWorkerStartupInstructions(options);
  options.vendorOptions = { ...options.vendorOptions, ...patch };
  clearOrcaMcpHydrated(sessionId);
}

export async function preparePersistedOrcaSessionStart(
  sessionId: string,
  o: MakerSessionCreateOpts,
  deps: OrcaSessionStartOptionsDeps = defaultDeps,
  handoff: AcpLeadBriefingHandoff = acpLeadBriefings,
): Promise<boolean> {
  removeWorkerStartupInstructions(o);
  await synthesizeOrcaVendorOptionsFromDb(sessionId, o, deps);
  const injected = await applyOrcaInstructions(o, deps);
  if (o.vendorOptions?.orcaRemoteWorker === true) await prepareAcpRoleBriefingForStart(o, handoff);
  if (injected && o.agentKind === 'acp' && o.vendorOptions?.orcaRole === 'lead'
    && !o.agentDeviceId && !o.remoteHostId && !o.deviceHosted && !o.reviewMode
    && !o.readPluginEngineRoleBriefing && handoff.hasPending(sessionId)) {
    const briefing = renderOrcaRoleInstructions(o);
    const read = briefing ? await handoff.forStart(sessionId, briefing) : undefined;
    if (read) {
      o.readPluginEngineRoleBriefing = read;
      o.pluginEngineBriefing = undefined;
    }
  }
  return injected;
}
