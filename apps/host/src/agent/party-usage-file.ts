interface PartyUsageFile {
  turn: Promise<unknown>;
  writes: number;
}

const files = new Map<string, PartyUsageFile>();

function fileOf(file: string): PartyUsageFile {
  let entry = files.get(file);
  if (!entry) files.set(file, entry = { turn: Promise.resolve(), writes: 0 });
  return entry;
}

export function createPartyUsageFileWriter() {
  const own = new Map<string, number>();
  return {
    othersWrote: (file: string): number => (files.get(file)?.writes ?? 0) - (own.get(file) ?? 0),
    write<T>(file: string, work: () => Promise<T>): Promise<T> {
      const entry = fileOf(file);
      const run = entry.turn.then(async () => {
        try { return await work(); } finally {
          entry.writes++;
          own.set(file, (own.get(file) ?? 0) + 1);
        }
      });
      entry.turn = run.catch(() => {});
      return run;
    },
  };
}
