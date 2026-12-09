import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';

export async function persistEmbeddedMemberRole(owner: CurrentDbClientSnapshot, sessionId: string, role: 'lead' | 'worker',
  check: () => void, committed: (result: { changed: boolean; lead: string }) => void) {
  const result = await owner.client.tx('orca.markMemberRole', { sessionId, role }, [], check);
  if (owner === getCurrentDbClientSnapshot()) committed(result);
  check();
}
