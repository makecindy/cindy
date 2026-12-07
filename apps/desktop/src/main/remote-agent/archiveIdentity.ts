import { randomUUID } from 'node:crypto';

/** Production remote-agent run IDs are UUIDv4. Reserve UUIDv8 for archive recovery only. */
export function isRecoveryArchiveRunId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}

export function newRecoveryArchiveRunId(): string {
  const id = randomUUID();
  return `${id.slice(0, 14)}8${id.slice(15)}`;
}
