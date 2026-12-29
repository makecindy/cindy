import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SetupSnapshotSkill } from '@cindy/device-link';
import type { ImportLocalParams, importLocalSkill, inspectLocalSkill } from '../skillhub/importLocalSkill.js';
import type { ScanResult, Skill } from '../skillhub/scanner.js';
import type { SetupWriter } from './setupExecutionCore.js';
import type { SetupTransferApplyDeps } from './transferApply.js';
import { requestSetupTransfer } from './transfer.js';

type Identity = { userId: string | null; dataOwnerId: string | null };
export type SetupPreviewSkill = Pick<SetupSnapshotSkill, 'name' | 'catalogScope' | 'enabled'> & {
  origin?: SetupSnapshotSkill['origin'];
};
export type TargetSkillFact = { enabled: boolean; conflict?: false } | { conflict: true };
type RemoteReply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

export function setupSkillScanOptions() {
  return { projects: [], requireComplete: true };
}

export function setupScannedSkills(result: Partial<ScanResult> | undefined, target: 'Host' | 'Desktop'): Skill[] {
  if (!Array.isArray(result?.skills) || result.sources?.some(
    source => source.scope === 'global' && source.kind === 'skill' && source.status.state === 'error',
  )) {
    throw Object.assign(new Error(`${target} skill scan failed`), { code: 'SKILL_SCAN_FAILED' });
  }
  return result.skills;
}

function isGlobalSetupSkill(skill: Skill): boolean {
  return skill.scope === 'global' && skill.kind === 'skill' && !skill.builtIn && !skill.managedByPlugin;
}

function isCatalogOrigin(origin: string | null | undefined): boolean {
  return origin === 'installed' || origin === 'published';
}

function isSameSkillSource(skill: Skill, wanted: SetupPreviewSkill): boolean {
  const entry = skill.registryEntry;
  if (wanted.catalogScope) {
    return skill.registrySkillName === wanted.name && entry?.catalogScope === wanted.catalogScope;
  }
  if (isCatalogOrigin(wanted.origin)) {
    return skill.registrySkillName === wanted.name && isCatalogOrigin(entry?.origin) && !entry?.catalogScope;
  }
  return !entry?.catalogScope && !isCatalogOrigin(entry?.origin);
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
  return async (wanted: readonly SetupPreviewSkill[] = []): Promise<Map<string, TargetSkillFact>> => {
    const skills = await list();
    if (wanted.length === 0) {
      return new Map(setupGlobalSkills(skills).map((skill) => [
        skill.registrySkillName ?? skill.name,
        { enabled: skill.cindyEnabled !== false },
      ]));
    }
    const eligible = skills.filter(isGlobalSetupSkill);
    const states = new Map<string, TargetSkillFact>();
    for (const item of wanted) {
      const sameName = eligible.filter((skill) => (skill.registrySkillName ?? skill.name) === item.name);
      if (sameName.length === 0) continue;
      const sameSource = sameName.filter((skill) => isSameSkillSource(skill, item));
      if (sameSource.length > 0) {
        states.set(item.name, { enabled: sameSource.some((skill) => skill.cindyEnabled !== false) });
      } else {
        states.set(item.name, { conflict: true });
      }
    }
    return states;
  };
}

export function setupSkillLookup(list: () => Promise<readonly Skill[]>, busy: (name: string) => unknown) {
  return async (name: string, wanted?: SetupPreviewSkill) => {
    if (busy(name)) throw new Error('Skill busy');
    const candidates = (await list()).filter((skill) =>
      isGlobalSetupSkill(skill) && (skill.registrySkillName ?? skill.name) === name);
    let skill: Skill | undefined;
    if (wanted) {
      const sameSource = candidates.filter((candidate) => isSameSkillSource(candidate, wanted));
      if (sameSource.length > 1) throw new Error('Ambiguous migration target');
      skill = sameSource[0];
    } else {
      if (candidates.length > 1) throw new Error('Ambiguous migration target');
      skill = candidates[0];
    }
    if (busy(name)) throw new Error('Skill busy');
    return skill ? { absolutePath: skill.absolutePath, enabled: skill.cindyEnabled !== false,
      version: skill.registryEntry?.version ?? null, catalogScope: skill.registryEntry?.catalogScope ?? null } : null;
  };
}

export type SetupSkillWrite = SetupWriter | ((write: (writer: SetupWriter) => Promise<void>) => Promise<void>);
export type SetupSkillIdentity = { version: string | null; catalogScope: string | null };

export function setupSkillIdentityLookup(scan: () => Promise<readonly Skill[]>) {
  return async (absolutePath: string): Promise<SetupSkillIdentity | null> => {
    const skill = (await scan()).find(candidate => candidate.absolutePath === absolutePath);
    return skill ? {
      version: skill.registryEntry?.version ?? null,
      catalogScope: skill.registryEntry?.catalogScope ?? null,
    } : null;
  };
}

export function setupSkillIdentityMatches(current: SetupSkillIdentity | null, expected: SetupSkillIdentity) {
  if (!current) return false;
  const unversioned = expected.catalogScope === null && expected.version === null;
  return current.catalogScope === expected.catalogScope && (current.version === expected.version || unversioned);
}

export function runSetupSkillWrite(scope: SetupSkillWrite | undefined, write: (writer?: SetupWriter) => Promise<void>) {
  return typeof scope === 'function' ? scope(write) : write(scope);
}

export function setupSkillEnabledSetter(ports: {
  acquire(name: string): (() => void) | null;
  setEnabled(absolutePath: string, enabled: boolean, canMutate: () => boolean, discoveryPaths: readonly string[],
    publishLocked?: SetupWriter['publishLocked']): Promise<void>;
  changed(): void;
  identify(absolutePath: string): Promise<SetupSkillIdentity | null>;
}) {
  return async (absolutePath: string, enabled: boolean, scope?: SetupSkillWrite,
    expected?: SetupSkillIdentity): Promise<void> => {
    const name = absolutePath.split(/[\\/]/).filter(Boolean).pop() ?? absolutePath;
    const release = ports.acquire(name);
    if (!release) throw Object.assign(new Error('Skill busy'), { code: 'SKILL_BUSY' });
    let held = true;
    try {
      await runSetupSkillWrite(scope, async writer => {
        if (expected && !setupSkillIdentityMatches(await ports.identify(absolutePath), expected)) {
          throw Object.assign(new Error('Skill content changed during migration'), { code: 'PRECONDITION_FAILED' });
        }
        await ports.setEnabled(absolutePath, enabled, () => {
          writer?.assertCurrent();
          return true;
        }, [], writer?.publishLocked);
        held = false;
        release();
        ports.changed();
      });
    } finally {
      if (held) release();
    }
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
