import {
  parseGhostHarnessAvailability,
  storedGhostHarnessAvailability,
  type GhostHarnessAvailability,
  type GhostHarnessDecl,
} from '@cindy/plugin-protocol';

export interface GhostHarnessesEndpointStore {
  read(ghostId: string): Record<string, unknown>;
  write(ghostId: string, value: Record<string, unknown>): void;
}

const json = (status: number, value: unknown) => ({ status, body: JSON.stringify(value) });

export async function handleGhostHarnessesRequest(args: {
  ghostId: string;
  method: string;
  readBodyText: () => Promise<string>;
  isCurrent: () => boolean;
  declared: () => readonly GhostHarnessDecl[] | undefined | null;
  store: GhostHarnessesEndpointStore;
  onChanged: (previous: readonly GhostHarnessAvailability[], current: readonly GhostHarnessAvailability[]) => void;
}): Promise<{ status: number; body?: string }> {
  const { ghostId, method, store } = args;
  if (!args.isCurrent()) return { status: 403 };
  const declared = args.declared();
  if (declared === null) return { status: 404 };
  if (method !== 'GET' && method !== 'PUT') return { status: 405 };
  if (!declared?.length) return json(403, { error: 'Declare "harnesses" in ghost.json before publishing availability' });
  const ids = declared.map((harness) => harness.id);
  if (method === 'GET') return json(200, { harnesses: storedGhostHarnessAvailability(store.read(ghostId), ids) });
  let raw: unknown;
  try {
    raw = JSON.parse(await args.readBodyText());
  } catch {
    return json(400, { error: 'Body must be JSON' });
  }
  if (!args.isCurrent()) return { status: 403 };
  const parsed = parseGhostHarnessAvailability(raw, ids);
  if (!parsed.ok) return json(400, { error: parsed.reason });
  const current = storedGhostHarnessAvailability(store.read(ghostId), ids);
  if (JSON.stringify(current) !== JSON.stringify(parsed.harnesses)) {
    store.write(ghostId, { harnesses: parsed.harnesses });
    args.onChanged(current, parsed.harnesses);
  }
  return json(200, { harnesses: parsed.harnesses });
}
