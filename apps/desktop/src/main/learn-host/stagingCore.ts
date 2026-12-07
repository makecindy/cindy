import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readBoundedFileNoFollowWithStat } from '../utils/readBoundedFile.js';
import { isIgnoredSkillPackagePath } from '../skillhub/packageIgnore';
import type { ProposalFile } from './stagingValidation.pure';

export { REFERENCE_DIR_NAME } from './stagingValidation.pure';
import {
  MAX_PROPOSAL_FILES,
  MAX_PROPOSAL_TOTAL_BYTES,
  PROPOSAL_NOISE_ENTRIES as NOISE_ENTRIES,
  REFERENCE_DIR_NAME,
} from './stagingValidation.pure';

const TEXT_READ_MAX = 1024 * 1024;

export interface ScanStagingResult {
  candidates: Array<{ dirName: string; absPath: string; files: ProposalFile[]; violations: string[] }>;
}

export async function collectLearnProposalFiles(rootDir: string): Promise<{ files: ProposalFile[]; violations: string[] }> {
  const out: ProposalFile[] = [];
  const violations: string[] = [];
  let acceptedFileCount = 0;
  let acceptedTotalBytes = 0;
  let capExceeded = false;
  const root = await fs.promises.realpath(rootDir).catch(() => null);
  if (!root) return { files: out, violations };
  const realRoot = root;

  const recordCapViolation = (relPath: string): void => {
    if (capExceeded) return;
    capExceeded = true;
    violations.push(relPath);
  };

  async function walk(dir: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = (await fs.promises.readdir(dir, { withFileTypes: true })).sort((a, b) => {
        if (a.name === 'SKILL.md') return -1;
        if (b.name === 'SKILL.md') return 1;
        return a.name.localeCompare(b.name);
      });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const relForCheck = path.relative(rootDir, full).split(path.sep).join('/');
      if (NOISE_ENTRIES.has(e.name) || isIgnoredSkillPackagePath(relForCheck)) continue;
      if (capExceeded) continue;
      if (e.isSymbolicLink() || (!e.isDirectory() && !e.isFile())) {
        violations.push(relForCheck);
        continue;
      }
      if (e.isDirectory()) {
        await walk(full);
        continue;
      }
      const rel = relForCheck;
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(full);
      } catch {
        violations.push(rel);
        continue;
      }
      if (!stat.isFile()) {
        violations.push(rel);
        continue;
      }
      if (stat.size > MAX_PROPOSAL_TOTAL_BYTES) {
        recordCapViolation(relForCheck);
        continue;
      }
      if (
        acceptedFileCount + 1 > MAX_PROPOSAL_FILES ||
        acceptedTotalBytes + stat.size > MAX_PROPOSAL_TOTAL_BYTES
      ) {
        recordCapViolation(relForCheck);
        continue;
      }
      acceptedFileCount += 1;
      acceptedTotalBytes += stat.size;
      try {
        const file = await readBoundedFileNoFollowWithStat(full, stat.size, {
          containWithin: realRoot, nonBlocking: true,
        });
        if (!file || file.bytes.length !== stat.size) {
          violations.push(rel);
          continue;
        }
        out.push({
          relPath: rel,
          size: file.bytes.length,
          text: stat.size <= TEXT_READ_MAX && !file.bytes.includes(0) ? file.bytes.toString('utf8') : null,
          contentHash: crypto.createHash('sha256').update(file.bytes).digest('hex'),
          executable: (file.stat.mode & 0o100n) !== 0n,
        });
      } catch {
        violations.push(rel);
      }
    }
  }

  await walk(rootDir);
  return { files: out, violations };
}

interface LearnStagingDeps {
  root(): string;
  dirForRun(runId: string): string;
  mutations: {
    mkdir(directory: string, options: { recursive: true }): Promise<unknown>;
    rm(file: string, options: { recursive: true; force: true }): Promise<void>;
    rename(from: string, to: string): Promise<void>;
    writeFile(file: string, text: string, encoding: 'utf8'): Promise<void>;
  };
  log: { warn(...args: unknown[]): void; info(...args: unknown[]): void };
  maskPath(value: string): string;
}

export function createLearnStaging(deps: LearnStagingDeps) {
  const { mutations, log, maskPath } = deps;

  function stagingRoot(): string {
    return deps.root();
  }

  function stagingDirForRun(runId: string): string {
    return deps.dirForRun(runId);
  }

  async function createStagingDir(runId: string): Promise<string> {
    const dir = stagingDirForRun(runId);
    await mutations.mkdir(dir, { recursive: true });
    return dir;
  }

  async function cleanupStaging(runId: string): Promise<void> {
    const dir = stagingDirForRun(runId);
    try {
      await mutations.rm(dir, { recursive: true, force: true });
    } catch (err) {
      log.warn(`cleanupStaging failed for ${maskPath(dir)}:`, err);
    }
    await mutations
      .rm(path.join(stagingRoot(), `${runId}.apply`), { recursive: true, force: true })
      .catch(() => undefined);
  }

  async function scanStaging(runId: string): Promise<ScanStagingResult> {
    const root = stagingDirForRun(runId);
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(root, { withFileTypes: true });
    } catch {
      return { candidates: [] };
    }

    const candidates: ScanStagingResult['candidates'] = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (NOISE_ENTRIES.has(e.name) || e.name.startsWith('.')) continue;
      const absPath = path.join(root, e.name);
      const { files, violations } = await collectLearnProposalFiles(absPath);
      if (!files.some((f) => f.relPath === 'SKILL.md')) continue;
      candidates.push({ dirName: e.name, absPath, files, violations });
    }
    return { candidates };
  }

  async function stripUnreviewedEntries(skillDir: string): Promise<void> {
    async function walk(dir: string): Promise<void> {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        const rel = path.relative(skillDir, full).split(path.sep).join('/');
        if (NOISE_ENTRIES.has(e.name) || isIgnoredSkillPackagePath(rel) || e.isSymbolicLink() || (!e.isDirectory() && !e.isFile())) {
          try {
            await mutations.rm(full, { recursive: true, force: true });
          } catch (err) {
            log.warn(`strip unreviewed entry failed: ${maskPath(full)}`, err);
            throw new Error(`failed to strip unreviewed entry ${rel}: ${String(err)}`);
          }
          continue;
        }
        if (e.isDirectory()) await walk(full);
      }
    }
    await walk(skillDir);
  }

  async function writeReferenceFiles(
    runId: string,
    slug: string,
    files: Array<{ path: string; content: string }>,
  ): Promise<string> {
    const refRoot = path.join(stagingDirForRun(runId), REFERENCE_DIR_NAME, slug);
    await mutations.mkdir(refRoot, { recursive: true });
    for (const file of files) {
      const dest = path.resolve(refRoot, file.path);
      if (!dest.startsWith(path.resolve(refRoot) + path.sep) && dest !== path.resolve(refRoot)) {
        log.warn(`skip reference file escaping refRoot: ${file.path}`);
        continue;
      }
      await mutations.mkdir(path.dirname(dest), { recursive: true });
      await mutations.writeFile(dest, file.content, 'utf8');
    }
    return refRoot;
  }

  async function renameProposalDir(absPath: string, newName: string): Promise<string> {
    const target = path.join(path.dirname(absPath), newName);
    await mutations.rename(absPath, target);
    return target;
  }

  function applyFreezeWrapper(runId: string): string {
    return path.join(stagingRoot(), `${runId}.apply`);
  }

  async function freezeProposal(runId: string, dirName: string): Promise<string> {
    const wrapper = applyFreezeWrapper(runId);
    await mutations.rm(wrapper, { recursive: true, force: true });
    await mutations.mkdir(wrapper, { recursive: true });
    const dest = path.join(wrapper, dirName);
    await mutations.rename(path.join(stagingDirForRun(runId), dirName), dest);
    return dest;
  }

  async function collectProposalFiles(
    rootDir: string,
  ): Promise<{ files: ProposalFile[]; violations: string[] }> {
    return collectLearnProposalFiles(rootDir);
  }

  async function unfreezeProposal(frozenAbsPath: string, runId: string): Promise<void> {
    const dest = path.join(stagingDirForRun(runId), path.basename(frozenAbsPath));
    try {
      if (fs.existsSync(dest)) {
        await mutations.rm(frozenAbsPath, { recursive: true, force: true });
      } else {
        await mutations.rename(frozenAbsPath, dest);
      }
    } catch (err) {
      log.warn(`unfreezeProposal failed for ${maskPath(frozenAbsPath)}:`, err);
    }
    await mutations
      .rm(applyFreezeWrapper(runId), { recursive: true, force: true })
      .catch(() => undefined);
  }

  async function computeTargetDirFingerprint(dir: string): Promise<string> {
    const entries: string[] = [];
    async function walk(cur: string): Promise<void> {
      let dirents: fs.Dirent[];
      try {
        dirents = await fs.promises.readdir(cur, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of dirents) {
        const full = path.join(cur, e.name);
        const rel = path.relative(dir, full).split(path.sep).join('/');
        let st: fs.Stats;
        try {
          st = await fs.promises.lstat(full);
        } catch {
          continue;
        }
        const type = st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : st.isFile() ? 'f' : 'o';
        entries.push(`${rel}\0${type}\0${st.size}\0${Math.floor(st.mtimeMs)}`);
        if (st.isDirectory()) await walk(full);
      }
    }
    await walk(dir);
    entries.sort();
    const h = crypto.createHash('sha256');
    for (const line of entries) {
      h.update(line);
      h.update('\n');
    }
    return h.digest('hex');
  }

  async function sweepOrphans(keepRunIds: ReadonlySet<string>): Promise<void> {
    const root = stagingRoot();
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || keepRunIds.has(e.name)) continue;
      const dir = path.join(root, e.name);
      try {
        await mutations.rm(dir, { recursive: true, force: true });
        log.info(`swept orphan staging dir ${maskPath(dir)}`);
      } catch (err) {
        log.warn(`sweep failed for ${maskPath(dir)}:`, err);
      }
    }
  }

  return {
    stagingRoot,
    stagingDirForRun,
    createStagingDir,
    cleanupStaging,
    scanStaging,
    stripUnreviewedEntries,
    writeReferenceFiles,
    renameProposalDir,
    freezeProposal,
    collectProposalFiles,
    unfreezeProposal,
    computeTargetDirFingerprint,
    sweepOrphans,
  };
}
