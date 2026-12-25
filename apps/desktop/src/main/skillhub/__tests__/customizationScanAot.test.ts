import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { spawnTypeScriptHelper } from '../../../test/aotHelperChild';

function nextMessage(child: ReturnType<typeof spawnTypeScriptHelper>): Promise<unknown> {
  return new Promise(resolve => child.once('message', resolve));
}

it('projects skill lists and inspects grants over the stdio JSONL protocol', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-aot-scan-'));
  const projectChild = spawnTypeScriptHelper('src/main/skillhub/customizationScanProcess.ts', { cwd: root });
  try {
    const response = nextMessage(projectChild);
    projectChild.postMessage({
      kind: 'project',
      id: 'project-1',
      input: {
        projects: [],
        listed: { items: [], errors: [] },
        registryEntries: [],
        managedSkillRoots: [],
        builtInSkills: [],
        disabledPaths: [],
        userDataDir: root,
        appDataDir: root,
      },
    });
    const result = await response as { kind: string; id: string; result: { skills: unknown[]; sources: unknown[] } };
    expect(result.kind).toBe('result');
    expect(result.id).toBe('project-1');
    expect(Array.isArray(result.result.skills)).toBe(true);
    expect(Array.isArray(result.result.sources)).toBe(true);
  } finally {
    projectChild.kill();
    await projectChild.closed;
  }
  const grantsChild = spawnTypeScriptHelper('src/main/skillhub/customizationScanProcess.ts', { cwd: root });
  try {
    const response = nextMessage(grantsChild);
    grantsChild.postMessage({
      kind: 'grants',
      id: 'grants-1',
      input: { skills: [], managedSkillRoots: [], builtInSkills: [] },
    });
    const result = await response as { kind: string; id: string; result: { entries: unknown[]; records: unknown[]; files: unknown[] } };
    expect(result).toMatchObject({ kind: 'result', id: 'grants-1' });
    expect([result.result.entries, result.result.records, result.result.files]).toEqual([[], [], []]);
  } finally {
    grantsChild.kill();
    await grantsChild.closed;
    await rm(root, { recursive: true, force: true });
  }
});
