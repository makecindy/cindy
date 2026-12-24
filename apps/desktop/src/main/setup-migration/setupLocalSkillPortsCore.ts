import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SetupSnapshotSkill } from '@cindy/device-link';
import type { ImportLocalParams, importLocalSkill, inspectLocalSkill } from '../skillhub/importLocalSkill.js';
import type { Skill } from '../skillhub/scanner.js';
import type { SetupWriter } from './setupExecutionCore.js';
import type { SetupTransferApplyDeps } from './transferApply.js';
import { requestSetupTransfer } from './transfer.js';

type Identity = { userId: string | null; dataOwnerId: string | null };
export type SetupPreviewSkill = Pick<SetupSnapshotSkill, 'name' | 'catalogScope' | 'enabled'>;
type RemoteReply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

function isGlobalSetupSkill(skill: Skill): boolean {
  return skill.scope === 'global' && skill.kind === 'skill' && !skill.builtIn && !skill.managedByPlugin;
}

export function setupGlobalSkills(skills: readonly Skill[], requireUnique?: string): Skill[] {
  const byName = new Map<string, Skill>();
  for (const skill of skills) {
    if (!isGlobalSetupSkill(skill)) continue;
    const name = skill.registrySkillName ?? skill.name;
    if (requireUnique === name && byName.has(name)) throw new Error('Ambiguous migration target');
    if (!byName.has(name)) byName.set(name, skill);
  }
  return [...byName.values()];
}

export function setupLocalSkillState(list: () => Promise<readonly Skill[]>) {
  return async (wanted: readonly SetupPreviewSkill[] = []) => {
    const skills = await list();
    const states = new Map(setupGlobalSkills(skills).map((skill) => [
      skill.registrySkillName ?? skill.name,
      { enabled: skill.cindyEnabled !== false },
    ]));
    for (const { name, catalogScope } of wanted) {
      if (!catalogScope || !states.has(name)) continue;
      const sameSource = skills.filter((skill) =>
        isGlobalSetupSkill(skill) &&
        skill.registrySkillName === name &&
        skill.registryEntry?.catalogScope === catalogScope);
      if (!sameSource.length) continue;
      states.set(name, { enabled: sameSource.some((skill) => skill.cindyEnabled !== false) });
    }
    return states;
  };
}

export function setupSkillLookup(list: (requireUnique?: string) => Promise<Skill[]>, busy: (name: string) => unknown) {
  return async (name: string) => {
    if (busy(name)) throw new Error('Skill busy');
    const skill = (await list(name)).find((candidate) => (candidate.registrySkillName ?? candidate.name) === name);
    if (busy(name)) throw new Error('Skill busy');
    return skill ? { absolutePath: skill.absolutePath, enabled: skill.cindyEnabled !== false,
      version: skill.registryEntry?.version ?? null, catalogScope: skill.registryEntry?.catalogScope ?? null } : null;
  };
}

export function setupSkillEnabledSetter(ports: {
  acquire(name: string): (() => void) | null;
  setEnabled(absolutePath: string, enabled: boolean, canMutate: () => boolean, discoveryPaths: readonly string[],
    publishLocked?: SetupWriter['publishLocked']): Promise<void>;
  changed(): void;
}) {
  return async (absolutePath: string, enabled: boolean, writer?: SetupWriter): Promise<void> => {
    const name = absolutePath.split(/[\\/]/).filter(Boolean).pop() ?? absolutePath;
    const release = ports.acquire(name);
    if (!release) throw Object.assign(new Error('Skill busy'), { code: 'SKILL_BUSY' });
    try {
      await ports.setEnabled(absolutePath, enabled, () => {
        writer?.assertCurrent();
        return true;
      }, [], writer?.publishLocked);
    } finally {
      release();
    }
    ports.changed();
  };
}

export function setupTransferClient(deviceId: string, call: (target: string, request: unknown) => Promise<RemoteReply>):
  SetupTransferApplyDeps['transfer'] {
  return (input) => requestSetupTransfer({
    invoke: async (target, request) => {
      const reply = await call(target, request);
      if (reply.ok) return reply.result;
      throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
    },
    randomId: () => randomUUID(),
  }, { deviceId, ...input });
}

export function setupLocalSkillImporter(ports: {
  identity(): Identity;
  inspect: typeof inspectLocalSkill;
  install(params: ImportLocalParams): ReturnType<typeof importLocalSkill>;
  changed(): void;
}) {
  const importIdentity = ports.identity();
  const assertImportIdentity = () => {
    const current = ports.identity();
    if (current.userId !== importIdentity.userId || current.dataOwnerId !== importIdentity.dataOwnerId) {
      throw Object.assign(new Error('The signed-in account changed'), { code: 'SETUP_PLAN_EXPIRED' });
    }
  };
  return async (expectedName: string, archive: Buffer, assertCurrent: () => void, writer?: SetupWriter) => {
    const owner = {
      ...importIdentity,
      beforePublish: writer?.check,
      assertCurrent: () => {
        writer?.assertCurrent();
        assertCurrent();
        assertImportIdentity();
      },
    };
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-setup-skill-'));
    try {
      const safeFileName = `${expectedName.replace(/[^A-Za-z0-9._-]/g, '_')}.zip`;
      const zipPath = path.join(tempDir, safeFileName);
      await fs.promises.writeFile(zipPath, archive);
      const inspected = await ports.inspect({ filePath: zipPath });
      if (!inspected.success) {
        throw Object.assign(new Error(inspected.errorCode), { code: `SKILL_${inspected.errorCode}` });
      }
      if (inspected.name !== expectedName) {
        throw Object.assign(new Error('SKILL_INVALID_NAME'), { code: 'SKILL_INVALID_NAME' });
      }
      owner.assertCurrent();
      const imported = await ports.install({ filePath: zipPath, force: false, owner });
      if (!imported.success) {
        throw Object.assign(new Error(imported.errorCode), { code: `SKILL_${imported.errorCode}` });
      }
      ports.changed();
      return { absolutePath: imported.absolutePath };
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}
