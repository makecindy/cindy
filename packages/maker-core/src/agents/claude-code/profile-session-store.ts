import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  SessionStore,
  SessionKey,
  SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";
import { findClaudeSessionJsonl } from "./claude-projects-fs.js";
import {
  BufferedHandleWriter,
  forEachHandleLine,
} from "./jsonl-file-stream.js";

export const DEFAULT_MAX_CLAUDE_FORK_JSONL_BYTES = 128 * 1024 * 1024;
export const CLAUDE_SESSION_TOO_LARGE_CODE = "CLAUDE_SESSION_TOO_LARGE";

export interface ClaudeProfileSessionStoreOptions {
  maxLoadBytes?: number;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export class ClaudeSessionTooLargeError extends Error {
  readonly code = CLAUDE_SESSION_TOO_LARGE_CODE;
  readonly sizeBytes: number;
  readonly maxBytes: number;

  constructor(sizeBytes: number, maxBytes: number) {
    super(
      `Claude session history (${formatMiB(sizeBytes)}) exceeds the ${formatMiB(maxBytes)} in-process fork limit`,
    );
    this.name = "ClaudeSessionTooLargeError";
    this.sizeBytes = sizeBytes;
    this.maxBytes = maxBytes;
  }
}

export function isClaudeSessionTooLargeError(
  error: unknown,
): error is ClaudeSessionTooLargeError {
  if (error instanceof ClaudeSessionTooLargeError) return true;
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === CLAUDE_SESSION_TOO_LARGE_CODE
  );
}

export async function assertClaudeSessionJsonlWithinForkLimit(
  filePath: string,
  maxBytes = DEFAULT_MAX_CLAUDE_FORK_JSONL_BYTES,
): Promise<void> {
  const stat = await fs.stat(filePath);
  if (stat.size > maxBytes) {
    throw new ClaudeSessionTooLargeError(stat.size, maxBytes);
  }
}

export async function claudeProfileSessionStore(
  projectsRoot: string,
  sourceId: string,
  workingDir?: string,
  options?: ClaudeProfileSessionStoreOptions,
): Promise<SessionStore> {
  if (!/^[a-f0-9-]{36}$/i.test(sourceId))
    throw new Error("Invalid Claude session id");
  const source = await findClaudeSessionJsonl(
    sourceId,
    workingDir,
    projectsRoot,
  );
  if (!source) throw new Error("Claude session is unavailable in this account");
  const maxLoadBytes =
    options?.maxLoadBytes ?? DEFAULT_MAX_CLAUDE_FORK_JSONL_BYTES;
  const project = path.dirname(source);
  const filename = (key: SessionKey): string => {
    if (!/^[a-f0-9-]{36}$/i.test(key.sessionId))
      throw new Error("Invalid Claude session id");
    if (
      key.subpath &&
      (path.isAbsolute(key.subpath) ||
        key.subpath
          .split(/[\\/]/)
          .some((part) => part === ".." || part === "."))
    )
      throw new Error("Invalid Claude session subpath");
    return key.subpath
      ? path.join(project, key.sessionId, key.subpath)
      : path.join(project, `${key.sessionId}.jsonl`);
  };
  return {
    async load(key) {
      const file = filename(key);
      let handle: fs.FileHandle;
      try {
        handle = await fs.open(file, "r");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      const entries: SessionStoreEntry[] = [];
      let loadedBytes = 0;
      try {
        const stat = await handle.stat();
        if (stat.size > maxLoadBytes) {
          throw new ClaudeSessionTooLargeError(stat.size, maxLoadBytes);
        }
        let malformedTailError: unknown;
        const passSummary = await forEachHandleLine(
          handle,
          (rawLine, _index, isLast) => {
            loadedBytes += rawLine.length + (isLast ? 0 : 1);
            if (loadedBytes > maxLoadBytes) {
              throw new ClaudeSessionTooLargeError(loadedBytes, maxLoadBytes);
            }
            const line = rawLine.toString("utf8");
            if (!line.trim()) return;
            try {
              entries.push(JSON.parse(line) as SessionStoreEntry);
            } catch (error) {
              if (isLast && error instanceof SyntaxError) {
                malformedTailError = error;
                return;
              }
              throw error;
            }
          },
        );
        if (malformedTailError !== undefined && passSummary.hadTrailingNewline) {
          throw malformedTailError;
        }
        return entries;
      } finally {
        await handle.close();
      }
    },
    async append(key, entries) {
      const file = filename(key);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const handle = await fs.open(file, "a", 0o600);
      try {
        const writer = new BufferedHandleWriter(handle);
        for (const entry of entries) {
          await writer.write(`${JSON.stringify(entry)}\n`);
        }
        await writer.flush();
      } finally {
        await handle.close();
      }
    },
    async listSubkeys(key) {
      const root = path.join(project, key.sessionId);
      const paths: string[] = [];
      const visit = async (dir: string) => {
        for (const entry of await fs
          .readdir(dir, { withFileTypes: true })
          .catch(() => [])) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) await visit(file);
          else if (entry.isFile() && entry.name.endsWith(".jsonl"))
            paths.push(path.relative(root, file).split(path.sep).join("/"));
        }
      };
      await visit(root);
      return paths;
    },
  };
}
