import { requestHostTeammates } from './control.mjs';

export interface TeammatesCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly request?: (profile: string, action: string, input?: Record<string, unknown>) => Promise<unknown>;
}

interface TeammateListItem {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly cloudName?: unknown;
  readonly status?: unknown;
  readonly isHomeHere?: unknown;
  readonly localOnly?: unknown;
  readonly shadowed?: unknown;
  readonly nameDrift?: unknown;
}

const USAGE = 'Usage: cindy-host teammates list [--json] | teammates rename <teammate-id> <new-name> [--json]'
  + " | teammates sync <teammate-id> [--name-only] [--json]. Run 'cindy-host help teammates' for details.";

const ACTION_FLAGS: Record<string, readonly string[]> = {
  list: ['--json'],
  rename: ['--json'],
  sync: ['--name-only', '--json'],
};

const ACTION_ARITY: Record<string, number> = {
  list: 0,
  rename: 2,
  sync: 1,
};

export class TeammatesCliUsageError extends Error {}

function parseArgs(args: readonly string[], allowedFlags: readonly string[]): { flags: Set<string>; positional: string[] } {
  const flags = new Set<string>();
  const positional: string[] = [];
  let acceptFlags = true;
  for (const arg of args) {
    if (acceptFlags && arg === '--') {
      acceptFlags = false;
      continue;
    }
    if (acceptFlags && arg.startsWith('-')) {
      if (!allowedFlags.includes(arg)) throw new TeammatesCliUsageError(`Unknown option: ${arg}. ${USAGE}`);
      flags.add(arg);
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function table(header: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const widths = header.map((title, col) => Math.max(title.length, ...rows.map(row => row[col]!.length)));
  const render = (cells: readonly string[]) => cells
    .map((cell, col) => cell.padEnd(widths[col]!))
    .join('  ')
    .trimEnd();
  return [render(header), ...rows.map(render)];
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function formatTeammateList(response: Record<string, unknown>): string {
  const raw = Array.isArray(response.teammates) ? response.teammates : [];
  const rows = raw
    .filter((item): item is TeammateListItem => !!item && typeof item === 'object')
    .map(item => {
      const id = text(item.id) || '-';
      const name = text(item.name) || '-';
      const cloudName = text(item.cloudName) || '-';
      const status = text(item.status) || '-';
      const cloud = item.localOnly === true
        ? 'local-only'
        : item.shadowed === true
          ? 'other-device'
          : item.isHomeHere === true
            ? (item.nameDrift === true ? 'drift' : 'synced')
            : 'unlinked';
      return [id, name, cloudName, status, cloud];
    });
  if (!rows.length) return 'No teammates found on this Host.';
  return table(['ID', 'LOCAL NAME', 'CLOUD NAME', 'STATUS', 'CLOUD'], rows).join('\n');
}

export function formatTeammateRename(response: Record<string, unknown>): string {
  const id = text(response.id);
  const name = text(response.name);
  const cloudSynced = response.cloudSynced === true;
  const reason = text(response.cloudSyncReason);
  if (cloudSynced) {
    return `Renamed ${id} to "${name}" and synced to cloud (avatar unchanged).`;
  }
  const detail = reason === 'local_only'
    ? 'cloud sync is off for this teammate'
    : reason === 'not_home'
      ? 'this Host is not the cloud home for this teammate'
      : reason === 'offline'
        ? 'Host is offline; cloud name will sync automatically once reconnected'
        : 'cloud sync deferred; it will retry automatically';
  return `Renamed ${id} locally to "${name}" (${detail}).`;
}

export function formatTeammateSync(response: Record<string, unknown>): string {
  const id = text(response.id);
  const name = text(response.name);
  if (response.cloudSynced === true) {
    return `Synced ${id} ("${name}") to cloud${response.nameOnly === true ? ' (name only, avatar unchanged)' : ''}.`;
  }
  const reason = text(response.cloudSyncReason) || 'unavailable';
  return `Could not sync ${id} ("${name}") to cloud (${reason}).`;
}

export function describeTeammatesFailure(error: unknown, action: string): string {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('Start Cindy Host first')) {
    return 'Cindy Host is not running. Start it with cindy-host serve, using the same data directory.';
  }
  const status = /\((\d{3})\)(?::\s*([A-Za-z0-9_]+))?/.exec(message);
  if (status?.[1] === '401') return 'Cindy Host rejected the request. Restart the Host and try again.';
  if (status?.[1] === '404' && status[2] === 'NOT_FOUND') return 'Teammate was not found on this Host.';
  if (status?.[1] === '404') {
    return 'The running Cindy Host does not support teammates management yet. Upgrade and restart the Host.';
  }
  if (status?.[1] === '400') return `Invalid teammates ${action} request (${status[2] ?? 'INVALID_PARAMS'}).`;
  if (status?.[1] === '409' && status[2] === 'owner_runtime_unavailable') {
    return "Cindy Host is not signed in or is still starting. Run 'cindy-host status' to check.";
  }
  if (status?.[1] === '409') {
    return 'Cindy Host could not modify this teammate right now (the profile may be held by Desktop or the teammate lives on another computer).';
  }
  if (status) return `Cindy Host teammates ${action} failed (HTTP ${status[1]}${status[2] ? `, ${status[2]}` : ''}).`;
  return "Cannot reach Cindy Host. Run 'cindy-host status' to check that it is running.";
}

export async function runTeammatesCommand(profile: string, args: readonly string[], io: TeammatesCliIo): Promise<number> {
  const [action = 'list', ...rest] = args;
  let parsed: { flags: Set<string>; positional: string[] };
  try {
    if (!Object.hasOwn(ACTION_FLAGS, action)) {
      throw new TeammatesCliUsageError(`Unknown teammates action: ${action}. ${USAGE}`);
    }
    parsed = parseArgs(rest, ACTION_FLAGS[action]!);
    if (parsed.positional.length !== ACTION_ARITY[action]) {
      throw new TeammatesCliUsageError(USAGE);
    }
    if (action === 'rename' && !parsed.positional[1]!.trim()) {
      throw new TeammatesCliUsageError(`Display name cannot be empty. ${USAGE}`);
    }
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : USAGE);
    return 2;
  }

  const input: Record<string, unknown> = action === 'rename'
    ? { teammateId: parsed.positional[0], name: parsed.positional[1]!.trim() }
    : action === 'sync'
      ? { teammateId: parsed.positional[0], nameOnly: parsed.flags.has('--name-only') }
      : {};

  let response: Record<string, unknown>;
  try {
    const raw = await (io.request ?? requestHostTeammates)(profile, action, input);
    response = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  } catch (error) {
    io.stderr(describeTeammatesFailure(error, action));
    return 1;
  }

  const json = parsed.flags.has('--json');
  if (json) {
    io.stdout(JSON.stringify(response, null, 2));
  } else if (action === 'list') {
    io.stdout(formatTeammateList(response));
  } else if (action === 'rename') {
    io.stdout(formatTeammateRename(response));
  } else {
    io.stdout(formatTeammateSync(response));
  }

  if (action === 'sync' && response.cloudSynced !== true) return 1;
  return 0;
}
