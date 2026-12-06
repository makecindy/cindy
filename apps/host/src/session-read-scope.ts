import {
  isDataOwnerPushStamp,
  type DataOwnerPushStamp,
} from '../../desktop/src/shared/dataOwnerPush.js';

export async function readScopedHostSession(
  deps: {
    getSession: (id: string, ordinaryOnly?: boolean) => unknown;
    readSessionOwnerStamp?: () => DataOwnerPushStamp | null;
  },
  body: { sessionId?: unknown; owner?: unknown },
  trustedNativeClient?: boolean,
) {
  const id = String(body.sessionId ?? '');
  if (body.owner === undefined) return { status: 200, body: await deps.getSession(id) };
  if (!trustedNativeClient) return { status: 403, body: { error: 'PERMISSION_DENIED' } };

  const expected = body.owner;
  if (!isDataOwnerPushStamp(expected)) return { status: 400, body: { error: 'INVALID_PARAMS' } };
  const isCurrent = () => {
    const owner = deps.readSessionOwnerStamp?.();
    return owner && owner.dataOwnerId === expected.dataOwnerId &&
      owner.ownerGeneration === expected.ownerGeneration;
  };
  const changed = { status: 409, body: { error: 'owner_scope_changed' } };
  if (!isCurrent()) return changed;
  try {
    const result = await deps.getSession(id, true);
    if (!isCurrent()) return changed;
    if (result === null) return { status: 404, body: { error: 'NOT_FOUND' } };
    return { status: 200, body: { owner: expected, session: result } };
  } catch (error) {
    if (!isCurrent()) return changed;
    throw error;
  }
}
