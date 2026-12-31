export const ORCA_MEMBER_WRITE_V1 = 'orca-member-write-v1';
export const ORCA_MEMBER_DAEMON_ROUTE = 'orca-member-daemon-route';
export function supportsOrcaMemberWrites(capabilities?: readonly string[]) {
  return Array.isArray(capabilities) && capabilities.some(cap => cap === ORCA_MEMBER_WRITE_V1 || cap === ORCA_MEMBER_DAEMON_ROUTE);
}
export function isOrcaMemberWrite(channel: string) {
  return channel === 'maker:mark-orca-role' || channel === 'maker:worker:switch-focus' || channel === 'maker:worker:update';
}
export const ORCA_WORKER_ROLES_GET = "maker:worker-roles:get";
export const ORCA_WORKER_ROLES_APPLY = "maker:worker-roles:apply";
export const ORCA_WORKER_PERMISSION_PREFERENCE = "maker:worker-permission-preference";
export const ORCA_WORKER_PREFS_WINDOW_UNAVAILABLE = 'worker-prefs-window-unavailable';

export function isOrcaWorkerPrefsWindowUnavailable(error: unknown): boolean {
  return error instanceof Error
    && error.message.endsWith(`[PRECONDITION_FAILED] ${ORCA_WORKER_PREFS_WINDOW_UNAVAILABLE}`);
}

export const ORCA_WORKER_ROLE_NAME_MAX_LENGTH = 32;
export const ORCA_WORKER_ROLE_TASK_MAX_LENGTH = 2000;
export const ORCA_WORKER_ROLES_MAX = 32;
const ID_MAX_LENGTH = 512;

export type OrcaWorkerRolePermission = "auto" | "bypassPermissions";

export interface OrcaWorkerPermissionPreference {
  defaultMode: OrcaWorkerRolePermission;
  override: OrcaWorkerRolePermission | null;
  canSkipFullAccessConfirmation?: true;
  followsLeadPermissionDefault?: true;
}

export function parseOrcaWorkerPermissionPreference(value: unknown): OrcaWorkerPermissionPreference | null {
  if (!value || typeof value !== 'object') return null;
  const { defaultMode, override, canSkipFullAccessConfirmation, followsLeadPermissionDefault } = value as Partial<OrcaWorkerPermissionPreference>;
  const valid = (mode: unknown) => mode === 'auto' || mode === 'bypassPermissions';
  if (!valid(defaultMode) || (override !== null && !valid(override))) return null;
  return {
    defaultMode, override,
    ...(canSkipFullAccessConfirmation === true ? { canSkipFullAccessConfirmation } : {}),
    ...(followsLeadPermissionDefault === true ? { followsLeadPermissionDefault } : {}),
  };
}

export interface OrcaWorkerRoleModel {
  agent: "codex" | "claude-code" | "pi";
  agentDeviceId: string | null;
  model: string;
  effort: string;
  fast: boolean | "ultrafast";
  providerId: string | null;
  modelGroup?: string;
  routeTaskEffort?: string | null;
}

export interface OrcaWorkerRolePluginEngine {
  providerId: string;
  model: string;
  effort?: string;
  fast?: true | "ultrafast";
  agentDeviceId: string | null;
  modelGroup?: string;
  routeTaskEffort?: string | null;
}

export interface OrcaWorkerRoleEntry {
  role: string;
  task?: string;
  permission?: OrcaWorkerRolePermission;
  model?: OrcaWorkerRoleModel;
  pluginEngine?: OrcaWorkerRolePluginEngine;
  modelGroup?: string;
  routeTaskEffort?: string | null;
}

export type OrcaWorkerRoleAgent = OrcaWorkerRoleModel["agent"];

export interface OrcaWorkerAgentModel {
  model: string;
  effort: string;
  fast: boolean | "ultrafast";
  providerId: string | null;
}

export interface OrcaWorkerDefaults {
  agent: OrcaWorkerRoleAgent;
  permission: OrcaWorkerRolePermission;
  agents: Record<OrcaWorkerRoleAgent, OrcaWorkerAgentModel>;
  model?: OrcaWorkerRoleModel;
  pluginEngine?: OrcaWorkerRolePluginEngine;
  modelGroup?: string;
  routeTaskEffort?: string | null;
}

export interface OrcaWorkerRoles {
  roles: OrcaWorkerRoleEntry[];
  defaults?: OrcaWorkerDefaults;
}

export interface OrcaWorkerChoice {
  agent: OrcaWorkerRoleAgent;
  agentModel?: OrcaWorkerAgentModel;
  route?: OrcaWorkerRoleModel | null;
  pluginEngine?: OrcaWorkerRolePluginEngine | null;
  modelGroup?: string | null;
  routeTaskEffort?: string | null;
}

export type OrcaWorkerRolesMutation =
  | ({ kind: "remember"; choice?: OrcaWorkerChoice } & OrcaWorkerRoleEntry)
  | { kind: "forget"; role: string };

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid worker roles payload");
  return value as Record<string, unknown>;
}

function roleName(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid worker role");
  const role = value.trim();
  if (!role || role.length > ORCA_WORKER_ROLE_NAME_MAX_LENGTH)
    throw new Error("Invalid worker role");
  return role;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > ID_MAX_LENGTH)
    throw new Error("Invalid worker role model");
  return value;
}

const AGENTS: readonly OrcaWorkerRoleAgent[] = ["codex", "claude-code", "pi"];

function agentKind(value: unknown): OrcaWorkerRoleAgent {
  if (!AGENTS.includes(value as OrcaWorkerRoleAgent)) throw new Error("Invalid worker role model");
  return value as OrcaWorkerRoleAgent;
}

function parseAgentModel(value: unknown): OrcaWorkerAgentModel {
  const raw = record(value);
  if (typeof raw.effort !== "string" || raw.effort.length > ID_MAX_LENGTH)
    throw new Error("Invalid worker role model");
  return {
    model: id(raw.model),
    effort: raw.effort,
    fast: raw.fast === "ultrafast" ? "ultrafast" : raw.fast === true,
    providerId: raw.providerId === null ? null : id(raw.providerId),
  };
}

function routeTaskEffortFields(raw: Record<string, unknown>): { routeTaskEffort?: string | null } {
  const effort = raw.routeTaskEffort;
  return typeof raw.modelGroup === "string" && (effort === null || typeof effort === "string" && effort.length <= 32)
    ? { routeTaskEffort: effort } : {};
}

function parseModel(value: unknown): OrcaWorkerRoleModel {
  const raw = record(value);
  return {
    agent: agentKind(raw.agent),
    agentDeviceId: raw.agentDeviceId === null ? null : id(raw.agentDeviceId),
    ...parseAgentModel(raw),
    ...(raw.modelGroup === undefined || raw.modelGroup === null ? {} : { modelGroup: id(raw.modelGroup) }),
    ...routeTaskEffortFields(raw),
  };
}

function parsePluginEngine(value: unknown): OrcaWorkerRolePluginEngine {
  const raw = record(value);
  if (raw.effort !== undefined && raw.effort !== null && (typeof raw.effort !== "string" || raw.effort.length > ID_MAX_LENGTH))
    throw new Error("Invalid worker role plugin engine");
  const effort = typeof raw.effort === "string" && raw.effort.trim() ? raw.effort.trim() : undefined;
  return {
    providerId: id(raw.providerId),
    model: id(raw.model),
    agentDeviceId: raw.agentDeviceId === null ? null : id(raw.agentDeviceId),
    ...(effort ? { effort } : {}),
    ...(raw.fast === true || raw.fast === "ultrafast" ? { fast: raw.fast } : {}),
    ...(raw.modelGroup === undefined || raw.modelGroup === null ? {} : { modelGroup: id(raw.modelGroup) }),
    ...routeTaskEffortFields(raw),
  };
}

function parsePermission(value: unknown): OrcaWorkerRolePermission {
  if (value !== "auto" && value !== "bypassPermissions") throw new Error("Invalid worker permission");
  return value;
}

function assertSingleRoute(routes: ReadonlyArray<unknown>): void {
  let count = 0;
  for (const item of routes) {
    if (item !== undefined && item !== null) count += 1;
  }
  if (count > 1) throw new Error("Conflicting worker role model routes");
}

function parseDefaults(value: unknown): OrcaWorkerDefaults {
  const raw = record(value);
  const agents = record(raw.agents);
  const model = raw.model === undefined || raw.model === null ? undefined : parseModel(raw.model);
  const pluginEngine =
    raw.pluginEngine === undefined || raw.pluginEngine === null ? undefined : parsePluginEngine(raw.pluginEngine);
  const modelGroup =
    raw.modelGroup === undefined || raw.modelGroup === null ? undefined : id(raw.modelGroup);
  assertSingleRoute([model, pluginEngine, modelGroup]);
  return {
    agent: agentKind(raw.agent),
    permission: parsePermission(raw.permission),
    agents: {
      codex: parseAgentModel(agents.codex),
      "claude-code": parseAgentModel(agents["claude-code"]),
      pi: parseAgentModel(agents.pi),
    },
    ...(model ? { model } : {}),
    ...(pluginEngine ? { pluginEngine } : {}),
    ...(modelGroup ? { modelGroup } : {}),
    ...routeTaskEffortFields(raw),
  };
}

function parseChoice(value: unknown): OrcaWorkerChoice {
  const raw = record(value);
  const route = raw.route === undefined ? undefined : raw.route === null ? null : parseModel(raw.route);
  const pluginEngine = raw.pluginEngine === undefined
    ? undefined
    : raw.pluginEngine === null
      ? null
      : parsePluginEngine(raw.pluginEngine);
  const modelGroup = raw.modelGroup === undefined
    ? undefined
    : raw.modelGroup === null
      ? null
      : id(raw.modelGroup);
  assertSingleRoute([route, pluginEngine, modelGroup]);
  return {
    agent: agentKind(raw.agent),
    ...(raw.agentModel === undefined ? {} : { agentModel: parseAgentModel(raw.agentModel) }),
    ...(route === undefined ? {} : { route }),
    ...(pluginEngine === undefined ? {} : { pluginEngine }),
    ...(modelGroup === undefined ? {} : { modelGroup }),
    ...routeTaskEffortFields(raw),
  };
}

function parseEntry(value: unknown): OrcaWorkerRoleEntry {
  const raw = record(value);
  const task =
    typeof raw.task === "string" &&
    raw.task.trim() !== "" &&
    raw.task.length <= ORCA_WORKER_ROLE_TASK_MAX_LENGTH
      ? raw.task
      : undefined;
  const permission =
    raw.permission === "auto" || raw.permission === "bypassPermissions"
      ? raw.permission
      : undefined;
  const model = raw.model === undefined || raw.model === null ? undefined : parseModel(raw.model);
  const pluginEngine =
    raw.pluginEngine === undefined || raw.pluginEngine === null ? undefined : parsePluginEngine(raw.pluginEngine);
  const modelGroup =
    raw.modelGroup === undefined || raw.modelGroup === null ? undefined : id(raw.modelGroup);
  assertSingleRoute([model, pluginEngine, modelGroup]);
  return {
    role: roleName(raw.role),
    ...(task !== undefined ? { task } : {}),
    ...(permission ? { permission } : {}),
    ...(model ? { model } : {}),
    ...(pluginEngine ? { pluginEngine } : {}),
    ...(modelGroup ? { modelGroup } : {}),
    ...routeTaskEffortFields(raw),
  };
}

export function parseOrcaWorkerRoles(value: unknown): OrcaWorkerRoles {
  const list = record(value).roles;
  if (!Array.isArray(list) || list.length > ORCA_WORKER_ROLES_MAX)
    throw new Error("Invalid worker roles payload");
  const roles = list.map(parseEntry);
  if (new Set(roles.map((entry) => entry.role)).size !== roles.length)
    throw new Error("Duplicate worker role");
  let defaults: OrcaWorkerDefaults | undefined;
  try {
    defaults = parseDefaults(record(value).defaults);
  } catch {
    defaults = undefined;
  }
  return { roles, ...(defaults ? { defaults } : {}) };
}

export function parseOrcaWorkerRolesMutation(value: unknown): OrcaWorkerRolesMutation {
  const raw = record(value);
  if (raw.kind === "forget") return { kind: "forget", role: roleName(raw.role) };
  if (raw.kind === "remember")
    return {
      kind: "remember",
      ...parseEntry(raw),
      ...(raw.choice === undefined ? {} : { choice: parseChoice(raw.choice) }),
    };
  throw new Error("Invalid worker roles mutation");
}
