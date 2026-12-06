/**
 * Tracks live embedded session views (such as Partner Workspace Level-2 task detail panes
 * rendered inside a partner's right sidebar) so plugin-initiated tabs (`cindy.taskView()`,
 * `cindy.preview()`, etc.) open visibly in the active host right sidebar instead of an
 * unmounted session bucket.
 */
const embeddedHostBySession = new Map<string, string>();

export function registerEmbeddedSidebarHost(
  embeddedSessionId: string,
  hostSessionId: string,
): () => void {
  if (!embeddedSessionId || !hostSessionId || embeddedSessionId === hostSessionId) {
    return () => undefined;
  }
  embeddedHostBySession.set(embeddedSessionId, hostSessionId);
  return () => {
    if (embeddedHostBySession.get(embeddedSessionId) === hostSessionId) {
      embeddedHostBySession.delete(embeddedSessionId);
    }
  };
}

export function resolveEmbeddedSidebarHost(sessionId: string): string {
  return embeddedHostBySession.get(sessionId) ?? sessionId;
}
