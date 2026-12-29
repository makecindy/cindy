import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

const ownerState = vi.hoisted(() => ({
  file: '',
  ownerId: 'owner-a' as string | null,
  generation: 1,
  boundaryPending: false,
  ownerError: null as Error | null,
}));

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));
vi.mock('../../ownerContext.js', () => ({
  ownerScopedPath: () => ownerState.file,
  activeDataOwnerId: () => {
    if (ownerState.ownerError) throw ownerState.ownerError;
    return ownerState.ownerId;
  },
  ownerGeneration: () => {
    if (ownerState.ownerError) throw ownerState.ownerError;
    return ownerState.generation;
  },
  isOwnerBoundaryPending: () => {
    if (ownerState.ownerError) throw ownerState.ownerError;
    return ownerState.boundaryPending;
  },
}));

import { withSyncReadBatch } from '../../readBatchScope.js';
import {
  commitModelGroupsConfig,
  hasModelGroup,
  inspectModelGroupsRevision,
  lookupModelGroup,
  readLocalModelGroupsSnapshot,
  readModelGroupSourceCatalog,
  readModelGroupsConfig,
  readModelGroupsConfigForSelected,
  readStoredModelGroupsConfig,
  setModelGroupSourceCatalog,
  writeModelGroupsConfig,
} from '../store.js';

const routeOf = (id: string, name = id) => ({
  id,
  name,
  strategy: 'order' as const,
  candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model: `model-${id}` }],
});

const providerOf = (id: string, modelId: string): ProviderView => ({
  id,
  name: id,
  source: 'builtin',
  agents: ['codex'],
  auth: { method: 'api-key' },
  connected: true,
  routing: { codex: {} },
  models: { codex: [{ id: modelId, name: modelId, contextWindow: 200_000, efforts: ['low', 'medium', 'high'] }] },
}) as unknown as ProviderView;

function listTmpFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
}

describe('model groups store resilience and owner isolation', () => {
  let root: string;
  let fileA: string;
  let fileB: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-resilience-'));
    fileA = path.join(root, 'owner-a', 'model-groups.json');
    fileB = path.join(root, 'owner-b', 'model-groups.json');
    fs.mkdirSync(path.dirname(fileA), { recursive: true });
    fs.mkdirSync(path.dirname(fileB), { recursive: true });
    ownerState.ownerError = null;
    ownerState.boundaryPending = false;
    ownerState.ownerId = 'owner-a';
    ownerState.generation += 1;
    ownerState.file = fileA;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ownerState.ownerError = null;
    ownerState.boundaryPending = false;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('preserves bytes on transient and persistent EIO, recovers on same stat, and blocks writes while unreadable', async () => {
    const seededRaw = JSON.stringify({
      routes: [routeOf('r-a1', 'Alpha')],
      autoName: { 'auto:openai': 'Alpha Auto' },
    });
    fs.writeFileSync(fileA, seededRaw, 'utf8');

    const origReadFileSync = fs.readFileSync.bind(fs);
    let readCalls = 0;
    const onceSpy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (target === fileA) {
        readCalls += 1;
        throw Object.assign(new Error('single eio'), { code: 'EIO' });
      }
      return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);

    expect(readStoredModelGroupsConfig().routes).toEqual([]);
    expect(readCalls).toBe(1);
    expect(onceSpy).toHaveBeenCalledTimes(1);
    expect(origReadFileSync(fileA, 'utf8')).toBe(seededRaw);

    const recovered = readStoredModelGroupsConfig();
    expect(recovered.routes.map(r => r.id)).toEqual(['r-a1']);
    expect(recovered.autoName).toEqual({ 'auto:openai': 'Alpha Auto' });

    const validRev = inspectModelGroupsRevision();
    expect(validRev).toBeTruthy();

    let persistentEio = true;
    let persistentReadCount = 0;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (persistentEio && target === fileA) {
        persistentReadCount += 1;
        throw Object.assign(new Error('persistent eio'), { code: 'EIO' });
      }
      return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);

    expect(() => writeModelGroupsConfig({ routes: [routeOf('r-only')] }, ['autoName'])).toThrow();
    expect(origReadFileSync(fileA, 'utf8')).toBe(seededRaw);

    const beforePureCount = persistentReadCount;
    expect(readStoredModelGroupsConfig().routes).toEqual([]);
    expect(persistentReadCount - beforePureCount).toBe(1);
    expect(origReadFileSync(fileA, 'utf8')).toBe(seededRaw);

    await expect(commitModelGroupsConfig(
      { routes: [routeOf('r-commit')] },
      ['autoName'],
      undefined,
      { expectedRevision: validRev!, assertCurrent: () => {} },
    )).rejects.toThrow(/unreadable/);
    expect(origReadFileSync(fileA, 'utf8')).toBe(seededRaw);

    persistentEio = false;
    expect(readStoredModelGroupsConfig().routes.map(r => r.id)).toEqual(['r-a1']);

    const merged = writeModelGroupsConfig({ routes: [routeOf('r-a2', 'Beta')] }, ['autoName']);
    expect(merged.routes.map(r => r.id)).toEqual(['r-a2']);
    expect(merged.autoName).toEqual({ 'auto:openai': 'Alpha Auto' });

    const nextRev = inspectModelGroupsRevision();
    const committed = await commitModelGroupsConfig(
      { routes: [routeOf('r-a3', 'Gamma')] },
      ['autoName'],
      undefined,
      { expectedRevision: nextRev!, assertCurrent: () => {} },
    );
    expect(committed.config.routes.map(r => r.id)).toEqual(['r-a3']);
    expect(committed.config.autoName).toEqual({ 'auto:openai': 'Alpha Auto' });
  });

  it('preserves corrupt, array-root, and oversized files after warm cache, keeps unknown/kept fields, allows ENOENT creation, and guards reset', async () => {
    const initialRaw = JSON.stringify({
      routes: [routeOf('r-warm')],
      autoName: { 'auto:openai': 'Warm Name' },
      unknownFuture: { version: 2, flag: true },
    });
    fs.writeFileSync(fileA, initialRaw, 'utf8');
    expect(readStoredModelGroupsConfig().routes.map(r => r.id)).toEqual(['r-warm']);
    const revBeforeDamage = inspectModelGroupsRevision()!;

    for (const damaged of ['{corrupt-json', '[1,2,3]', JSON.stringify({ routes: [], pad: 'x'.repeat(520 * 1024) })]) {
      fs.writeFileSync(fileA, damaged, 'utf8');
      expect(() => writeModelGroupsConfig({ routes: [routeOf('r-overwrite')] }, ['autoName'])).toThrow();
      await expect(commitModelGroupsConfig(
        { routes: [routeOf('r-commit-overwrite')] },
        ['autoName'],
        undefined,
        { expectedRevision: revBeforeDamage, assertCurrent: () => {} },
      )).rejects.toThrow(/unreadable/);
      expect(readStoredModelGroupsConfig().routes).toEqual([]);
      expect(fs.readFileSync(fileA, 'utf8')).toBe(damaged);
    }

    fs.writeFileSync(fileA, initialRaw, 'utf8');
    expect(readStoredModelGroupsConfig().autoName).toEqual({ 'auto:openai': 'Warm Name' });

    const externalLatest = JSON.stringify({
      routes: [routeOf('r-warm')],
      autoName: { 'auto:openai': 'External Latest' },
      unknownFuture: { version: 3, keep: 'yes' },
    });
    fs.writeFileSync(fileA, externalLatest, 'utf8');

    const saved = writeModelGroupsConfig({ routes: [routeOf('r-merged')] }, ['autoName']);
    expect(saved.routes.map(r => r.id)).toEqual(['r-merged']);
    expect(saved.autoName).toEqual({ 'auto:openai': 'External Latest' });
    const parsedAfterMerge = JSON.parse(fs.readFileSync(fileA, 'utf8')) as Record<string, unknown>;
    expect(parsedAfterMerge.unknownFuture).toEqual({ version: 3, keep: 'yes' });

    writeModelGroupsConfig({ routes: [] });
    expect(fs.existsSync(fileA)).toBe(true);
    expect(JSON.parse(fs.readFileSync(fileA, 'utf8'))).toEqual({ unknownFuture: { version: 3, keep: 'yes' } });

    fs.rmSync(path.dirname(fileA), { recursive: true, force: true });
    const created = writeModelGroupsConfig({ routes: [routeOf('r-fresh')] });
    expect(fs.existsSync(fileA)).toBe(true);
    expect(created.routes.map(r => r.id)).toEqual(['r-fresh']);

    const rawBeforeReset = fs.readFileSync(fileA, 'utf8');
    const origExistsSync = fs.existsSync.bind(fs);
    vi.spyOn(fs, 'existsSync').mockImplementationOnce((target) => {
      const result = origExistsSync(target);
      if (target === fileA) {
        ownerState.ownerId = 'owner-b';
        ownerState.generation += 1;
        ownerState.file = fileB;
      }
      return result;
    });
    expect(() => writeModelGroupsConfig({ routes: [] })).toThrow(/owner scope changed/);
    expect(fs.existsSync(fileA)).toBe(true);
    expect(fs.readFileSync(fileA, 'utf8')).toBe(rawBeforeReset);
  });

  it('isolates A-B-A inside withSyncReadBatch, blocks cross-account or generation-bumped publish after tmp write, and propagates real owner errors', async () => {
    const rawA1 = JSON.stringify({ routes: [routeOf('r-a1', 'A1')], autoName: { 'auto:openai': 'A Auto' } });
    const rawB1 = JSON.stringify({ routes: [routeOf('r-b1', 'B1')], autoName: { 'auto:openai': 'B Auto' } });
    fs.writeFileSync(fileA, rawA1, 'utf8');
    fs.writeFileSync(fileB, rawB1, 'utf8');

    withSyncReadBatch(() => {
      setModelGroupSourceCatalog({
        views: [providerOf('openai', 'gpt-a'), providerOf('byok-openai', 'gpt-a')],
        agents: ['codex'],
        available: () => true,
      });
      expect(readStoredModelGroupsConfig().routes.map(r => r.id)).toEqual(['r-a1']);
      expect(readModelGroupsConfigForSelected().routes.map(r => r.id)).toContain('r-a1');
      expect(readModelGroupSourceCatalog()?.views[0]?.id).toBe('openai');

      ownerState.ownerId = 'owner-b';
      ownerState.generation += 1;
      ownerState.file = fileB;
      expect(readStoredModelGroupsConfig().routes.map(r => r.id)).toEqual(['r-b1']);
      expect(readModelGroupsConfigForSelected().routes.map(r => r.id)).toEqual(['r-b1']);
      expect(readModelGroupSourceCatalog()).toBeNull();
      setModelGroupSourceCatalog({
        views: [providerOf('anthropic', 'claude-b'), providerOf('byok-anthropic', 'claude-b')],
        agents: ['codex'],
        available: () => true,
      });
      expect(readModelGroupSourceCatalog()?.views[0]?.id).toBe('anthropic');

      fs.writeFileSync(fileA, JSON.stringify({ routes: [routeOf('r-a2', 'A2')], autoName: { 'auto:openai': 'A2 Auto' } }), 'utf8');

      ownerState.ownerId = 'owner-a';
      ownerState.generation += 1;
      ownerState.file = fileA;
      expect(readStoredModelGroupsConfig().routes.map(r => r.id)).toEqual(['r-a2']);
      expect(readModelGroupsConfig().routes.map(r => r.id)).toEqual(['r-a2']);
      expect(readModelGroupsConfigForSelected().routes.map(r => r.id)).toEqual(['r-a2']);
      expect(readModelGroupSourceCatalog()).toBeNull();
    });

    ownerState.ownerId = 'owner-b';
    ownerState.generation += 1;
    ownerState.file = fileB;
    writeModelGroupsConfig({ routes: [routeOf('r-b2', 'B2')] }, ['autoName']);
    const diskB = JSON.parse(fs.readFileSync(fileB, 'utf8')) as { routes: { id: string }[]; autoName: Record<string, string> };
    expect(diskB.routes.map(r => r.id)).toEqual(['r-b2']);
    expect(diskB.autoName).toEqual({ 'auto:openai': 'B Auto' });
    expect(JSON.parse(fs.readFileSync(fileA, 'utf8')).routes.map((r: { id: string }) => r.id)).toEqual(['r-a2']);

    ownerState.ownerId = 'owner-a';
    ownerState.generation += 1;
    ownerState.file = fileA;
    const rawABeforeSwitch = fs.readFileSync(fileA, 'utf8');
    const rawBBeforeSwitch = fs.readFileSync(fileB, 'utf8');
    const origWriteFileSync = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
      const result = (origWriteFileSync as (...args: unknown[]) => unknown)(target, data, ...rest);
      ownerState.ownerId = 'owner-b';
      ownerState.generation += 1;
      ownerState.file = fileB;
      return result;
    }) as typeof fs.writeFileSync);

    expect(() => writeModelGroupsConfig({ routes: [routeOf('r-stale-a')] })).toThrow(/owner scope changed/);
    expect(fs.readFileSync(fileA, 'utf8')).toBe(rawABeforeSwitch);
    expect(fs.readFileSync(fileB, 'utf8')).toBe(rawBBeforeSwitch);
    expect(listTmpFiles(path.dirname(fileA))).toEqual([]);
    expect(listTmpFiles(path.dirname(fileB))).toEqual([]);

    ownerState.ownerId = 'owner-a';
    ownerState.generation += 1;
    ownerState.file = fileA;
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
      const result = (origWriteFileSync as (...args: unknown[]) => unknown)(target, data, ...rest);
      ownerState.generation += 1;
      return result;
    }) as typeof fs.writeFileSync);

    expect(() => writeModelGroupsConfig({ routes: [routeOf('r-stale-gen')] })).toThrow(/owner scope changed/);
    expect(fs.readFileSync(fileA, 'utf8')).toBe(rawABeforeSwitch);
    expect(listTmpFiles(path.dirname(fileA))).toEqual([]);

    const revBeforeErr = inspectModelGroupsRevision()!;
    ownerState.ownerError = new Error('ACCOUNT_STORE_BROKEN');
    expect(() => readStoredModelGroupsConfig()).toThrow('ACCOUNT_STORE_BROKEN');
    expect(() => writeModelGroupsConfig({ routes: [routeOf('r-err')] })).toThrow('ACCOUNT_STORE_BROKEN');
    await expect(commitModelGroupsConfig(
      { routes: [routeOf('r-err')] },
      [],
      undefined,
      { expectedRevision: revBeforeErr, assertCurrent: () => {} },
    )).rejects.toThrow('ACCOUNT_STORE_BROKEN');
  });

  it('evicts degraded batch entries across hasModelGroup, selected, stored, and consecutive EIO retries', () => {
    const seededRaw = JSON.stringify({ routes: [routeOf('alpha')] });
    fs.writeFileSync(fileA, seededRaw, 'utf8');
    const origReadFileSync = fs.readFileSync.bind(fs);
    const hasAlpha = (config: { routes: Array<{ id: string }> }) => config.routes.some(route => route.id === 'alpha');

    const failReadOnce = () => {
      let failed = false;
      return vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (!failed && target === fileA) {
          failed = true;
          throw Object.assign(new Error('single eio'), { code: 'EIO' });
        }
        return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.readFileSync);
    };

    const spy1 = failReadOnce();
    const seq1 = withSyncReadBatch(() => [
      hasModelGroup('alpha'),
      hasAlpha(readModelGroupsConfig()),
      hasModelGroup('alpha'),
    ]);
    spy1.mockRestore();
    expect(seq1).toEqual([false, true, true]);

    ownerState.generation += 1;
    const spy2 = failReadOnce();
    const seq2 = withSyncReadBatch(() => [
      hasAlpha(readModelGroupsConfigForSelected()),
      hasAlpha(readStoredModelGroupsConfig()),
      hasAlpha(readModelGroupsConfigForSelected()),
    ]);
    spy2.mockRestore();
    expect(seq2).toEqual([false, true, true]);

    ownerState.generation += 1;
    let remainingEio = 3;
    const spy3 = vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (remainingEio > 0 && target === fileA) {
        remainingEio -= 1;
        throw Object.assign(new Error('consecutive eio'), { code: 'EIO' });
      }
      return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);
    const seq3 = withSyncReadBatch(() => {
      const first = hasModelGroup('alpha');
      const second = hasAlpha(readModelGroupsConfig());
      const statusDuringEio = lookupModelGroup('alpha');
      let blockedWrite = false;
      try {
        remainingEio = 1;
        writeModelGroupsConfig({ routes: [routeOf('beta')] });
      } catch {
        blockedWrite = true;
      }
      const statusAfterRecover = lookupModelGroup('alpha');
      const missingStatus = lookupModelGroup('missing-id');
      const third = hasModelGroup('alpha');
      const fourth = hasAlpha(readModelGroupsConfig());
      return {
        results: [first, second, third, fourth],
        statusDuringEio,
        blockedWrite,
        statusAfterRecover,
        missingStatus,
      };
    });
    spy3.mockRestore();
    expect(seq3.results).toEqual([false, false, true, true]);
    expect(seq3.statusDuringEio).toBe('unreadable');
    expect(seq3.blockedWrite).toBe(true);
    expect(seq3.statusAfterRecover).toBe('exists');
    expect(seq3.missingStatus).toBe('missing');
    expect(fs.readFileSync(fileA, 'utf8')).toBe(seededRaw);
  });

  it('recovers across snapshot reads in batch, preserves healthy stored-selected-stored reuse, and distinguishes true ENOENT', () => {
    const seededRaw = JSON.stringify({ routes: [routeOf('alpha')] });
    fs.writeFileSync(fileA, seededRaw, 'utf8');
    const origReadFileSync = fs.readFileSync.bind(fs);
    const hasAlpha = (config: { routes: Array<{ id: string }> }) => config.routes.some(route => route.id === 'alpha');

    let failedOnce = false;
    const eioSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (!failedOnce && target === fileA) {
        failedOnce = true;
        throw Object.assign(new Error('single eio'), { code: 'EIO' });
      }
      return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);

    const inside = withSyncReadBatch(() => [
      hasAlpha(readStoredModelGroupsConfig()),
      hasAlpha(readLocalModelGroupsSnapshot()),
      hasAlpha(readStoredModelGroupsConfig()),
      hasModelGroup('alpha'),
    ]);
    const outside = hasAlpha(readStoredModelGroupsConfig());
    eioSpy.mockRestore();
    expect([...inside, outside]).toEqual([false, true, true, true, true]);
    expect(lookupModelGroup('alpha')).toBe('exists');

    ownerState.generation += 1;
    let healthyReads = 0;
    const countSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (target === fileA) healthyReads += 1;
      return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);
    withSyncReadBatch(() => {
      expect(hasAlpha(readStoredModelGroupsConfig())).toBe(true);
      expect(hasAlpha(readModelGroupsConfigForSelected())).toBe(true);
      expect(hasAlpha(readStoredModelGroupsConfig())).toBe(true);
      expect(lookupModelGroup('alpha')).toBe('exists');
      expect(hasModelGroup('alpha')).toBe(true);
    });
    countSpy.mockRestore();
    expect(healthyReads).toBe(1);

    ownerState.generation += 1;
    fs.rmSync(fileA, { force: true });
    const origExistsSync = fs.existsSync.bind(fs);
    let missingChecks = 0;
    const existsSpy = vi.spyOn(fs, 'existsSync').mockImplementation((target) => {
      if (target === fileA) missingChecks += 1;
      return origExistsSync(target);
    });
    withSyncReadBatch(() => {
      expect(lookupModelGroup('alpha')).toBe('missing');
      expect(hasModelGroup('alpha')).toBe(false);
      expect(readStoredModelGroupsConfig().routes).toEqual([]);
      expect(hasModelGroup('alpha')).toBe(false);
    });
    existsSpy.mockRestore();
    expect(missingChecks).toBe(1);
  });
});
