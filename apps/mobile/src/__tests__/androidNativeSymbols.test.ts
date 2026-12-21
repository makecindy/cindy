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
    if (args[0] === '-S') return { status: 0, stdout: '.symtab ' };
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
      expect(archiveNativeSymbols(base, ['websiteRelease', 'playRelease'], out, base)).toEqual({ archived: 2, missing: 2 });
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

  it('counts real frames separately from legacy tokens and missing stacks by signal', async () => {
    const event = (reason: string, status: number, stack?: string) =>
      JSON.stringify({ message: 'android process exit', meta: { reason, status }, stack });
    const stack = 'native-fault: tid=71 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)';
    const resolveFrame = vi.fn();
    const counts = await reportAndroidExits([
      JSON.stringify({ msg: event('signaled', 11, stack) }), event('signaled', 11), event('signaled', 9),
      event('native_crash', 0, 'native-tombstone-libs: libhermes.so'),
      event('java_crash', 0, 'at app.cindy.Main.go(SourceFile:42)'), event('anr', 0),
    ], resolveFrame);
    expect(counts.SIGSEGV).toEqual({ records: 2, withFrames: 1, withBuildId: 1, frameCoverage: 0.5 });
    expect(counts.SIGKILL.frameCoverage).toBe(0);
    expect(counts.native_crash.frameCoverage).toBe(0);
    expect(counts.java_crash.frameCoverage).toBe(1);
    expect(counts.anr.frameCoverage).toBe(0);
    expect(resolveFrame).toHaveBeenCalledExactlyOnceWith(1, 'SIGSEGV', '0', 'aabbccdd', '100');
  });
});
