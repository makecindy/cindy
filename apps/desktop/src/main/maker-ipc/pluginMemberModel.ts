import type { Effort } from '@cindy/maker-core';

type Route = {
  agentKind: 'cc' | 'codex' | 'pi';
  model: string;
  providerId: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
};
type Request = { companionId: string; taskId?: string; project?: string; workerSessionId?: string; route: Route };
type Target = { id: string; name: string };
type Profile = {
  agentKind: string;
  model: string;
  providerId: string | null;
  effort: string | null;
  fastMode: boolean | 'ultrafast';
  agentDeviceId?: string | null;
};
type Dependencies = {
  companion(id: string): Promise<Target>;
  projects(id: string): Promise<Array<{ path: string; available: boolean }>>;
  tasks(path: string): Promise<Array<{ id: string; title: string | null; archived: boolean }>>;
  worker(lead: string, id: string): Promise<string | null>;
  read(id: string): Promise<{ generation: number; profile: Profile }>;
  confirm(target: string, from: string, to: string): Promise<boolean>;
  write(
    id: string,
    generation: number,
    patch: {
      harness?: 'claude-code' | 'codex' | 'pi';
      agentDeviceId?: null;
      model: string;
      providerId: string;
      effort?: Effort | null;
      fastMode?: boolean | 'ultrafast';
    },
    beforeMutation: () => Promise<void>,
  ): Promise<
    { ok: true; status: 'applied' | 'deferred'; effectiveProfile: Profile } | { ok: false; errorCode: string }
  >;
  guard(): void;
};

const valid = (x: unknown): x is string =>
  typeof x === 'string' &&
  x.length <= 4096 &&
  !!x.trim() &&
  !Array.from(x).some((character) => character.charCodeAt(0) < 32) &&
  !/[\u007f\u202a-\u202e\u2066-\u2069]/u.test(x);

export function parseMemberModel(value: unknown): Request | null {
  const r = value as Partial<Request> | null;
  if (!r || !valid(r.companionId) || (!r.taskId && !r.workerSessionId)) return null;
  if ((r.taskId !== undefined || r.project !== undefined) && (!valid(r.taskId) || !valid(r.project))) return null;
  if (r.workerSessionId !== undefined && !valid(r.workerSessionId)) return null;
  const v = r.route;
  if (
    !v ||
    !['cc', 'codex', 'pi'].includes(v.agentKind) ||
    !valid(v.model) ||
    v.model.length > 256 ||
    !valid(v.providerId) ||
    v.providerId.length > 256 ||
    (v.effort !== undefined &&
      !['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(v.effort)) ||
    (v.fastMode !== undefined && typeof v.fastMode !== 'boolean' && v.fastMode !== 'ultrafast') ||
    Object.keys(v).some((key) => !['agentKind', 'model', 'providerId', 'effort', 'fastMode'].includes(key))
  )
    return null;
  return {
    companionId: r.companionId,
    project: r.project,
    taskId: r.taskId,
    workerSessionId: r.workerSessionId,
    route: v,
  };
}

export async function changeMemberModel(r: Request, d: Dependencies) {
  const unavailable = (): never => {
    throw Error('TARGET_UNAVAILABLE');
  };
  const resolve = async () => {
    d.guard();
    const bot = await d.companion(r.companionId);
    let lead = bot.id;
    let name = bot.name;
    if (r.taskId && r.project) {
      const projects = await d.projects(r.companionId);
      if (!projects.some((p) => p.available && p.path === r.project)) unavailable();
      const task = (await d.tasks(r.project)).find((t) => t.id === r.taskId && !t.archived) ?? unavailable();
      lead = task.id;
      name += ' / ' + (task.title || task.id);
    }
    const id = r.workerSessionId ?? lead;
    if (r.workerSessionId && (id === lead || (await d.worker(lead, id)) !== id)) unavailable();
    d.guard();
    return { id, lead, name, owner: bot.id };
  };
  const target = await resolve();
  const check = async () => {
    const next = await resolve();
    if (next.owner !== target.owner || next.id !== target.id || next.lead !== target.lead) unavailable();
  };
  const { generation, profile } = await d.read(target.id);
  if (profile.agentKind === 'acp' || profile.agentDeviceId) return { status: 'unsupported' as const };
  const v = r.route;
  const harness = v.agentKind === 'cc' ? 'claude-code' : v.agentKind;
  const display = (p: Partial<Profile>) =>
    [
      p.agentKind,
      p.model,
      p.providerId,
      p.effort,
      p.fastMode === 'ultrafast' ? 'UltraFast' : p.fastMode ? 'Fast' : '',
    ]
      .filter(Boolean)
      .join(' · ');
  d.guard();
  if (!(await d.confirm([target.name, r.project, target.id].filter(Boolean).join(' / '), display(profile), display({ ...v, agentKind: harness }))))
    return { status: 'cancelled' as const };
  await check();
  const result = await d.write(
    target.id,
    generation,
    {
      ...(harness !== profile.agentKind ? { harness, agentDeviceId: null } : {}),
      providerId: v.providerId,
      model: v.model,
      ...(v.effort !== undefined ? { effort: (v.effort || null) as Effort | null } : {}),
      ...(v.fastMode !== undefined ? { fastMode: v.fastMode } : {}),
    },
    check,
  );
  d.guard();
  if (!result.ok) return { status: 'failed' as const, code: result.errorCode };
  return { status: result.status, actual: display(result.effectiveProfile) };
}
