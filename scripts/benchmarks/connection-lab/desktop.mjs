const size = 256 * 1024;
const controlDeadlineMs = 16_000;
const directions = ['a-to-b', 'b-to-a'];
const versions = ['reference', 'candidate'];
const time = value => Number.isFinite(value) && value > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;
const source = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function sample(row) {
  if (!count(row.unexpectedClose) || !count(row.reopens) || !count(row.stalls) || !Array.isArray(row.blocks))
    throw new Error('invalid desktop counters or block evidence');
  let offset = 0;
  for (const block of row.blocks) {
    if (block.offset !== offset || !Number.isSafeInteger(block.bytes) || block.bytes <= 0 || offset + block.bytes > size)
      throw new Error('non-contiguous desktop blocks');
    offset += block.bytes;
  }
  const file = row.verified === true;
  if (file && (row.bytes !== size || !time(row.fileMs) || offset !== size || !row.blocks.every(b => time(b.duration))))
    throw new Error('invalid file verification');
  const late = time(row.ackMs) && row.ackMs > controlDeadlineMs;
  const ack = time(row.ackMs) && time(row.ackAt) && !late && !row.ackError && (!file || row.ackAt < row.fileMs);
  return {
    fileMs: file ? row.fileMs : null, ackMs: ack ? row.ackMs : null,
    stalled: row.stalls > 0, disconnected: row.unexpectedClose > 0 || row.reopens > 0,
    timedOut: late || row.ackError === 'INVOKE_TIMEOUT' || row.error === 'INVOKE_TIMEOUT',
    complete: file && ack && !row.error && !row.unexpectedClose && !row.reopens,
  };
}

function median(values) {
  const sorted = values.filter(time).sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (!sorted.length) return null;
  return Math.round((sorted[middle] + sorted[sorted.length - 1 - middle]) * 50) / 100;
}

export function desktopReport(input, profile) {
  if (typeof profile !== 'string' || !/^[a-z][a-z0-9-]{1,39}$/.test(profile) || input?.format !== 'desktop-trace-v1'
    || input.profile !== profile || !source(input.reference) || !source(input.candidate) || input.reference === input.candidate
    || !Array.isArray(input.runs) || !input.runs.length) throw new Error('invalid desktop profile or builds');
  const starts = new Set();
  const groups = {};
  let eligible = true;
  let pairedTrials;
  if (input.runs.some(run => !directions.includes(run.direction))) throw new Error('invalid desktop direction');
  for (const direction of directions) {
    const rounds = input.runs.filter(run => run.direction === direction);
    const samples = { reference: [], candidate: [] };
    let lastTrial, lastFirst;
    let lastEnd = 0;
    for (const { events } of rounds) {
      const start = events?.[0];
      if (!Array.isArray(events) || start?.kind !== 'start' || start.mode !== 'trace' || !Number.isSafeInteger(start.start)
        || start.start <= 0 || !Number.isSafeInteger(start.trial) || start.trial < 1
        || events.some(event => event.trial !== start.trial) || starts.has(start.start)
        || (lastTrial !== undefined && start.trial <= lastTrial)) throw new Error('missing or duplicate desktop round');
      starts.add(start.start);
      const done = events.at(-1)?.kind === 'done';
      const rows = events.slice(1, done ? -1 : undefined);
      const order = rows.map(row => row.version);
      if (rows.some(row => row.kind !== 'session' || !versions.includes(row.version))
        || new Set(order).size !== rows.length) throw new Error('invalid desktop version pair');
      if (!done || !time(events.at(-1).elapsed) || order.length !== 2 || lastFirst === order[0]
        || (lastTrial !== undefined && start.trial !== lastTrial + 1)) eligible = false;
      if (done && time(events.at(-1).elapsed)) {
        const elapsed = events.at(-1).elapsed;
        const measured = rows.reduce((total, row) => total + Math.max(
          time(row.fileMs) ? row.fileMs : 0, time(row.ackAt) && time(row.ackMs) ? row.ackAt + row.ackMs : 0,
        ), 0);
        if (start.start < lastEnd || measured > elapsed + 1) eligible = false;
        lastEnd = start.start + elapsed;
      }
      lastTrial = start.trial;
      lastFirst = order[0];
      for (const row of rows) samples[row.version].push(sample(row));
    }
    const trials = rounds.map(run => run.events[0].trial);
    if (pairedTrials && (trials.length !== pairedTrials.length || trials.some((id, index) => id !== pairedTrials[index])))
      eligible = false;
    pairedTrials = trials;
    groups[direction] = { rounds: rounds.length };
    for (const version of versions) {
      const rows = samples[version];
      if (rounds.length < 3 || rows.length !== rounds.length || rows.some(row => !row.complete || row.stalled)) eligible = false;
      groups[direction][version] = {
        attempts: rows.length, missing: rounds.length - rows.length, complete: rows.filter(r => r.complete).length,
        files: rows.filter(r => r.fileMs !== null).length, controls: rows.filter(r => r.ackMs !== null).length,
        disconnections: rows.filter(r => r.disconnected).length, timeouts: rows.filter(r => r.timedOut).length,
        stalls: rows.filter(r => r.stalled).length, fileMedianMs: median(rows.map(r => r.fileMs)),
        controlMedianMs: median(rows.map(r => r.ackMs)),
      };
    }
  }
  return { profile, reference: input.reference, candidate: input.candidate, eligible, groups };
}
