let currentId: string | null = null;
let projectId: string | null = null;
const listeners = new Set<() => void>();

export function getProvisionalDraftTaskId(): string | null {
  return currentId;
}

export function getProvisionalDraftProjectTaskId(): string | null {
  return projectId;
}

export function setProvisionalDraftTaskId(
  id: string | null,
  keepProjectPlacement: boolean | string = false,
): void {
  const nextProjectId =
    typeof keepProjectPlacement === 'string'
      ? keepProjectPlacement
      : keepProjectPlacement
        ? projectId
        : id;
  if (currentId === id && projectId === nextProjectId) return;
  currentId = id;
  projectId = nextProjectId;
  for (const listener of listeners) listener();
}

export function subscribeProvisionalDraftTaskId(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
