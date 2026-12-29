export const TASK_MIGRATION_CHANNEL = "maker:task-copy";
export const TASK_MIGRATION_LOCAL_CHANNEL = "task-copy:request";
export const TASK_MIGRATION_MAX_FILES = 500_000;
export const TASK_MIGRATION_ESTIMATE_TIMEOUT_MS = 3 * 60_000;
export const TASK_MIGRATION_RECEIVE_TIMEOUT_MS = 30 * 60_000;
export const TASK_MIGRATION_MAX_TRANSCRIPTS = 256;
export const PROJECT_READ_BYTES = 512 * 1024;
export interface MigrationFileRef {
  ref: string;
  size: number;
  sha256: string;
}
export type MigrationFile = MigrationFileRef | { size: number; parts: MigrationFileRef[] };
export interface MigrationResources {
  transferBytes: number;
  unpackedBytes: number;
  contextBytes: number;
  manifestBytes: number;
  repositoryBytes: number;
  entries: number;
  transcriptBytes?: number;
}
export interface MigrationFiles {
  session: MigrationFile;
  workspace: MigrationFile;
  manifest: MigrationFile;
  repository?: MigrationFile;
  additionalWorkspaces?: Array<{
    workspace: MigrationFile;
    repository?: MigrationFile;
  }>;
  transcripts?: MigrationFile[];
}
export interface TaskMoveOptions {
  autoContinue: boolean;
  whenRunning?: "wait" | "stop";
}
export type TaskMoveBindingKind = "schedule" | "goal" | "share" | "im" | "bot-route";
export type TaskMoveBindingReason = "webhook" | "script" | "teammate" | "failed";
export interface TaskMoveBinding {
  kind: TaskMoveBindingKind;
  name?: string;
  moves?: true;
  reason?: TaskMoveBindingReason;
}
export interface ProjectDeltaArchive {
  file: MigrationFile;
  iv: string;
  tag: string;
}
export interface ProjectTransferStats {
  payloadBytes?: number;
  avoidedBytes?: number;
  manifestOnly?: true;
  resumedBytes: number;
  paths: Array<"direct" | "relay">;
}
export const PROJECT_OMISSION_KINDS = [
  "companion", "feishu", "plugin", "scheduler", "remote", "other", "exportFailed", "worker",
] as const;
export type ProjectOmissions = Partial<Record<(typeof PROJECT_OMISSION_KINDS)[number], number>>;
export interface ProjectCompanionPlan {
  botId: string;
  projects: string[];
  unavailable: number;
  connectionCount: number;
  models?: string[];
  mcp: string[];
  workspace: boolean;
}

export interface ProjectCopyReport {
  environment?: {
    sourceCli?: boolean;
    found?: string[];
    targetCli: boolean;
    configFiles: number;
    mcpFiles: number;
  };
  sessionContext?: {
    native: number;
    replay: number;
    remote: number;
    messages: number;
    mediaReferences: number;
    models: string[];
  };
  verification?: "verified" | "changed" | "incomplete" | "merged" | "unavailable";
  checkedSessions?: number;
  matchedNotes?: number;
  matchedWorkers?: number;
  checkedEntries?: number;
  totalEntries?: number;
  gitHistory?: { branches: number; tags: number; stash: number; missing: number };
  moveProblem?: "targetChanged" | "checkFailed" | "upgrade" | "unconfirmed";
  missingTools?: string[];
  canMove?: true;
  sourceFiles?: "kept" | "trashed" | "unknown";
  omitted?: ProjectOmissions;
  inventoryUnknown?: true;
  transfer?: ProjectTransferStats;
  source: string;
  destination: string;
  token?: string;
  missing: number;
  added: number;
  identical: number;
  localOnly: number;
  conflicts: string[];
  skipped: string[];
  sessions: number;
  restored: number;
  unchanged: number;
  workers: number;
  memory: number;
  worktrees: number;
  repositoryConflict: boolean;
  modelRequired?: true;
  complete: boolean;
}
export interface ProjectChoice {
  source: string;
  target: string | null;
}
export interface ProjectOffer {
  pullToken?: string;
  moveToken?: string;
  transfer?: ProjectTransferStats;
  source: string;
  file?: MigrationFile;
  error?: string;
}
export interface ProjectComparisonResult {
  source: string;
  report?: ProjectCopyReport;
  error?: string;
}
export const PROJECT_BATCH_LIMIT = 16;
export type ProjectCopyRequest =
  | { action: "project-batch"; deviceId: string; choices: ProjectChoice[]; transferIds?: string[] }
  | { action: "project-offers"; receiverGit?: false; projectHistory?: true; projectReplay?: true; projectDelta?: true; confirmMove?: true; sources: string[]; transferIds?: string[]; pull?: true }
  | { action: "project-read"; token: string; ticket: string; offset: number }
  | { action: "project-delta"; token: string; tree: number; mask: string }
  | { action: "project-release"; token: string }
  | { action: "project-offer"; receiverGit?: false; source: string }
  | { action: "project-preview"; deviceId: string; source: string; target: string | null }
  | { action: "project-confirm"; token: string }
  | { action: "project-finish"; token: string }
  | { action: "project-apply"; moveFiles?: true; token: string; resolution: "keep" | "separate" | "merge" }
  | { action: "project-discard"; token: string };
export type TaskMigrationRequest =
  | ProjectCopyRequest
  | {
      action: "preflight";
      targetProject: string | null;
      resources: MigrationResources;
    }
  | { action: "caps"; peerMove?: 1; projectCompanion?: string; projectTools?: true }
  | { action: "move-project"; sessionId: string; workingDir: string | null }
  | {
      action: "start";
      sessionId: string;
      targetDeviceId: string;
      targetProject?: string | null;
      move?: TaskMoveOptions;
    }
  | {
      action: "status" | "retry" | "cancel" | "move-info";
      sessionId: string;
    }
  | { action: "estimate"; sessionId: string; changesOnly?: true }
  | {
      action: "receive";
      id: string;
      sourceSessionId: string;
      targetProject: string | null;
      files: MigrationFiles;
    }
  | { action: "receipt"; id: string; sourceSessionId: string }
  | { action: "cancel-receive"; id: string; sourceSessionId: string };
export interface TaskMigrationView {
  supported: true;
  projectCopy?: true;
  projectCompanions?: true;
  projectCompanion?: ProjectCompanionPlan;
  projectCli?: boolean;
  projectBatch?: true;
  projectResume?: true;
  projectPull?: true;
  projectDelta?: true;
  projectDeltaArchive?: ProjectDeltaArchive;
  projectBlock?: { offset: number; data: string };
  projectHistory?: true;
  projectReplay?: true;
  projectMoveConfirm?: true;
  projectCommitToken?: string;
  projectPaths?: Array<{source:string; relative:string[]}>;
  projectOffers?: ProjectOffer[];
  comparisons?: ProjectComparisonResult[];
  projectOffer?: MigrationFile;
  projectReport?: ProjectCopyReport;
  sourceFiles?: "kept" | "trashed" | "unknown";
  deviceId: string;
  projectMove?: {
    sessionId: string;
    workingDir: string | null;
    projectDir?: string | null;
    workspaceKind: string;
  };
  stage?: "preparing" | "transferring" | "complete" | "cancelled" | "receiving" | "active";
  estimate?: { fileCount: number; bytes: number; changesOnly?: { commits: number } };
  copyEstimate?: true;
  running?: boolean;
  cancellable?: true;
  cancelling?: true;
  progress?: {
    phase: "sending" | "finishing";
    sentBytes: number;
    totalBytes: number;
    bytesPerSecond: number;
  };
  targetDeviceId?: string;
  targetSessionId?: string;
  error?: string;
  errorPath?: string;
  skipped?: { total: number; entries: Array<{ path: string; code: string }> };
  projects?: string[];
  agents?: Array<"cc" | "codex" | "pi" | "acp">;
  acpProviders?: string[];
  teamMigration?: true;
  externalTranscripts?: true;
  gitMove?: true;
  errorSize?: { needed: number; limit: number };
  taskMove?: true;
  moving?: true;
  waitingForTurn?: true;
  confirming?: true;
  targetDeviceName?: string;
  pausedBindings?: TaskMoveBinding[];
  movedBindings?: TaskMoveBinding[];
  restoredBindings?: { schedules: string[]; goals: string[] };
  moveInfo?: {
    running: boolean;
    bindings: TaskMoveBinding[];
    blocked?: string;
  };
}

function parseMoveOptions(value: unknown): TaskMoveOptions | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("MIGRATION_INVALID_REQUEST");
  const move = value as Record<string, unknown>;
  if (
    typeof move.autoContinue !== "boolean" ||
    (move.whenRunning !== undefined && move.whenRunning !== "wait" && move.whenRunning !== "stop")
  )
    throw new Error("MIGRATION_INVALID_REQUEST");
  return {
    autoContinue: move.autoContinue,
    ...(move.whenRunning ? { whenRunning: move.whenRunning } : {}),
  };
}

export function parseTaskMigrationRequest(value: unknown): TaskMigrationRequest {
  if (!value || typeof value !== "object") throw new Error("MIGRATION_INVALID_REQUEST");
  const r = value as Record<string, unknown>;
  const id = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
  const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9-]{36}$/.test(v);
  const project = (v: unknown) =>
    v == null || (typeof v === "string" && v.length > 0 && v.length <= 4096 && !v.includes("\0"));
  if (
    r.action === "move-project" &&
    id(r.sessionId) &&
    r.workingDir !== undefined &&
    project(r.workingDir)
  )
    return {
      action: "move-project",
      sessionId: r.sessionId,
      workingDir: r.workingDir as string | null,
    };
  const gitRequirement = r.receiverGit === false ? { receiverGit: false as const } : {};
  if (r.action === "project-batch" || r.action === "project-offers") {
    const entries = r.action === "project-batch" ? r.choices : r.sources;
    if (!Array.isArray(entries) || !entries.length || entries.length > PROJECT_BATCH_LIMIT)
      throw new Error("MIGRATION_INVALID_REQUEST");
    const seen = new Set<string>();
    const choices: ProjectChoice[] = [];
    for (const entry of entries) {
      const source = r.action === "project-batch" ? entry?.source : entry;
      const target = r.action === "project-batch" ? entry?.target : null;
      if (
        typeof source !== "string" ||
        !project(source) ||
        seen.has(source) ||
        target === undefined ||
        !project(target)
      )
        throw new Error("MIGRATION_INVALID_REQUEST");
      seen.add(source);
      choices.push({ source, target });
    }
    const ids = r.transferIds;
    if (
      ids !== undefined &&
      (!Array.isArray(ids) ||
        ids.length !== choices.length ||
        new Set(ids).size !== ids.length ||
        !ids.every(uuid))
    )
      throw new Error("MIGRATION_INVALID_REQUEST");
    const transfer = ids ? { transferIds: ids as string[] } : {};
    if (r.action === "project-offers") {
      if (r.pull !== undefined && (r.pull !== true || !ids)) throw new Error("MIGRATION_INVALID_REQUEST");
      return {
        action: r.action, ...gitRequirement, sources: [...seen], ...transfer,
        ...(r.projectHistory === true ? { projectHistory: true as const } : {}),
        ...(r.projectHistory === true && r.projectReplay === true ? { projectReplay: true as const } : {}),
        ...(r.confirmMove === true && r.projectHistory === true && ids ? { confirmMove: true as const } : {}),
        ...(r.pull === true ? { pull: true as const } : {}),
        ...(r.pull === true && r.projectDelta === true ? { projectDelta: true as const } : {}),
      };
    }
    if (!id(r.deviceId)) throw new Error("MIGRATION_INVALID_REQUEST");
    return { action: r.action, deviceId: r.deviceId, choices, ...transfer };
  }
  if (r.action === "project-offer" && typeof r.source === "string" && project(r.source))
    return { action: r.action, ...gitRequirement, source: r.source };
  if (
    r.action === "project-preview" &&
    id(r.deviceId) &&
    typeof r.source === "string" &&
    project(r.source) &&
    r.target !== undefined &&
    project(r.target)
  )
    return {
      action: r.action,
      deviceId: r.deviceId,
      source: r.source,
      target: r.target as string | null,
    };
  if (
    r.action === "project-apply" &&
    uuid(r.token) &&
    (r.resolution === "keep" || r.resolution === "separate" || r.resolution === "merge")
  )
    return { action: r.action, token: r.token, resolution: r.resolution, ...(r.moveFiles === true ? { moveFiles: true as const } : {}) };
  if (r.action === "project-delta" && uuid(r.token) &&
      typeof r.tree === "number" && Number.isSafeInteger(r.tree) && r.tree >= 0 && r.tree < 128 &&
      typeof r.mask === "string" && r.mask.length <= Math.ceil(TASK_MIGRATION_MAX_FILES / 24) * 4 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(r.mask) && r.mask.length % 4 === 0)
    return { action: r.action, token: r.token, tree: r.tree, mask: r.mask };
  if (r.action === "project-read" && uuid(r.token) && uuid(r.ticket) &&
      typeof r.offset === "number" && Number.isSafeInteger(r.offset) && r.offset >= 0 &&
      r.offset % PROJECT_READ_BYTES === 0)
    return { action: r.action, token: r.token, ticket: r.ticket, offset: r.offset };
  if (r.action === "project-release" && uuid(r.token)) return { action: r.action, token: r.token };
  if ((r.action === "project-confirm" || r.action === "project-finish") && uuid(r.token))
    return { action: r.action, token: r.token };
  if (r.action === "project-discard" && uuid(r.token)) return { action: r.action, token: r.token };
  if (r.action === "caps") {
    if (r.projectCompanion !== undefined && !id(r.projectCompanion))
      throw new Error("MIGRATION_INVALID_REQUEST");
    return {
      action: "caps",
      ...(r.peerMove === 1 && { peerMove: 1 as const }),
      ...(r.projectCompanion && { projectCompanion: r.projectCompanion }),
      ...(r.projectTools === true && { projectTools: true as const }),
    };
  }
  if (
    r.action === "preflight" &&
    project(r.targetProject) &&
    r.resources &&
    typeof r.resources === "object"
  ) {
    const resources = r.resources as MigrationResources;
    for (const key of [
      "transferBytes",
      "unpackedBytes",
      "contextBytes",
      "manifestBytes",
      "repositoryBytes",
      "entries",
    ] as const)
      if (!Number.isSafeInteger(resources[key]) || resources[key] < 0)
        throw new Error("MIGRATION_INVALID_REQUEST");
    if (
      resources.transcriptBytes !== undefined &&
      (!Number.isSafeInteger(resources.transcriptBytes) || resources.transcriptBytes < 0)
    )
      throw new Error("MIGRATION_INVALID_REQUEST");
    return {
      action: "preflight",
      targetProject: (r.targetProject as string | null) ?? null,
      resources,
    };
  }

  if (r.action === "estimate" && id(r.sessionId))
    return {
      action: "estimate",
      sessionId: r.sessionId,
      ...(r.changesOnly === true ? { changesOnly: true as const } : {}),
    };
  if (["status", "retry", "cancel", "move-info"].includes(String(r.action)) && id(r.sessionId))
    return {
      action: r.action as "status" | "retry" | "cancel" | "move-info",
      sessionId: r.sessionId,
    };
  if (r.action === "start" && id(r.sessionId) && id(r.targetDeviceId) && project(r.targetProject)) {
    const move = parseMoveOptions(r.move);
    return {
      action: "start",
      sessionId: r.sessionId,
      targetDeviceId: r.targetDeviceId,
      targetProject: r.targetProject as string | null,
      ...(move ? { move } : {}),
    };
  }
  if (
    (r.action === "receipt" || r.action === "cancel-receive") &&
    uuid(r.id) &&
    id(r.sourceSessionId)
  )
    return { action: r.action, id: r.id, sourceSessionId: r.sourceSessionId };
  if (
    r.action === "receive" &&
    uuid(r.id) &&
    id(r.sourceSessionId) &&
    project(r.targetProject) &&
    r.files &&
    typeof r.files === "object"
  ) {
    const files = r.files as MigrationFiles;
    if (
      files.additionalWorkspaces !== undefined &&
      (!Array.isArray(files.additionalWorkspaces) ||
        files.additionalWorkspaces.some((entry) => !entry || typeof entry !== "object"))
    )
      throw new Error("MIGRATION_INVALID_REQUEST");
    if (
      files.transcripts !== undefined &&
      (!Array.isArray(files.transcripts) ||
        files.transcripts.length > TASK_MIGRATION_MAX_TRANSCRIPTS)
    )
      throw new Error("MIGRATION_INVALID_REQUEST");
    const allFiles = [
      files.session,
      files.workspace,
      files.manifest,
      ...(files.repository ? [files.repository] : []),
      ...(files.additionalWorkspaces ?? []).flatMap((entry) => [
        entry.workspace,
        ...(entry.repository ? [entry.repository] : []),
      ]),
      ...(files.transcripts ?? []),
    ];
    for (const file of allFiles) assertMigrationFile(file);
    return {
      action: "receive",
      id: r.id,
      sourceSessionId: r.sourceSessionId,
      targetProject: (r.targetProject as string | null) ?? null,
      files,
    };
  }
  throw new Error("MIGRATION_INVALID_REQUEST");
}

export function assertMigrationFile(file: MigrationFile): void {
  if (!file || !Number.isSafeInteger(file.size) || file.size <= 0)
    throw new Error("MIGRATION_INVALID_REQUEST");
  const parts = "parts" in file ? file.parts : [file];
  if (!Array.isArray(parts) || !parts.length) throw new Error("MIGRATION_INVALID_REQUEST");
  let size = 0;
  for (const part of parts) {
    if (
      !part ||
      typeof part.ref !== "string" ||
      part.ref.length > 16384 ||
      !Number.isSafeInteger(part.size) ||
      part.size <= 0 ||
      typeof part.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(part.sha256)
    )
      throw new Error("MIGRATION_INVALID_REQUEST");
    size += part.size;
  }
  if (!Number.isSafeInteger(size) || size !== file.size)
    throw new Error("MIGRATION_INVALID_REQUEST");
}
