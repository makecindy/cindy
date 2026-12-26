import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { afterEach, describe, expect, it, vi } from 'vitest';

const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
  }),
}));

import { scanAtResourceCatalog } from '../atResourcesCore.js';

describe('atResourcesCore skill link sync degradation', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    warnSpy.mockClear();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeProject() {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-at-res-core-'));
    tempDirs.push(dir);
    await mkdir(path.join(dir, '.agents', 'skills', 'grill-me'), { recursive: true });
    await mkdir(path.join(dir, '.claude', 'skills'), { recursive: true });
    await writeFile(path.join(dir, 'readme.txt'), 'hello');
    const identity = await captureProjectRoot(dir);
    return { dir, identity };
  }

  it('degrades controlled WSL/write-denial skill sync errors to structured warn and still returns @ resources', async () => {
    const { dir, identity } = await makeProject();
    const err = Object.assign(new Error('wsl unavailable'), {
      code: 'WSL_SKILL_LINK_UNAVAILABLE',
      cause: Object.assign(new Error('wsl1'), { code: 'WSL1_UNSUPPORTED' }),
    });

    const result = await scanAtResourceCatalog(
      'pi',
      { workingDir: dir, query: 'readme' },
      async () => [identity],
      () => undefined,
      async () => {
        throw err;
      },
    );

    expect(result.success).toBe(true);
    expect(result.items.map((item) => item.relPath)).toEqual(['readme.txt']);
    expect(warnSpy).toHaveBeenCalledWith(
      'at-resource skill link sync degraded',
      expect.objectContaining({
        op: 'prepareSkillLinks',
        code: 'WSL_SKILL_LINK_UNAVAILABLE',
      }),
    );
  });

  it('keeps throwing security/boundary errors from prepareSkillLinks instead of degrading', async () => {
    const { dir, identity } = await makeProject();

    const result = await scanAtResourceCatalog(
      'pi',
      { workingDir: dir, query: 'readme' },
      async () => [identity],
      () => undefined,
      async () => {
        throw new Error('Project skill directory changed');
      },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('Project skill directory changed');
    expect(result.items).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('fails closed when session check revokes during prepareSkillLinks failure', async () => {
    const { dir, identity } = await makeProject();
    let revoked = false;
    const check = () => {
      if (revoked) throw new Error('session revoked');
    };

    await expect(
      scanAtResourceCatalog(
        'pi',
        { workingDir: dir, query: 'readme' },
        async () => [identity],
        check,
        async () => {
          revoked = true;
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        },
      ),
    ).rejects.toThrow(/session revoked/);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
