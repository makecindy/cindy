import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { symbolizeFrame } from './lib/android-native-symbols.mjs';

const frame = /^#(\d{1,2}) pc ([1-9a-f][0-9a-f]{0,15}) (?:unknown|lib[\w.+-]{1,70}\.so) \(BuildId: (-|(?:[a-f0-9]{2}){4,64})\)$/;
const reasons = new Set(['native_crash', 'java_crash', 'anr', 'signaled', 'low_memory', 'excessive_resource', 'init_failure']);

export async function reportAndroidExits(lines, resolveFrame) {
  const groups = new Map();
  for await (const line of lines) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (typeof row?.msg === 'string' && !row.msg.includes('android process exit')) continue;
    const event = typeof row?.msg === 'string' ? JSON.parse(row.msg) : row;
    const meta = event?.meta;
    if (event?.message !== 'android process exit' || !reasons.has(meta?.reason)) continue;
    const group = meta.reason !== 'signaled' ? meta.reason
      : meta.status === 11 ? 'SIGSEGV' : meta.status === 9 ? 'SIGKILL' : 'other_signal';
    const counts = groups.get(group) ?? { records: 0, withFrames: 0, withBuildId: 0 };
    groups.set(group, counts);
    counts.records++;
    const stack = typeof event.stack === 'string' ? event.stack.split('\n') : [];
    if (group === 'java_crash' || group === 'anr') {
      if (stack.some(line => /^(?:owner: )?at \S+\(.*\)$/.test(line))) {
        counts.withFrames++;
        continue;
      }
      if (group === 'anr') {
        const frames = stack.map(line => frame.exec(line)).filter(Boolean);
        if (frames.length) counts.withFrames++;
        if (frames.some(match => match[3] !== '-')) counts.withBuildId++;
        if (resolveFrame) {
          for (const [, index, pc, id] of frames) resolveFrame(counts.records, group, index, id, pc);
        }
      }
      continue;
    }
    if (group !== 'native_crash' && group !== 'SIGSEGV') continue;
    const state = /^native_trace_(missing|failed|truncated|invalid|mismatch|no_frames)$/.exec(meta.kind)?.[1];
    if (state) {
      counts.traceStates ??= {};
      counts.traceStates[state] = (counts.traceStates[state] ?? 0) + 1;
    }
    const frames = stack.map(line => frame.exec(line)).filter(Boolean);
    if (frames.length) counts.withFrames++;
    if (frames.some(match => match[3] !== '-')) counts.withBuildId++;
    if (resolveFrame) {
      for (const [, index, pc, id] of frames) resolveFrame(counts.records, group, index, id, pc);
    }
  }
  return Object.fromEntries([...groups].map(([group, counts]) => [
    group, { ...counts, frameCoverage: counts.withFrames / counts.records },
  ]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = process.argv[2];
  try {
    const result = await reportAndroidExits(createInterface({ input: process.stdin }), directory
      ? (record, group, index, id, pc) => {
        const location = id === '-' ? null : symbolizeFrame(directory, id, pc);
        console.error(`${group}[${record}] #${index} ${location ?? 'unresolved'}`);
      } : undefined);
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error('请通过标准输入传入 Android 退出事件 JSONL，解析符号时提供归档目录并配置 ANDROID_NDK_HOME。');
    process.exitCode = 1;
  }
}
