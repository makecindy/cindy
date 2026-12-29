import type { ProjectCompanionPlan, ProjectCopyReport } from '@cindy/device-link';
import type { BotProjectOption } from '../../../shared/botWorkbench';
import type {
  CompanionCloudActor,
  CompanionCloudActionResult,
  CompanionCloudSnapshot,
  CompanionHomeChoices,
} from '../../../shared/companionCloud';

export interface CompanionTransferSelection {
  plan: ProjectCompanionPlan;
  actorId: string;
  source: string;
  target: string;
}

export type CompanionTransferOutcome = 'linked' | 'review' | 'pending' | 'blocked' | 'busy' | 'changed';

export interface CompanionTransferPorts {
  current(): boolean;
  snapshot(): Promise<CompanionCloudSnapshot>;
  choices(botId: string): Promise<CompanionHomeChoices>;
  send(botId: string, target: string): Promise<CompanionCloudActionResult>;
  resumeLocal(botId: string, target: string, actorId: string): Promise<CompanionCloudActionResult>;
  plan(botId: string): Promise<ProjectCompanionPlan | undefined>;
  list(botId: string): Promise<BotProjectOption[]>;
  link(botId: string, id: string, enabled: boolean): Promise<BotProjectOption[]>;
  wait(): Promise<void>;
}

export function projectCompanionPorts(
  source: string,
  current: () => boolean,
  api = window.electronAPI,
): CompanionTransferPorts {
  return {
    current,
    snapshot: () => api.maker.getCompanionMigrationState(),
    choices: botId => api.maker.getCompanionHomeChoices(botId),
    send: (botId, target) => api.maker.switchCompanionHome(botId, target),
    resumeLocal: (botId, target, actorId) => api.maker.resumeCompanionMigration(botId, target, actorId),
    async plan(botId) {
      const result = await api.deviceLink.taskMigration(source, { action: 'caps', projectCompanion: botId });
      if (result.deviceId !== source) return;
      return result.projectCompanion;
    },
    list: botId => api.localDb.bots.projects.list(botId),
    link: (botId, id, enabled) => api.localDb.bots.projects.set(botId, id, enabled),
    wait: () => new Promise(resolve => setTimeout(resolve, 1000)),
  };
}

export function validCompanionPlan(plan: ProjectCompanionPlan | undefined, botId: string): plan is ProjectCompanionPlan {
  if (!plan || plan.botId !== botId || !Array.isArray(plan.projects) || plan.projects.length > 50 ||
      !Number.isSafeInteger(plan.unavailable) || plan.unavailable < 0 ||
      !Number.isSafeInteger(plan.connectionCount) || plan.connectionCount < 0 ||
      typeof plan.workspace !== 'boolean' || !Array.isArray(plan.mcp) ||
      plan.mcp.length > Math.min(50, plan.connectionCount)) return false;
  const valid = (value: string, max: number) =>
    typeof value === 'string' && !!value && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
  return plan.projects.every(value => valid(value, 4096)) &&
    new Set(plan.projects).size === plan.projects.length &&
    (plan.models === undefined || (Array.isArray(plan.models) && plan.models.length <= 8 &&
      plan.models.every(value => valid(value, 128) && !value.startsWith('share:')))) &&
    plan.mcp.every(value => valid(value, 128));
}

export function verifiedCompanionProjects(plan: ProjectCompanionPlan, reports: ProjectCopyReport[]) {
  const mappings: Array<{ source: string; destination: string; moved: boolean }> = [];
  for (const source of plan.projects) {
    const matches = reports.filter(row => row.source === source);
    const row = matches[0];
    if (matches.length !== 1 || row.token || !row.destination || !row.complete ||
        row.verification !== 'verified' || row.inventoryUnknown || row.skipped.length ||
        Object.keys(row.omitted ?? {}).length || row.conflicts.length || row.sourceFiles === 'unknown' ||
        mappings.some(mapping => mapping.destination === row.destination)) return;
    mappings.push({ source, destination: row.destination, moved: row.sourceFiles === 'trashed' });
  }
  return mappings;
}

function arrived(actor: CompanionCloudActor, cloud: CompanionCloudSnapshot) {
  return actor.homeDeviceId === cloud.selfDeviceId && !cloud.demotedBotIds.includes(actor.externalId) &&
    !actor.profileFailure && actor.restoreReport?.profile && !actor.restoreReport.incomplete;
}

function sameDependencies(
  original: ProjectCompanionPlan,
  fresh: ProjectCompanionPlan | undefined,
  moved: Set<string>,
) {
  if (!validCompanionPlan(fresh, original.botId)) return false;
  const removed = original.projects.filter(path => !fresh.projects.includes(path));
  return removed.every(path => moved.has(path)) && fresh.projects.every(path => original.projects.includes(path)) &&
    fresh.unavailable === original.unavailable + removed.length && original.workspace === fresh.workspace &&
    JSON.stringify(original.models) === JSON.stringify(fresh.models) &&
    original.connectionCount === fresh.connectionCount && JSON.stringify(original.mcp) === JSON.stringify(fresh.mcp);
}

export async function transferProjectCompanion(
  selection: CompanionTransferSelection,
  reports: ProjectCopyReport[],
  ports: CompanionTransferPorts,
  verifyOnly = false,
): Promise<CompanionTransferOutcome> {
  const { plan, source, target, actorId } = selection;
  const { botId } = plan;
  if (!source || !target || source === target || !actorId || !validCompanionPlan(plan, botId)) return 'blocked';
  const mappings = verifiedCompanionProjects(plan, reports);
  if (!mappings) return 'blocked';
  const check = () => {
    if (!ports.current()) throw new Error('MIGRATION_ACCESS_REVOKED');
  };
  const read = async () => {
    check();
    const cloud = await ports.snapshot();
    check();
    const actor = cloud.actors.find(item => item.externalId === botId && item.id === actorId);
    if (!cloud.enabled || cloud.selfDeviceId !== target || !actor ||
        (actor.homeDeviceId !== source && actor.homeDeviceId !== target))
      throw new Error('MIGRATION_HOME_CHANGED');
    return { actor, cloud };
  };
  let requested = verifyOnly;
  let writing = false;
  try {
    const initial = await read();
    if (!verifyOnly) {
      if (initial.actor.homeDeviceId !== source) return 'changed';
      const fresh = await ports.plan(botId);
      check();
      const moved = new Set(mappings.filter(m => m.moved).map(m => m.source));
      if (!sameDependencies(plan, fresh, moved)) return 'changed';
      const choices = await ports.choices(botId);
      check();
      if (choices.mode !== 'remote' || choices.homeDeviceId !== source ||
          !choices.targets.some(item => item.deviceId === target && item.online &&
            item.isSelf && !item.outdated && !item.projectAutomationNotice)) return 'blocked';
      requested = true;
      const result = await ports.send(botId, target);
      check();
      if (!result.ok && result.code !== 'REMOTE_RESULT_UNKNOWN')
        return result.code === 'BUSY' ? 'busy' : 'blocked';
    }
    let resumed = false;
    let ready = await read();
    for (let attempt = 0; !arrived(ready.actor, ready.cloud) && attempt < 15; attempt++) {
      if (ready.actor.profileFailure || (ready.actor.homeDeviceId === target && ready.actor.restoreReport?.incomplete))
        return 'review';
      if (!resumed && ready.actor.homeDeviceId === target && ready.actor.needsModelSetup &&
          ready.cloud.demotedBotIds.includes(botId)) {
        resumed = true;
        const result = await ports.resumeLocal(botId, target, actorId);
        check();
        if (!result.ok && result.code !== 'BUSY') return 'pending';
      } else {
        await ports.wait();
      }
      ready = await read();
    }
    if (!arrived(ready.actor, ready.cloud)) return 'pending';
    const choices = await ports.choices(botId);
    check();
    if (choices.mode !== 'local' || choices.homeDeviceId !== target) return 'pending';
    const assertHere = async () => {
      const state = await read();
      if (!arrived(state.actor, state.cloud)) throw new Error('MIGRATION_HOME_CHANGED');
    };
    const local = (row: BotProjectOption, path: string) => !row.deviceId && row.available && row.path === path;
    const original = (row: BotProjectOption, path: string) =>
      row.deviceId === source && row.linked && row.path === path;
    writing = true;
    let options = await ports.list(botId);
    check();
    for (const item of mappings) {
      const targets = options.filter(row => local(row, item.destination));
      const origins = options.filter(row => original(row, item.source));
      if (targets.length !== 1 || (!targets[0].linked && origins.length !== 1) || origins.length > 1)
        return 'review';
    }
    for (const item of mappings) {
      const destination = options.find(row => local(row, item.destination));
      if (!destination) return 'review';
      if (!destination.linked) {
        if (!options.some(row => original(row, item.source))) return 'review';
        await assertHere();
        check();
        options = await ports.link(botId, destination.id, true);
        check();
      }
      if (!options.some(row => local(row, item.destination) && row.linked)) return 'review';
      const old = options.find(row => original(row, item.source));
      if (item.moved && old) {
        await assertHere();
        check();
        options = await ports.link(botId, old.id, false);
        check();
      }
    }
    await assertHere();
    check();
    const final = await ports.list(botId);
    check();
    if (mappings.some(item => !final.some(row => local(row, item.destination) && row.linked) ||
        (item.moved && final.some(row => original(row, item.source))))) return 'review';
    const { actor } = ready;
    return plan.unavailable || actor.needsModelSetup || actor.arrivalNotices?.length ||
      actor.restoreReport?.missingModelAtArrival || actor.restoreReport?.missingAttachments ||
      actor.restoreReport?.hasMoreOlder ? 'review' : 'linked';
  } catch {
    return writing ? 'review' : requested ? 'pending' : 'blocked';
  }
}
