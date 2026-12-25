import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { linuxX11SnapshotCompilerArgs } from '../native/region-screenshot/linux-x11-snapshot/build.mjs';

describe('Linux X11 snapshot native build arguments', () => {
  it('links libdl and libm after main.c for math.h symbols such as floor', () => {
    const sourceDir = '/tmp/cindy/linux-x11-snapshot';
    const outputFile = '/tmp/cindy/out/cindy-linux-screenshot-snapshot.tmp';
    const args = linuxX11SnapshotCompilerArgs(sourceDir, outputFile);
    const mainSource = path.join(sourceDir, 'main.c');
    const sourceIndex = args.indexOf(mainSource);
    const dlIndex = args.indexOf('-ldl');
    const mathIndex = args.indexOf('-lm');
    const outputFlagIndex = args.indexOf('-o');

    expect(args).toEqual(expect.arrayContaining(['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2']));
    expect(sourceIndex).toBeGreaterThanOrEqual(0);
    expect(dlIndex).toBeGreaterThan(sourceIndex);
    expect(mathIndex).toBeGreaterThan(sourceIndex);
    expect(outputFlagIndex).toBeGreaterThanOrEqual(0);
    expect(args[outputFlagIndex + 1]).toBe(outputFile);
  });
});
