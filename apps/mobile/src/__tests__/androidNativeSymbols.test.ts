import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveNativeSymbols, symbolizeFrame } from '../../scripts/lib/android-native-symbols.mjs';
import { reportAndroidExits } from '../../scripts/android-crash-report.mjs';

vi.mock('node:child_process', () => ({
  spawnSync: (tool: string, args: string[]) => {
    if (tool.includes('llvm-objcopy')) {
      writeFileSync(args[2]!, readFileSync(args[1]!));
      return { status: 0, stdout: '' };
    }
    if (tool.includes('llvm-addr2line')) return { status: 0, stdout: 'render\nfixture.cpp:42\n' };
    if (tool.includes('llvm-nm')) return { status: 0, stdout: '00000100 00000010 T exported\n00000200 00000000 W zero\n00000300 00000010 D data' };
    if (args.includes('-S')) return { status: 0, stdout: args.at(-1)!.endsWith('libexpo-modules-core.so') ? '.dynsym ' : '.symtab ' };
    return { status: 0, stdout: 'Build ID: ' + readFileSync(args[1]!, 'utf8') };
  },
}));

describe('Android native symbols', () => {
  it('archives only requested variants and never uses a mismatched Build ID', () => {
    const base = mkdtempSync(join(tmpdir(), 'android-symbols-'));
    try {
      const out = join(base, 'archive');
      for (const [variant, id] of [['release', 'abcd1234'], ['websiteRelease', '11112222'], ['playRelease', '33334444']] as const) {
        const task = 'merge' + variant[0]!.toUpperCase() + variant.slice(1) + 'NativeLibs';
        const dir = join(base, 'app/build/intermediates/merged_native_libs', variant, task, 'out/lib/arm64-v8a');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'libhermes.so'), id);
        writeFileSync(join(dir, 'libstripped.so'), '');
      }
      expect(archiveNativeSymbols(base, ['websiteRelease', 'playRelease'], out, base)).toEqual({ archived: 2, missing: 2, dynamic: 0 });
      expect(symbolizeFrame(out, 'abcd1234', '100', base)).toBeNull();
      expect(symbolizeFrame(out, '11112222', '100', base)).toBe('render\nfixture.cpp:42');
      writeFileSync(join(out, '33334444.dbg'), '11112222');
      expect(symbolizeFrame(out, '33334444', '100', base)).toBeNull();
      expect(symbolizeFrame(out, '../11112222', '100', base)).toBeNull();
      expect(symbolizeFrame(out, '11112222', '-v', base)).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('uses only defined dynamic function ranges and checks the archived identity', () => {
    const base = mkdtempSync(join(tmpdir(), 'android-dynsym-'));
    try {
      const dir = join(base, 'app/build/intermediates/merged_native_libs/release/out/lib/arm64-v8a');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'libexpo-modules-core.so'), 'aabbccdd');
      expect(archiveNativeSymbols(base, ['release'], base, base)).toEqual({ archived: 1, missing: 0, dynamic: 1 });
      expect(symbolizeFrame(base, 'aabbccdd', '10f', base)).toBe('exported+0xf [dynsym]');
      for (const pc of ['ff', '110', '200', '300']) expect(symbolizeFrame(base, 'aabbccdd', pc, base)).toBeNull();
      writeFileSync(join(base, 'aabbccdd.dynsym.json'), JSON.stringify({ id: '11223344' }));
      expect(symbolizeFrame(base, 'aabbccdd', '100', base)).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('ignores whitespace and counts missing and truncated traces separately', async () => {
    const events = ['missing', 'truncated', 'failed'].map(state => JSON.stringify({
      message: 'android process exit', meta: { reason: 'native_crash', kind: 'native_trace_' + state },
    }));
    const report = await reportAndroidExits(['', ...events, '  ', '\t'], undefined);
    expect(report.native_crash).toMatchObject({ records: 3, withFrames: 0, traceStates: { missing: 1, truncated: 1, failed: 1 } });
    await expect(reportAndroidExits(['{'], undefined)).rejects.toThrow(SyntaxError);
  });

  it('keeps processing other frames when a dynamic symbol archive is corrupt', async () => {
    const base = mkdtempSync(join(tmpdir(), 'android-corrupt-symbols-'));
    try {
      const id = 'aabbccdd';
      const file = join(base, id + '.dynsym.json');
      for (const functions of [null, [null], [['oops', '10', 'bad']], [['100', '10', 123]]]) {
        writeFileSync(file, JSON.stringify({ id, functions }));
        expect(symbolizeFrame(base, id, '100', base)).toBeNull();
      }
      writeFileSync(file, '{"id":');
      writeFileSync(join(base, '11223344.dbg'), '11223344');
      const stack = 'native-fault: tid=71 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)\n#1 pc 110 libreactnative.so (BuildId: 11223344)';
      const row = JSON.stringify({ message: 'android process exit', meta: { reason: 'native_crash' }, stack });
      const locations: Array<string | null> = [];
      await reportAndroidExits([row], (_record: number, _group: string, _index: string, buildId: string, pc: string) =>
        locations.push(symbolizeFrame(base, buildId, pc, base)));
      expect(locations).toEqual([null, 'render\nfixture.cpp:42']);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('counts real frames separately from legacy tokens and missing stacks by signal', async () => {
    const event = (reason: string, status: number, stack?: string) =>
      JSON.stringify({ message: 'android process exit', meta: { reason, status }, stack });
    const stack = 'native-fault: tid=71 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)';
    const resolveFrame = vi.fn();
    const counts = await reportAndroidExits([
      JSON.stringify({ msg: event('signaled', 11, stack) }), event('signaled', 11), event('signaled', 9),
      event('native_crash', 0, 'native-tombstone-libs: libhermes.so'),
      event('java_crash', 0, 'at app.cindy.Main.go(SourceFile:42)'),
      event('anr', 0),
      event('anr', 0, 'owner: at app.cindy.Work.run(SourceFile:42)'),
      event('anr', 0, '#0 pc 100 libhermes.so (BuildId: aabbccdd)'),
    ], resolveFrame);
    expect(counts.SIGSEGV).toEqual({ records: 2, withFrames: 1, withBuildId: 1, frameCoverage: 0.5 });
    expect(counts.SIGKILL.frameCoverage).toBe(0);
    expect(counts.native_crash.frameCoverage).toBe(0);
    expect(counts.java_crash.frameCoverage).toBe(1);
    expect(counts.anr).toEqual({ records: 3, withFrames: 2, withBuildId: 1, frameCoverage: 2 / 3 });
    expect(resolveFrame).toHaveBeenCalledTimes(2);
    expect(resolveFrame).toHaveBeenNthCalledWith(1, 1, 'SIGSEGV', '0', 'aabbccdd', '100');
    expect(resolveFrame).toHaveBeenNthCalledWith(2, 3, 'anr', '0', 'aabbccdd', '100');
  });

  it('merges delayed NATIVE_EXIT_TRACE in any order without double-counting exits or orphan traces', async () => {
    const stack = 'native-fault: tid=71 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)';
    const missingExit = JSON.stringify({
      code: 'NATIVE_SIGNALED',
      message: 'android process exit',
      meta: { reason: 'signaled', status: 11, code: 'exit:100:42', kind: 'native_trace_missing' },
    });
    const backfillFrames = JSON.stringify({
      code: 'NATIVE_EXIT_TRACE',
      message: 'android process exit trace',
      meta: { reason: 'signaled', status: 11, code: 'exit:100:42', kind: 'native_frames' },
      stack,
    });
    const invalidSubExit = JSON.stringify({
      code: 'NATIVE_SIGNALED',
      message: 'android process exit',
      meta: { reason: 'signaled', status: 11, code: 'exit:200:43', kind: 'native_trace_missing' },
    });
    const backfillSub = JSON.stringify({
      code: 'NATIVE_EXIT_TRACE',
      message: 'android process exit trace',
      meta: { reason: 'signaled', status: 11, code: 'exit:200:43', kind: 'native_trace_invalid_wire' },
      stack: 'native-tombstone-libs: libhermes.so',
    });
    const orphanBackfill = JSON.stringify({
      code: 'NATIVE_EXIT_TRACE',
      message: 'android process exit trace',
      meta: { reason: 'signaled', status: 11, code: 'exit:999:99', kind: 'native_frames' },
      stack,
    });
    const resolveFrame = vi.fn();
    const report = await reportAndroidExits(
      [orphanBackfill, backfillFrames, backfillSub, missingExit, invalidSubExit],
      resolveFrame,
    );
    expect(report.SIGSEGV).toEqual({
      records: 2,
      withFrames: 1,
      withBuildId: 1,
      frameCoverage: 0.5,
      traceStates: { invalid_wire: 1 },
    });
    expect(resolveFrame).toHaveBeenCalledExactlyOnceWith(1, 'SIGSEGV', '0', 'aabbccdd', '100');
  });
});
