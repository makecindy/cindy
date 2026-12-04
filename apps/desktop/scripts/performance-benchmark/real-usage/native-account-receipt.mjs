import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Read only native conversation transcripts under this benchmark profile.
// Retain the line digest, engine metadata and location, never the message body.
export function matchCodexCancellation(lines, binding) {
  const start = Date.parse(binding?.startedUtc),
    end = Date.parse(binding?.finishedUtc);
  assert(
    /^[a-f0-9]{64}$/.test(binding?.promptSha256 ?? '') &&
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      end >= start,
    'Exact cancellation request binding required',
  );
  const digest = (line) => createHash('sha256').update(line).digest('hex');
  const matches = [];
  let turn = null,
    request = null;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    const { type, payload: p, timestamp } = JSON.parse(line);
    const at = Date.parse(timestamp),
      inside = at >= start && at <= end;
    if (type === 'event_msg' && p?.type === 'task_started') {
      turn = inside ? p.turn_id : null;
      request = null;
    }
    if (turn && inside && type === 'response_item' && p?.role === 'user') {
      const text = (p.content ?? [])
        .filter((c) => c.type === 'input_text')
        .map((c) => c.text)
        .join('\n');
      if (digest(text) === binding.promptSha256) request = { line: i + 1, sha256: digest(line) };
    }
    if (type !== 'event_msg' || !['task_complete', 'turn_aborted'].includes(p?.type)) continue;
    if (turn && request && inside && p.turn_id === turn && p.type === 'turn_aborted')
      matches.push({
        turn,
        request,
        line: i + 1,
        stop: p.type,
        sha256: digest(line),
        proof: 'matched-native-request-hash-and-abort',
      });
    turn = null;
    request = null;
  }
  return matches;
}
export async function nativeAccountReceipt(profile, engine, marker, outcome, binding) {
  if (engine === 'codex' && outcome === 'cancel') matchCodexCancellation([], binding);
  const home = path.dirname(profile);
  const roots =
    engine === 'codex'
      ? [path.join(profile, 'codex-home', 'sessions'), path.join(home, '.codex', 'sessions')]
      : [path.join(home, '.claude', 'projects'), path.join(profile, 'claude-home', 'projects')];
  const base = await realpath(home);
  async function visit(dir, matches) {
    let resolved;
    try {
      resolved = await realpath(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
    const rel = path.relative(base, resolved);
    assert(
      rel && !rel.startsWith('..') && !path.isAbsolute(rel),
      'Transcript outside dedicated candidate profile',
    );
    for (const entry of await readdir(resolved, { withFileTypes: true })) {
      const file = path.join(resolved, entry.name);
      if (entry.isDirectory()) await visit(file, matches);
      if (
        !entry.isFile() ||
        !entry.name.endsWith('.jsonl') ||
        (engine === 'codex' && !entry.name.startsWith('rollout-'))
      )
        continue;
      const info = await stat(file);
      if (info.nlink !== 1 || info.mtimeMs < Date.now() - 5 * 60_000) continue;
      const lines = (await readFile(file, 'utf8')).split(/\r?\n/);
      if (engine === 'codex' && outcome === 'cancel') {
        matches.push(
          ...matchCodexCancellation(lines, binding).map((m) => ({ engine, source: file, ...m })),
        );
        continue;
      }
      for (const [i, line] of lines.entries()) {
        if (!line.includes(marker)) continue;
        const rec = JSON.parse(line);
        const msg =
          engine === 'codex' && rec.type === 'response_item'
            ? rec.payload
            : rec.type === 'assistant'
              ? rec.message
              : null;
        if (
          msg?.role !== 'assistant' ||
          !Array.isArray(msg.content) ||
          !msg.content.some(
            (c) => ['text', 'output_text'].includes(c.type) && c.text?.includes(marker),
          )
        )
          continue;
        matches.push({
          engine,
          source: file,
          line: i + 1,
          sha256: createHash('sha256').update(line).digest('hex'),
          model: msg.model ?? null,
          stop: msg.stop_reason ?? null,
        });
      }
    }
  }
  for (let i = 0; i < 12; i++) {
    const matches = [];
    for (const dir of roots) await visit(dir, matches);
    if (matches.length) {
      assert.equal(matches.length, 1, 'Ambiguous native assistant transcript');
      return matches[0];
    }
    await delay(250);
  }
  throw Error(
    'No native assistant transcript with this turn marker under dedicated ' +
      engine +
      ' conversation roots',
  );
}
