export const OWNER_BOUNDARY_PENDING_ERROR =
  'App session is switching; retry after the owner boundary settles.';

export class OwnerBoundaryPendingError extends Error {
  readonly code = 'owner_boundary_pending' as const;

  constructor(message = OWNER_BOUNDARY_PENDING_ERROR) {
    super(message);
    this.name = 'OwnerBoundaryPendingError';
  }
}

export function isOwnerBoundaryPendingError(err: unknown): boolean {
  if (err instanceof OwnerBoundaryPendingError) return true;
  if (!(err instanceof Error)) return false;
  if (err.name === 'OwnerBoundaryPendingError') return true;
  if ((err as { code?: unknown }).code === 'owner_boundary_pending') return true;
  return err.message === OWNER_BOUNDARY_PENDING_ERROR;
}
