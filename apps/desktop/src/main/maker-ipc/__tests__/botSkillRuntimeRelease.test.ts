import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cachedBotSkillRuntime,
  disposeBotSkillRuntimeCache,
  withBotSkillRuntimeReleased,
} from '../botSkillRuntimeCache.js';

const temps: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  await disposeBotSkillRuntimeCache();
  await Promise.all(temps.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function projection(root: string, description: string) {
  return {
    pluginRoot: root,
    skills: [{ name: 'demo', description, path: path.join(root, 'skills', 'demo'), filePath: path.join(root, 'skills', 'demo', 'SKILL.md') }],
  };
}

describe('botSkillRuntimeCache scoped release', () => {
  it('releases only watchers under the target directory and preserves workspace2', async () => {
    const base = await tempDir('cindy-skill-release-boundary-');
    const ws = path.join(base, 'workspace');
    const ws2 = path.join(base, 'workspace2');
    const agents1 = path.join(ws, '.agents');
    const agents2 = path.join(ws2, '.agents');
    await fs.mkdir(path.join(agents1, 'skills'), { recursive: true });
    await fs.mkdir(path.join(agents2, 'skills'), { recursive: true });
    const build1 = vi.fn(async () => projection(agents1, 'one'));
    const build1Query = vi.fn(async () => projection(agents1, 'one-q'));
    const build2 = vi.fn(async () => projection(agents2, 'two'));

    await cachedBotSkillRuntime(agents1, build1, 'runtime');
    await cachedBotSkillRuntime(agents1, build1Query, 'query');
    await cachedBotSkillRuntime(agents2, build2, 'runtime');

    const moved = path.join(base, 'moved-workspace');
    await withBotSkillRuntimeReleased(ws, async () => {
      await fs.rename(ws, moved);
    });
    await expect(fs.lstat(moved)).resolves.toBeTruthy();

    await cachedBotSkillRuntime(agents2, build2, 'runtime');
    expect(build2).toHaveBeenCalledTimes(1);

    await withBotSkillRuntimeReleased(ws2, async () => {
      expect(await disposeBotSkillRuntimeCache()).toBe(0);
    });
  });

  it.runIf(process.platform === 'win32')('matches Windows case differences and 8.3 short paths consistently', async () => {
    const base = await tempDir('cindy-skill-release-win32-');
    const ws = path.join(base, 'LongWorkspaceName');
    const agents = path.join(ws, '.agents');
    await fs.mkdir(path.join(agents, 'skills'), { recursive: true });
    const shortWs = execFileSync('cmd.exe', ['/d', '/c', `for %I in (${ws}) do @echo %~sI`], {
      encoding: 'utf8',
    }).trim();
    const mixedCaseAgents = agents.toUpperCase();

    await cachedBotSkillRuntime(mixedCaseAgents, async () => projection(agents, 'win'));

    const moved = path.join(base, 'MovedTarget');
    await withBotSkillRuntimeReleased(shortWs, async () => {
      expect(await disposeBotSkillRuntimeCache()).toBe(0);
      await fs.rename(ws, moved);
    });
    await expect(fs.lstat(moved)).resolves.toBeTruthy();
  });

  it('does not wait for in-flight loading and prevents it from reopening watchers', async () => {
    const base = await tempDir('cindy-skill-release-inflight-');
    const ws = path.join(base, 'workspace');
    const agents = path.join(ws, '.agents');
    await fs.mkdir(path.join(agents, 'skills'), { recursive: true });

    let enteredBuild!: () => void;
    const buildEntered = new Promise<void>((resolve) => { enteredBuild = resolve; });
    let finishBuild!: () => void;
    const buildGate = new Promise<void>((resolve) => { finishBuild = resolve; });

    const inflight = cachedBotSkillRuntime(agents, async () => {
      enteredBuild();
      await buildGate;
      return projection(agents, 'slow');
    });
    await buildEntered;

    const moved = path.join(base, 'moved-inflight');
    await withBotSkillRuntimeReleased(ws, async () => {
      await fs.rename(ws, moved);
    });
    await expect(fs.lstat(moved)).resolves.toBeTruthy();

    finishBuild();
    expect((await inflight).skills[0].description).toBe('slow');
    expect(await disposeBotSkillRuntimeCache()).toBe(0);
  });

  it('skips opening watchers when a release starts between the release check and watcher setup', async () => {
    for (const depth of [0, 1, 2, 3, 4, 5]) {
      const base = await tempDir('cindy-skill-release-narrow-race-');
      const ws = path.join(base, 'workspace');
      const agents = path.join(ws, '.agents');
      await fs.mkdir(path.join(agents, 'skills'), { recursive: true });

      const canonicalWs = await fs.realpath(ws);
      const realRealpath = fs.realpath.bind(fs);
      const realStat = fs.stat.bind(fs);
      let releaseRealpath!: (value: string) => void;
      const realpathGate = new Promise<string>((resolve) => { releaseRealpath = resolve; });
      let pausedRealpath = false;
      const realpathSpy = vi.spyOn(fs, 'realpath').mockImplementation(((target: Parameters<typeof fs.realpath>[0], opts?: Parameters<typeof fs.realpath>[1]) => {
        if (!pausedRealpath && path.resolve(String(target)) === path.resolve(ws)) {
          pausedRealpath = true;
          return realpathGate;
        }
        return realRealpath(target, opts as never);
      }) as typeof fs.realpath);

      const moved = path.join(base, 'moved-race');
      let enteredWork!: () => void;
      const workEntered = new Promise<void>((resolve) => { enteredWork = resolve; });
      let finishWork!: () => void;
      const workGate = new Promise<void>((resolve) => { finishWork = resolve; });

      const releasePromise = withBotSkillRuntimeReleased(ws, async () => {
        enteredWork();
        await workGate;
        await fs.rename(ws, moved);
      });

      await vi.waitFor(() => expect(pausedRealpath).toBe(true));

      let statCount = 0;
      const statSpy = vi.spyOn(fs, 'stat').mockImplementation((async (target: Parameters<typeof fs.stat>[0], opts?: Parameters<typeof fs.stat>[1]) => {
        const result = await realStat(target, opts as never);
        statCount += 1;
        if (statCount === 2) {
          let chain = Promise.resolve();
          for (let i = 0; i < depth; i += 1) chain = chain.then(() => undefined);
          void chain.then(() => releaseRealpath(canonicalWs));
        }
        return result;
      }) as typeof fs.stat);

      try {
        const loaded = cachedBotSkillRuntime(agents, async () => {
          await workEntered;
          return projection(agents, 'race');
        });
        await workEntered;
        finishWork();
        await releasePromise;
        await expect(fs.lstat(moved)).resolves.toBeTruthy();
        expect((await loaded).skills[0].description).toBe('race');
        expect(await disposeBotSkillRuntimeCache(), `depth=${depth}`).toBe(0);
      } finally {
        statSpy.mockRestore();
        realpathSpy.mockRestore();
      }
    }
  });

  it('skips opening watchers during an active release and rebuilds cleanly if the move fails', async () => {
    const base = await tempDir('cindy-skill-release-recover-');
    const ws = path.join(base, 'workspace');
    const agents = path.join(ws, '.agents');
    const skillFile = path.join(agents, 'skills', 'demo', 'SKILL.md');
    await fs.mkdir(path.dirname(skillFile), { recursive: true });
    await fs.writeFile(skillFile, 'v1', 'utf8');

    const read = () => cachedBotSkillRuntime(agents, async () => projection(agents, await fs.readFile(skillFile, 'utf8')));
    expect((await read()).skills[0].description).toBe('v1');

    await expect(withBotSkillRuntimeReleased(ws, async () => {
      const during = await read();
      expect(during.skills[0].description).toBe('v1');
      expect(await disposeBotSkillRuntimeCache()).toBe(0);
      throw new Error('move failed');
    })).rejects.toThrow('move failed');

    expect((await read()).skills[0].description).toBe('v1');
    await fs.writeFile(skillFile, 'v2', 'utf8');
    await vi.waitFor(async () => {
      expect((await read()).skills[0].description).toBe('v2');
    });
  });
});
