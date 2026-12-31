import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, renameSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CompanyTokenQueue, projectUsage } from '../companyTokenQueue';
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

const files: string[] = [];
afterEach(() => {
  for (const dir of files.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const policy = { owner: 'example-member', orgRevision: 1, memberRevision: 2 };
const counts = { input: 11, output: 2, cacheRead: 1, cacheWrite: 3 };
const models = new Set(['gpt-5']);
const day = '2026-11-18';
function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'company-token-test-'));
  files.push(dir);
  const file = path.join(dir, 'queue');
  return { file, queue: new CompanyTokenQueue(file) };
}
it('projects only catalog models and four nonnegative counters before storage', () => {
  const privateData = { ...counts, sessionId: 'sensitive', costUsd: 5, prompt: 'private' };
  expect(projectUsage(models, day, 'private model', privateData)).toBeNull();
  expect(projectUsage(models, day, 'gpt-5', { ...counts, input: -1 })).toBeNull();
  const row = projectUsage(models, day, 'gpt-5', privateData)!;
  expect(row).toEqual({ model: 'gpt-5', day, ...counts });
  const { file, queue } = fixture();
  queue.add(policy, [row]);
  expect(readFileSync(file, 'utf8')).not.toMatch(/sessionId|sensitive|prompt|private|costUsd/);
});
it.each([
  ['global.anthropic.claude-opus-5-5-20261101-v1:0[1m]', 'claude-opus-5-5'],
  ['claude-opus-5.5', 'claude-opus-5-5'],
  ['google/gemini-4-neon-xhigh', 'gemini-4-neon'],
  ['accounts/fireworks/models/deepseek-v4p1-flash-1017', 'deepseek-v4.1-flash'],
  ['deepseek/deepseek-v4.1-flash-promo', 'deepseek-v4.1-flash'],
  ['deepseek/deepseek-v4.1-flash-promo-60', 'deepseek-v4.1-flash'],
  ['deepseek/deepseek-v4.1-flash:discount', 'deepseek-v4.1-flash'],
  ['x-ai/grok-4.7-fast', 'grok-4.7-fast'],
  ['openai/gpt-5.1-codex-max', 'openai/gpt-5.1-codex-max'],
  ['OPENAI/GPT-5.1-CODEX-MAX[1m]', 'openai/gpt-5.1-codex-max'],
  ['byok-private/claude-opus-5.5', null],
  ['byok-private/deepseek-v4.1-flash-promo', null],
  ['private-provider/gemini-4-neon', null],
] as const)('projects %s to the allowed wire model %s', (raw, canonical) => {
  const policy = new Set(['claude-opus-5-5', 'anthropic/claude-opus-5-5', 'gemini-4-neon',
    'deepseek-v4.1-flash', 'grok-4.7', 'grok-4.7-fast', 'byok-private/claude-opus-5.5',
    'gpt-5.1-codex', 'openai/gpt-5.1-codex-max']);
  expect(projectUsage(policy, day, raw, counts)?.model ?? null).toBe(canonical);
});

it('does not attribute OpenRouter Auto Router usage to Cindy auto', () => {
  expect(projectUsage(new Set(['auto']), day, 'openrouter/auto', counts)).toBeNull();
  expect(projectUsage(new Set(['openrouter/auto']), day, 'openrouter/auto', counts)?.model).toBe('openrouter/auto');
  expect(projectUsage(new Set(['auto']), day, 'openrouter/auto:online', counts)).toBeNull();
  expect(projectUsage(new Set(['auto', 'openrouter/auto']), day, 'openrouter/auto:online', counts)?.model).toBe('openrouter/auto');
  expect(projectUsage(new Set(['auto', 'openrouter/auto']), day, 'openrouter/auto-high', counts)?.model).toBe('openrouter/auto');
});

it('projects Codex Max to the base model when the allowlist only contains the base model', () => {
  const policy = new Set(['gpt-5.1-codex']);
  expect(projectUsage(policy, day, 'openai/gpt-5.1-codex-max', counts)?.model).toBe('gpt-5.1-codex');
});

it('replays an immutable batch after losing its receipt and preserves later deltas', () => {
  const { file, queue } = fixture();
  const row = projectUsage(models, day, 'gpt-5', counts)!;
  queue.add(policy, [row]);
  queue.add(policy, [row]);
  expect(queue.next(policy, '2026-11-17')).toBeNull();
  const first = queue.next(policy, day)!;
  expect(first.rows[0].input).toBe(22);
  const restarted = new CompanyTokenQueue(file);
  restarted.add(policy, [row]);
  expect(restarted.next(policy, day)).toEqual(first);
  restarted.acknowledge(policy, first.batchId);
  const next = restarted.next(policy, day)!;
  expect(next.rows).toEqual([row]);
  expect(next.batchId).not.toBe(first.batchId);
  restarted.acknowledge(policy, next.batchId);
  expect(existsSync(file)).toBe(false);
});
it('discards a sealed batch on a member or company policy revision change', () => {
  const { queue } = fixture();
  queue.add(policy, [projectUsage(models, day, 'gpt-5', counts)!]);
  expect(queue.next(policy, day)).not.toBeNull();
  expect(queue.next({ ...policy, memberRevision: 3 }, day)).toBeNull();
});

it('commits a turn in one snapshot and preserves sealed rows across restart', () => {
  const { file, queue } = fixture();
  const row = { model: 'a', day, ...counts };
  queue.add(policy, [row]);
  const pending = queue.next(policy, day)!;
  vi.mocked(renameSync).mockClear();
  queue.add(policy, [...Array(50).fill(row), { ...row, model: 'b' }]);
  expect(renameSync).toHaveBeenCalledTimes(1);
  const restarted = new CompanyTokenQueue(file);
  expect(restarted.next(policy, day)).toEqual(pending);
  restarted.acknowledge(policy, pending.batchId);
  expect(restarted.next(policy, day)?.rows).toEqual([
    { model: 'a', day, input: 550, output: 100, cacheRead: 50, cacheWrite: 150 },
    { ...row, model: 'b' },
  ]);
});
