import assert from 'node:assert/strict';

export type ProcessBirth = { pid: number; birth: string };
export type ProcessRecord = ProcessBirth & { parent?: number; exit?: string };
export type SealedTrace = {
  eof: boolean;
  lost: number[];
  records: ProcessRecord[];
  live: ProcessBirth[];
};

const key = (p: ProcessBirth) => `${p.pid}/${p.birth}`;
const tick = (value: string) => {
  assert.match(value, /^\d+$/);
  return BigInt(value);
};

export function verifyExitTree(trace: SealedTrace, root: ProcessBirth, held: ProcessBirth[],
  outside: ProcessBirth, requiredParents: [ProcessBirth, ProcessBirth][]) {
  assert.equal(trace.eof, true, 'Process trace was not fully consumed');
  assert.deepEqual(trace.lost, [0, 0, 0], 'Process events or buffers were lost');
  const starts = new Map<string, ProcessRecord>();
  const ends = new Map<string, bigint>();
  const birthsByPid = new Map<number, ProcessRecord[]>();
  const children = new Map<number, ProcessRecord[]>();
  for (const event of trace.records) {
    assert.ok(Number.isSafeInteger(event.pid) && event.pid > 0);
    const id = key(event);
    const birth = tick(event.birth);
    if (event.exit !== undefined) {
      assert.ok(!ends.has(id) && tick(event.exit) >= birth, 'Ambiguous process exit');
      ends.set(id, tick(event.exit));
    } else {
      assert.ok(Number.isSafeInteger(event.parent) && !starts.has(id), 'Ambiguous process birth');
      starts.set(id, event);
      const births = birthsByPid.get(event.pid) ?? [];
      births.push(event);
      birthsByPid.set(event.pid, births);
      const group = children.get(event.parent!) ?? [];
      group.push(event);
      children.set(event.parent!, group);
    }
  }
  for (const event of trace.records) {
    if (event.exit !== undefined && tick(event.birth) >= tick(root.birth)) {
      assert.ok(starts.has(key(event)), 'An unmatched exit may conceal a descendant');
    }
  }
  function parentOf(child: ProcessRecord) {
    const at = tick(child.birth);
    const candidates = (birthsByPid.get(child.parent!) ?? []).filter(p => {
      const end = ends.get(key(p));
      return tick(p.birth) <= at && (end === undefined || at <= end);
    });
    assert.ok(candidates.length <= 1, 'Ambiguous parent at process birth');
    return candidates[0];
  }
  const seen = new Set<string>();
  function visit(id: string) {
    const process = starts.get(id);
    assert.ok(process && !seen.has(id), 'Missing or ambiguous process identity');
    const end = ends.get(id);
    assert.notEqual(end, undefined, `No exit for process ${id} at trace cutoff`);
    seen.add(id);
    for (const child of children.get(process.pid) ?? []) {
      const birth = tick(child.birth);
      if (birth >= tick(process.birth) && birth <= end!) {
        assert.equal(parentOf(child), process);
        visit(key(child));
      }
    }
  }
  visit(key(root));
  for (const process of held) assert.ok(seen.has(key(process)), 'Held process is outside the launcher tree');
  for (const [descendant, ancestor] of requiredParents) {
    let p = starts.get(key(descendant));
    const target = key(ancestor);
    while (p && key(p) !== target) {
      p = parentOf(p);
    }
    assert.ok(p, 'Missing required ancestor');
  }
  assert.ok(!seen.has(key(outside)) && trace.live.some(p => key(p) === key(outside)), 'Unrelated process was lost');
  const familyPids = new Set([...seen].map(id => starts.get(id)!.pid));
  assert.ok(trace.live.every(p => p.birth !== 'unknown' || !familyPids.has(p.pid)), 'Unverified live process identity');
  assert.ok(trace.live.every(p => !seen.has(key(p))), 'Snapshot contradicts process exit');
  return [...seen];
}

export function verifyStopReceipt(stdout: string) {
  assert.deepEqual(stdout.trim().split(/\r?\n/).map(s => s.trim()).filter(s => s.startsWith('Cindy Host is ')),
    ['Cindy Host is stopping.'], 'Release launcher did not acknowledge managed stop');
}


export function verifyStoppedStatus(status: { running?: unknown; authenticated?: unknown }) {
  assert.equal(status.running, false, 'Host status did not confirm endpoint withdrawal');
}

type Owner = { dataOwnerId: string; ownerGeneration: number };
export function verifySessionReadback(read: { owner: Owner; session: { id: string; title: string } },
  stamp: Owner, id: string, title: string) {
  assert.deepEqual(read.owner, stamp, 'Session read returned another owner or generation');
  assert.equal(read.session.id, id, 'Original persisted session was replaced');
  assert.equal(read.session.title, title, 'Original random title did not survive restart');
}
