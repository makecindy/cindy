import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { headlessBuildOptions } from '../scripts/build-options.mjs';

const execFileAsync = promisify(execFile);
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let output;

beforeAll(async () => {
  output = await mkdtemp(path.join(os.tmpdir(), 'cindy-headless-cli-'));
  await build({
    ...headlessBuildOptions,
    entryPoints: {
      cli: path.join(appDir, 'src/cli.ts'),
      'eval-cli': path.join(appDir, 'src/eval-cli.ts'),
    },
    outdir: output,
  });
}, 30_000);

afterAll(async () => {
  if (output) await rm(output, { recursive: true, force: true });
});

describe('standalone CommonJS CLI artifacts', () => {
  it('starts the bundled runtime outside the checkout without gateway configuration', async () => {
    const { stdout } = await execFileAsync(process.execPath, [path.join(output, 'cli.cjs'), 'version'], {
      cwd: output,
      timeout: 15_000,
      env: { ...process.env, CINDY_HEADLESS_CONFIG_FILE: path.join(output, 'missing-config.json') },
    });
    expect(JSON.parse(stdout)).toMatchObject({ name: 'cindy-headless', backends: ['claude-code', 'codex', 'pi'] });
  }, 20_000);

  it('requires a capabilities manifest path instead of falling back to a profile or reading another option', async () => {
    const cwd = await mkdtemp(path.join(output, 'capabilities-'));
    const capabilities = (...args) => execFileAsync(process.execPath, [
      path.join(output, 'cli.cjs'), 'capabilities', ...args,
    ], { cwd, timeout: 15_000 });
    const profile = path.join(appDir, 'profiles', 'cindy-production-codex', 'profile.example.json');
    const manifest = JSON.stringify({
      capabilityCatalog: { schemaVersion: 1, contractVersion: 1, harnesses: [], features: {}, controls: {} },
    });
    for (const file of ['--catalog.json', './--profile']) {
      await writeFile(path.join(cwd, file), manifest);
      const { stdout } = await capabilities('--manifest', file);
      expect(JSON.parse(stdout)).toMatchObject({ contractVersion: 1, harnesses: [] });
    }
    const { stdout } = await capabilities('--profile', profile);
    expect(JSON.parse(stdout)).toMatchObject({ agentBackend: 'codex' });

    for (const args of [
      ['--manifest'],
      ['--profile', profile, '--manifest'],
      ['--manifest', '--profile', profile],
      ['--manifest', '--bundle-dir', '.'],
      ['--manifest', '--manifest'],
    ]) {
      await expect(capabilities(...args)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--manifest is required') });
    }
  }, 20_000);

  it('requires a path after profile generate --output even before another option', async () => {
    const cwd = await mkdtemp(path.join(output, 'profile-'));
    await writeFile(path.join(cwd, 'manifest.json'), JSON.stringify({
      codexVersion: '1.0.0', codexSystemPromptDigest: 'a'.repeat(64),
      capabilityCatalog: {
        schemaVersion: 1, contractVersion: 1, features: {}, controls: {},
        harnesses: [{ id: 'codex', backend: 'codex', features: [] }],
      },
    }));
    const generate = (...args) => execFileAsync(process.execPath, [
      path.join(output, 'cli.cjs'), 'profile', 'generate', '--manifest', 'manifest.json', '--output', ...args,
    ], { cwd, timeout: 15_000 });

    for (const args of [
      ['--harness', 'codex'],
      ['--exact-features', '--harness', 'codex'],
      ['--mcp-config', 'missing.json', '--harness', 'codex'],
      ['--output', '--harness', 'codex'],
    ]) {
      const file = path.join(cwd, args[0]);
      await writeFile(file, 'existing');
      await expect(generate(...args)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--output is required') });
      expect(await readFile(file, 'utf8')).toBe('existing');
    }

    for (const file of ['./--harness', '--notes.json', '--scheduled']) {
      const { stdout } = await generate(file, '--harness', 'codex');
      expect(JSON.parse(stdout)).toMatchObject({ ok: true, output: file });
      expect(JSON.parse(await readFile(path.join(cwd, file), 'utf8')).agentBackend).toBe('codex');
    }
  }, 20_000);

  it.each(['cli.cjs', 'eval-cli.cjs'])('%s requires a path after plan --output even before another option', async (cli) => {
    const cwd = await mkdtemp(path.join(output, 'plan-'));
    await writeFile(path.join(cwd, 'manifest.json'), JSON.stringify({
      schemaVersion: 1, board: 'same-model-harness', seed: 1, repetitions: 1,
      dataset: { name: 'sample', revision: '1', taskIds: ['task'] },
      modelIds: ['model'],
      variants: [{ id: 'raw', supportedModelIds: ['model'] }, { id: 'cindy', supportedModelIds: ['model'] }],
    }));
    const plan = (...args) => execFileAsync(process.execPath, [
      path.join(output, cli), 'plan', '--manifest', 'manifest.json', '--output', ...args,
    ], { cwd, timeout: 15_000 });

    for (const option of ['--scheduled', '--paired', '--manifest', '--output']) {
      const file = path.join(cwd, option);
      await writeFile(file, 'existing');
      await expect(plan(option)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--output is required') });
      expect(await readFile(file, 'utf8')).toBe('existing');
    }

    const { stdout } = await plan('./--scheduled', '--scheduled');
    expect(JSON.parse(stdout)).toEqual({ ok: true, output: './--scheduled' });
    expect(JSON.parse(await readFile(path.join(cwd, '--scheduled'), 'utf8')).cells).toHaveLength(2);

    await plan('--notes.json', '--paired');
    const paired = JSON.parse(await readFile(path.join(cwd, '--notes.json'), 'utf8'));
    expect(paired.cells.map((cell) => cell.armIndex)).toEqual([0, 1]);
  }, 20_000);

  it.each(['cli.cjs', 'eval-cli.cjs'])('%s accepts exactly one leading UTF-8 BOM and preserves it inside strings', async (cli) => {
    const cwd = await mkdtemp(path.join(output, 'summary-'));
    const benchmark = 'sample\uFEFFname';
    const results = JSON.stringify([{ variantId: 'raw', modelId: 'model', taskId: 'task', repetition: 1, reward: 1, benchmark }]);
    const summarize = async (text) => {
      await writeFile(path.join(cwd, 'results.json'), text);
      return execFileAsync(process.execPath, [path.join(output, cli), 'paired-summary', '--results', 'results.json'], { cwd, timeout: 15_000 });
    };

    const { stdout } = await summarize(`\uFEFF${results}`);
    expect(JSON.parse(stdout).byBenchmark[benchmark]).toMatchObject({ trials: 1, passed: 1 });
    await expect(summarize(`\uFEFF\uFEFF${results}`)).rejects.toMatchObject({ code: 1 });
    await expect(summarize('\uFEFF[')).rejects.toMatchObject({ code: 1 });
  }, 20_000);

  it('runs the bundled evaluation CLI on local results', async () => {
    const results = path.join(output, 'results.json');
    await writeFile(results, '[]');
    const { stdout } = await execFileAsync(process.execPath, [path.join(output, 'eval-cli.cjs'), 'paired-summary', '--results', results], {
      cwd: output,
      timeout: 15_000,
    });
    expect(JSON.parse(stdout)).toMatchObject({ pairCount: 0, completePairCount: 0 });
  }, 20_000);
});
