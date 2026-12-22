export function createMcpServerNamesReader(
  list: () => Promise<Array<{ id: string; name: string }>>,
  owner: () => string,
  options: { ttlMs?: number; now?: () => number } = {},
): () => Promise<Record<string, string>> {
  const ttlMs = options.ttlMs ?? 5_000;
  const now = options.now ?? Date.now;
  let last: { owner: string; at: number; value: Promise<Record<string, string>> } | null = null;
  return () => {
    const current = owner();
    if (!last || last.owner !== current || now() - last.at > ttlMs) {
      last = { owner: current, at: now(), value: list()
        .then(servers => Object.fromEntries(servers.map(server => [server.id, server.name]))).catch(() => ({})) };
    }
    return last.value;
  };
}
