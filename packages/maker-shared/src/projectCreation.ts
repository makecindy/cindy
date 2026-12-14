function hasRepositoryHostnamePrefix(text: string): boolean {
  const slash = text.indexOf("/");
  const host = slash >= 0 ? text.slice(0, slash) : "";
  return host.slice(1, -1).includes(".") && /^[\w.-]+$/.test(host);
}

export function isExplicitProjectRepositoryAddress(input: string): boolean {
  const text = input.trim();
  if (text.length > 4096) return false;
  return (
    /^(?:https?:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)/i.test(text) ||
    hasRepositoryHostnamePrefix(text)
  );
}

export function parseProjectRepository(
  input: string,
): { url: string; name: string } | null {
  let text = input.trim();
  if (!text || text.length > 4096 || /[\s\u0000-\u001f]/.test(text))
    return null;
  if (/^[\w.-]+\/[\w.-]+$/.test(text)) text = `https://github.com/${text}`;
  if (hasRepositoryHostnamePrefix(text)) text = `https://${text}`;
  const scp = /^([\w.-]+)@([\w.-]+):([^/].*)$/.exec(text);
  if (scp) text = `ssh://${scp[1]}@${scp[2]}/${scp[3]}`;
  try {
    if (/(?:^|\/)\.\.?(?:\/|$)/.test(decodeURIComponent(text))) return null;
    const url = new URL(text);
    if (
      !["https:", "http:", "ssh:"].includes(url.protocol) ||
      !url.hostname ||
      url.password ||
      (url.protocol !== "ssh:" && url.username) ||
      (url.protocol === "ssh:" &&
        url.username &&
        !/^[\w.-]+$/.test(url.username))
    )
      return null;
    const segments = decodeURIComponent(url.pathname)
      .split("/")
      .filter(Boolean);
    if (url.hostname.toLowerCase() === "github.com") segments.splice(2);
    else {
      const marker = segments.indexOf("-");
      if (marker >= 0) segments.splice(marker);
    }
    if (
      segments.length < (url.hostname.toLowerCase() === "github.com" ? 2 : 1) ||
      segments.some(
        (part) =>
          part === "." || part === ".." || /[\\\u0000-\u001f]/.test(part),
      )
    )
      return null;
    const name = segments.at(-1)!.replace(/\.git$/i, "");
    if (!name || name === "." || name === "..") return null;
    segments[segments.length - 1] = name + ".git";
    url.pathname = "/" + segments.map(encodeURIComponent).join("/");
    url.search = "";
    url.hash = "";
    return { url: url.toString(), name };
  } catch {
    return null;
  }
}

export function projectCreationFolderName(input: string): string {
  const name = input
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, "");
  return !name ||
    name === "." ||
    name === ".." ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)
    ? "Project"
    : name;
}

export function projectCreationDirectoryPreview(
  root: string | undefined,
  platform: string | undefined,
  name: string,
): string {
  const folder = projectCreationFolderName(name);
  if (!root) return folder;
  const windows = platform === "win32";
  const separator = windows ? "\\" : "/";
  let baseEnd = root.length;
  while (
    baseEnd > 0 &&
    (root.charCodeAt(baseEnd - 1) === 47 || (windows && root.charCodeAt(baseEnd - 1) === 92))
  ) {
    baseEnd -= 1;
  }
  const base = root.slice(0, baseEnd);
  return base + separator + folder;
}

export interface ProjectFolderAvailability {
  requestedPath: string;
  availablePath: string;
  existingKind: "directory" | "other" | null;
}

export type ProjectCloneProgressPhase =
  | "connecting"
  | "enumerating"
  | "counting"
  | "compressing"
  | "receiving"
  | "resolving"
  | "checkout"
  | "filtering";

export interface ProjectCloneProgress {
  phase: ProjectCloneProgressPhase;
  percent?: number;
  done?: number;
  total?: number;
  bytes?: number;
  bytesText?: string;
  rateText?: string;
}

export const PROJECT_IMPORT_GIT_MISSING_DETAIL =
  "Git was not found on this computer.\nInstall Git and try again.";
export const PROJECT_IMPORT_GIT_MISSING_MESSAGE = PROJECT_IMPORT_GIT_MISSING_DETAIL.replace("\n", " ");

export type ProjectImportFailureReason =
  | "git_missing"
  | "stalled_timeout"
  | "timeout"
  | "auth_failed"
  | "not_found"
  | "network_error"
  | "disk_full"
  | "directory_not_empty"
  | "cancelled"
  | "unknown";

export type ProjectImportJobStatus = "cloning" | "cancelling" | "completed" | "failed";

export interface ProjectImportJob {
  id: string;
  name: string;
  icon: string | null;
  repositoryUrl: string;
  directory: string;
  explicitDirectory?: string;
  directories?: readonly import("./projectDirectories.js").ProjectDirectory[];
  notificationsMuted?: boolean;
  shallow?: boolean;
  status: ProjectImportJobStatus;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  progress?: ProjectCloneProgress;
  createdProjectKey?: string;
  errorCode?: ProjectImportFailureReason;
  errorDetail?: string;
}

export interface ProjectImportsChangedPayload {
  jobs: readonly ProjectImportJob[];
}

const VALID_CLONE_PHASES: ReadonlySet<string> = new Set([
  "connecting",
  "enumerating",
  "counting",
  "compressing",
  "receiving",
  "resolving",
  "checkout",
  "filtering",
]);

const VALID_FAILURE_REASONS: ReadonlySet<string> = new Set([
  "stalled_timeout",
  "timeout",
  "auth_failed",
  "not_found",
  "network_error",
  "disk_full",
  "directory_not_empty",
  "cancelled",
  "unknown",
]);

const VALID_JOB_STATUSES: ReadonlySet<string> = new Set([
  "cloning",
  "cancelling",
  "completed",
  "failed",
]);

function parseCloneProgress(raw: unknown): ProjectCloneProgress | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.phase !== "string" || !VALID_CLONE_PHASES.has(record.phase)) {
    return undefined;
  }
  const progress: ProjectCloneProgress = {
    phase: record.phase as ProjectCloneProgressPhase,
  };
  if (typeof record.percent === "number" && Number.isFinite(record.percent) && record.percent >= 0 && record.percent <= 100) {
    progress.percent = Math.round(record.percent);
  }
  if (typeof record.done === "number" && Number.isFinite(record.done) && record.done >= 0) {
    progress.done = Math.floor(record.done);
  }
  if (typeof record.total === "number" && Number.isFinite(record.total) && record.total >= 0) {
    progress.total = Math.floor(record.total);
  }
  if (typeof record.bytes === "number" && Number.isFinite(record.bytes) && record.bytes >= 0) {
    progress.bytes = record.bytes;
  }
  if (typeof record.bytesText === "string" && record.bytesText.length > 0 && record.bytesText.length <= 48) {
    progress.bytesText = record.bytesText;
  }
  if (typeof record.rateText === "string" && record.rateText.length > 0 && record.rateText.length <= 48) {
    progress.rateText = record.rateText;
  }
  return progress;
}

export function parseProjectImportJob(raw: unknown): ProjectImportJob | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    !record.id ||
    record.id.length > 128 ||
    typeof record.name !== "string" ||
    record.name.length > 160 ||
    (record.icon !== null && typeof record.icon !== "string") ||
    typeof record.repositoryUrl !== "string" ||
    !record.repositoryUrl ||
    record.repositoryUrl.length > 4096 ||
    typeof record.directory !== "string" ||
    !record.directory ||
    record.directory.length > 4096 ||
    typeof record.status !== "string" ||
    !VALID_JOB_STATUSES.has(record.status) ||
    typeof record.startedAt !== "number" ||
    !Number.isFinite(record.startedAt) ||
    typeof record.updatedAt !== "number" ||
    !Number.isFinite(record.updatedAt)
  ) {
    return null;
  }
  const progress = parseCloneProgress(record.progress);
  const job: ProjectImportJob = {
    id: record.id,
    name: record.name,
    icon: record.icon,
    repositoryUrl: record.repositoryUrl,
    directory: record.directory,
    status: record.status as ProjectImportJobStatus,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
  };
  if (typeof record.explicitDirectory === "string" && record.explicitDirectory.length > 0 && record.explicitDirectory.length <= 4096) {
    job.explicitDirectory = record.explicitDirectory;
  }
  if (Array.isArray(record.directories)) {
    const dirs: Array<{ path: string; access: "read" | "write" }> = [];
    for (const item of record.directories.slice(0, 10)) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { path?: unknown }).path === "string" &&
        ((item as { access?: unknown }).access === "read" || (item as { access?: unknown }).access === "write")
      ) {
        dirs.push({
          path: (item as { path: string }).path,
          access: (item as { access: "read" | "write" }).access,
        });
      }
    }
    if (dirs.length) job.directories = dirs;
  }
  if (typeof record.notificationsMuted === "boolean") {
    job.notificationsMuted = record.notificationsMuted;
  }
  if (typeof record.shallow === "boolean") {
    job.shallow = record.shallow;
  }
  if (typeof record.finishedAt === "number" && Number.isFinite(record.finishedAt)) {
    job.finishedAt = record.finishedAt;
  }
  if (progress) job.progress = progress;
  if (typeof record.createdProjectKey === "string" && record.createdProjectKey.length > 0 && record.createdProjectKey.length <= 4096) {
    job.createdProjectKey = record.createdProjectKey;
  }
  if (typeof record.errorCode === "string" && VALID_FAILURE_REASONS.has(record.errorCode)) {
    job.errorCode = record.errorCode as ProjectImportFailureReason;
  }
  if (job.status === "failed" && job.errorCode === "unknown" && record.errorDetail === PROJECT_IMPORT_GIT_MISSING_DETAIL) {
    job.errorCode = "git_missing";
  } else if (typeof record.errorDetail === "string" && record.errorDetail.length > 0) {
    job.errorDetail = record.errorDetail.slice(0, 300);
  }
  return job;
}

export function parseProjectImportJobs(raw: unknown): ProjectImportJob[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { jobs?: unknown }).jobs)
      ? (raw as { jobs: unknown[] }).jobs
      : [];
  const parsed: ProjectImportJob[] = [];
  for (const item of list.slice(0, 64)) {
    const job = parseProjectImportJob(item);
    if (job) parsed.push(job);
  }
  return parsed;
}

const IMPORT_JOB_STATUS_RANK: Record<ProjectImportJobStatus, number> = {
  cloning: 0,
  cancelling: 1,
  failed: 2,
  completed: 2,
};

export function mergeProjectImportJobState(
  existing: ProjectImportJob | undefined,
  incoming: ProjectImportJob,
): ProjectImportJob {
  if (!existing) return incoming;
  const existingRank = IMPORT_JOB_STATUS_RANK[existing.status];
  const incomingRank = IMPORT_JOB_STATUS_RANK[incoming.status];
  if (existingRank > incomingRank) return existing;
  if (incomingRank > existingRank) return incoming;
  if (existing.updatedAt > incoming.updatedAt) return existing;
  if (incoming.updatedAt > existing.updatedAt) return incoming;
  if (existing.finishedAt !== undefined && incoming.finishedAt === undefined) return existing;
  if (incoming.finishedAt !== undefined && existing.finishedAt === undefined) return incoming;
  return existing;
}

export type ProjectSettingsSaveErrorKey =
  | "importErrors.gitMissing"
  | "importErrors.tooManyImports"
  | "importErrors.directoryNotEmpty"
  | "importErrors.stalledTimeout"
  | "importErrors.timeout"
  | "createFailed"
  | "failed";

export function classifyProjectSettingsSaveErrorKey(
  message: string,
  options: { create: boolean; isRepositoryImport: boolean },
): ProjectSettingsSaveErrorKey {
  if (options.isRepositoryImport) {
    if (
      message === PROJECT_IMPORT_GIT_MISSING_MESSAGE ||
      message === `[PRECONDITION_FAILED] ${PROJECT_IMPORT_GIT_MISSING_MESSAGE}`
    ) {
      return "importErrors.gitMissing";
    }
    if (/too many (?:project|repository) imports/i.test(message)) {
      return "importErrors.tooManyImports";
    }
    if (/directory already exists and is not empty|empty directory/i.test(message)) {
      return "importErrors.directoryNotEmpty";
    }
    if (/clone stalled|no clone progress/i.test(message)) {
      return "importErrors.stalledTimeout";
    }
    if (/clone timed out/i.test(message)) {
      return "importErrors.timeout";
    }
  }
  return options.create ? "createFailed" : "failed";
}
