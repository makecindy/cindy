// With --progress and LC_ALL=C Git terminates updates with CR or LF. Keep one
// high-water mark per known phase, so replayed output and rate changes cannot
// keep a stalled clone alive. Receiving can advance bytes within a single object.
const progressLine =
  /^(?:remote: *)?(Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files|Checking out files|Filtering content):\s*(?:\d+%\s*\()?([0-9]+)(?:\/\d+\))?(?:,\s*([\d.]+) (bytes|[KMGT]iB))?/;
const byteSizes: Record<string, number> = {
  bytes: 1,
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
  TiB: 1024 ** 4,
};

export function observeCloneProgress(onProgress: () => void) {
  const phases = new Map<string, { count: number; bytes: number }>();
  let partial = '';
  return (chunk: Buffer) => {
    const lines = (partial + chunk.toString('utf8')).split(/[\r\n]/);
    partial = lines.pop()!.slice(-1024);
    for (const line of lines) {
      const match = progressLine.exec(line);
      if (!match) continue;
      const phase = match[1]!;
      const count = Number(match[2]);
      const bytes = match[3] ? Number(match[3]) * byteSizes[match[4]!]! : 0;
      const previous = phases.get(phase);
      if (previous && count <= previous.count && bytes <= previous.bytes) continue;
      phases.set(phase, {
        count: Math.max(count, previous?.count ?? 0),
        bytes: Math.max(bytes, previous?.bytes ?? 0),
      });
      onProgress();
    }
  };
}
