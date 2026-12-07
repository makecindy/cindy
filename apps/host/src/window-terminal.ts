import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import {
  HostTerminalService,
  type HostTerminalScope,
} from "../../desktop/src/main/terminal/hostTerminalService.js";
import {
  probeAvailableShells,
  type ShellId,
} from "../../desktop/src/main/terminal/shellResolver.js";
import {
  ensureMacTerminalUtf8Locale,
  type DataPayload,
  type ExitPayload,
} from "../../desktop/src/main/terminal/ptyManager.js";
import type { PtySpawnFn } from "../../desktop/src/main/terminal/ptyFactory.js";
import fs from "node:fs";
import path from "node:path";

export interface HostWindowTerminalDeps {
  readonly currentOwner: () => string | null;
  readonly currentRevision: () => string;
  readonly held: () => boolean;
  readonly holdGeneration?: () => number;
  readonly defaultCwd: () => string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly environmentForCwd?: (cwd: string) => NodeJS.ProcessEnv | undefined;
  readonly publish: (event: Record<string, unknown>) => void;
  readonly prefsFile: string;
  readonly spawn?: PtySpawnFn;
}

interface TerminalOwnerStamp {
  dataOwnerId: string;
  ownerGeneration: number;
}

/** The window terminal registry owned by Node Host. It has no Electron dependency. */
export function createHostWindowTerminal(deps: HostWindowTerminalDeps) {
  const service = new HostTerminalService({ spawn: deps.spawn });
  const validShell = new Set<ShellId>([
    "auto",
    "zsh",
    "bash",
    "fish",
    "sh",
    "pwsh",
    "powershell",
    "cmd",
    "gitbash",
    "wsl",
  ]);
  const readPref = (): ShellId => {
    try {
      const raw = JSON.parse(fs.readFileSync(deps.prefsFile, "utf8")) as {
        defaultShellPref?: unknown;
      };
      return validShell.has(raw.defaultShellPref as ShellId)
        ? (raw.defaultShellPref as ShellId)
        : "auto";
    } catch {
      return "auto";
    }
  };
  const writePref = (value: ShellId): void => {
    if (!validShell.has(value)) throw new Error("INVALID_SHELL_PREF");
    fs.mkdirSync(path.dirname(deps.prefsFile), { recursive: true });
    fs.writeFileSync(
      deps.prefsFile,
      JSON.stringify({ defaultShellPref: value }) + "\n",
      { mode: 0o600 },
    );
  };
  const scope = (allowHeld: boolean, requested: TerminalOwnerStamp): HostTerminalScope => {
    const owner = requested.dataOwnerId;
    const ownerRevision = String(requested.ownerGeneration);
    // The host revision alone is not sufficient to distinguish two accounts
    // that happen to reuse the same generation. Keep the owner in the scope
    // identity so an owner switch invalidates the previous PTY immediately.
    const revision = `${owner ?? ""}\u0000${ownerRevision}`;
    return {
      key: "window-terminal",
      revision,
      allowHeld,
      reattachExisting: true,
      defaultCwd: deps.defaultCwd(),
      get environment() {
        const inherited: NodeJS.ProcessEnv = { LC_CTYPE: undefined, ...(deps.environment ?? process.env) };
        ensureMacTerminalUtf8Locale(inherited, process.platform);
        return inherited;
      },
      environmentForCwd: deps.environmentForCwd,
      assertCurrent() {
        if (
          !owner ||
          deps.currentOwner() !== owner ||
          deps.currentRevision() !== ownerRevision
        ) {
          throwIpcError("OWNER_CHANGED", "TERMINAL_SCOPE_CHANGED");
        }
      },
      onData: (payload: DataPayload) =>
        deps.publish({
          type: "terminal_data",
          ...payload,
          ownerStamp: { dataOwnerId: owner, ownerGeneration: Number(ownerRevision) },
        }),
      onExit: (payload: ExitPayload) =>
        deps.publish({
          type: "terminal_exit",
          ...payload,
          ownerStamp: { dataOwnerId: owner, ownerGeneration: Number(ownerRevision) },
        }),
    };
  };

  const requestOwner = (body: unknown): TerminalOwnerStamp => {
    const stamp = body && typeof body === 'object' ? Reflect.get(body, 'owner') : undefined;
    if (!stamp || typeof stamp !== 'object'
      || typeof stamp.dataOwnerId !== 'string' || !stamp.dataOwnerId
      || !Number.isSafeInteger(stamp.ownerGeneration) || stamp.ownerGeneration < 0) {
      throwIpcError('INVALID_PARAMS', 'A valid terminal owner stamp is required');
    }
    return { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
  };

  const bodyString = (body: unknown, key: string): string => {
    const value =
      body && typeof body === "object"
        ? (body as Record<string, unknown>)[key]
        : undefined;
    if (typeof value !== "string" || value.length === 0)
      throw new Error(`INVALID_TERMINAL_${key.toUpperCase()}`);
    return value;
  };
  const bodyInt = (body: unknown, key: string): number => {
    const value =
      body && typeof body === "object"
        ? (body as Record<string, unknown>)[key]
        : undefined;
    if (!Number.isSafeInteger(value) || (value as number) < 1)
      throw new Error(`INVALID_TERMINAL_${key.toUpperCase()}`);
    return value as number;
  };
  const input = (body: unknown) => {
    const record =
      body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const id = bodyString(body, "id");
    const cwd =
      typeof record.cwd === "string" && record.cwd.length > 0
        ? record.cwd
        : undefined;
    const shellPref =
      record.shellPref === undefined ||
      record.shellPref === null ||
      typeof record.shellPref === "string"
        ? (record.shellPref as ShellId | null | undefined)
        : undefined;
    return {
      id,
      ...(cwd ? { cwd } : {}),
      ...(Number.isSafeInteger(record.cols)
        ? { cols: record.cols as number }
        : {}),
      ...(Number.isSafeInteger(record.rows)
        ? { rows: record.rows as number }
        : {}),
      ...(shellPref !== undefined ? { shellPref } : {}),
    };
  };

  async function invoke(pathname: string, body: unknown): Promise<unknown> {
    const requestedOwner = requestOwner(body);
    if (pathname === "/api/terminal/shutdown"
      && (requestedOwner.dataOwnerId !== deps.currentOwner() || String(requestedOwner.ownerGeneration) !== deps.currentRevision())) {
      return { stopped: 0, complete: true };
    }
    const allowHeld = pathname === "/api/terminal/stop" || pathname === "/api/terminal/dispose"
      || pathname === "/api/terminal/shutdown" || pathname === "/api/terminal/list"
      || pathname === "/api/terminal/read" || pathname === "/api/terminal/list-available-shells"
      || pathname === "/api/terminal/get-default-shell-pref";
    const current = scope(allowHeld, requestedOwner);
    current.assertCurrent();
    const holdGeneration = deps.holdGeneration?.();
    const assertWritable = () => {
      current.assertCurrent();
      if (!allowHeld && (deps.held() || holdGeneration !== deps.holdGeneration?.())) {
        throwIpcError('PRECONDITION_FAILED', 'TERMINAL_SCOPE_CHANGED: profile availability changed');
      }
    };
    assertWritable();
    if (pathname === "/api/terminal/list-available-shells")
      return probeAvailableShells();
    if (pathname === "/api/terminal/get-default-shell-pref") return readPref();
    if (pathname === "/api/terminal/set-default-shell-pref") {
      current.assertCurrent();
      const value = bodyString(body, "value") as ShellId;
      writePref(value);
      return { ok: true };
    }
    if (pathname === "/api/terminal/create") {
      const requested = input(body);
      return service.start(current, {
        ...requested,
        shellPref: requested.shellPref ?? readPref(),
      }, undefined, assertWritable);
    }
    if (pathname === "/api/terminal/write") {
      service.write(current, bodyString(body, "id"), bodyString(body, "data"));
      return { ok: true };
    }
    if (pathname === "/api/terminal/resize") {
      service.resize(
        current,
        bodyString(body, "id"),
        bodyInt(body, "cols"),
        bodyInt(body, "rows"),
      );
      return { ok: true };
    }
    if (
      pathname === "/api/terminal/stop" ||
      pathname === "/api/terminal/dispose"
    ) {
      const id = bodyString(body, "id");
      if (pathname.endsWith("/stop")) service.stop(current, id);
      else await service.dispose(current, id);
      return { ok: true };
    }
    if (pathname === "/api/terminal/restart")
      return service.restart(current, bodyString(body, "id"));
    if (pathname === "/api/terminal/read") {
      const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
      const cursor = record.cursor === undefined ? 0 : record.cursor;
      if (!Number.isSafeInteger(cursor) || (cursor as number) < 0)
        throw new Error('INVALID_TERMINAL_CURSOR');
      const generation = typeof record.generation === 'string' ? record.generation : undefined;
      return service.read(current, bodyString(body, 'id'), cursor as number, generation, record.includeSession === true);
    }
    if (pathname === "/api/terminal/shutdown") {
      const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
      const before = record.before;
      if (typeof before !== 'number' || !Number.isSafeInteger(before) || before <= 0) {
        throwIpcError('INVALID_PARAMS', 'A valid terminal shutdown cutoff is required');
      }
      return service.stopAll(current, 2500, before);
    }
    if (pathname === "/api/terminal/list") return service.list(current);
    throw new Error("TERMINAL_UNSUPPORTED");
  }

  function captureReplyScope(pathname: string, body: unknown): (() => boolean) | undefined {
    if (pathname === '/api/terminal/shutdown') return undefined;
    const owner = requestOwner(body);
    const held = deps.held();
    const holdGeneration = deps.holdGeneration?.();
    return () => deps.currentOwner() === owner.dataOwnerId
      && deps.currentRevision() === String(owner.ownerGeneration)
      && deps.held() === held
      && deps.holdGeneration?.() === holdGeneration;
  }

  return { invoke, service, captureReplyScope };
}
