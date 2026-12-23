type Event = {
  type: string;
  data: { file?: string; line?: number; column?: number; skip?: unknown; todo?: unknown; details?: { type?: string } };
};

export type HostFileCounts = { tests: number; pass: number; fail: number; skip: number; todo: number };
export type HostSiteCounts = HostFileCounts & { file: string; line?: number; column?: number };

export default async function* report(events: AsyncIterable<Event>) {
  const counts = new Map<string, HostSiteCounts>();
  for await (const { type, data } of events) {
    if ((type !== 'test:pass' && type !== 'test:fail') || !data.file || data.details?.type === 'suite') continue;
    const key = `${data.file}\0${data.line ?? ''}\0${data.column ?? ''}`;
    const entry = counts.get(key) ?? { file: data.file, line: data.line, column: data.column, tests: 0, pass: 0, fail: 0, skip: 0, todo: 0 };
    entry.tests += 1;
    if (data.skip !== undefined && data.skip !== false) entry.skip += 1;
    else if (data.todo !== undefined && data.todo !== false) entry.todo += 1;
    else if (type === 'test:pass') entry.pass += 1;
    else entry.fail += 1;
    counts.set(key, entry);
  }
  for (const entry of counts.values()) yield `${JSON.stringify(entry)}\n`;
}
