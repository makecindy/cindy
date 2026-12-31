import fs from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import { commitExists, findRepoRoot, getCurrentHead, getDiff, getDiffText } from '../git.js';
import { loadConfig, migrateLegacyContextRoot, resolvePaths, resolveReadOnlyPaths } from '../config.js';
import { buildIgnoreFilter } from '../ignore.js';
import { readKnowledgeFile, writeKnowledgeFile } from '../knowledge.js';
import {
  findKnowledgeIdsForFile,
  findEntryById,
  rebuildManifestFromDisk,
  readManifest,
  writeManifest,
} from '../manifest.js';
import { makeAdapter } from '../adapters/factory.js';
import { writeToc } from '../toc.js';

export interface UpdateOptions {
  since?: string;
  checkOnly?: boolean;
  cwd?: string;
}

export interface UpdateResult {
  updated: string[];
  staled: string[];
  readOnlySkipped: string[];
  uncoveredFiles: string[];
  skippedNoChange: boolean;
}

const REWRITE_INSTRUCTION = `
You are maintaining a piece of project knowledge for an AI agent's future reference.
Below you will see (1) the current knowledge file in markdown, and (2) a git diff
covering the relevant code change. Rewrite the markdown body so it reflects the
new code reality.

Rules:
- Keep the H2 section structure intact (是什么 / 关键抽象 / 模块边界 / 不要做的事 / 演进备忘 ...).
- If a section is unchanged, copy it through verbatim.
- "演进备忘" is append-only — keep all existing entries and append at most one new
  one-line entry summarising what THIS diff did and why (use the diff's commit
  intent if obvious; otherwise omit the new entry).
- Be concise. Bullet form for lists. No marketing language.
- Output ONLY the markdown body. Do NOT include the "---" frontmatter block.
`.trim();

export async function runUpdate(options: UpdateOptions = {}): Promise<UpdateResult> {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = await findRepoRoot(cwd);
  if (!options.checkOnly) migrateLegacyContextRoot(repoRoot);
  const paths = options.checkOnly ? resolveReadOnlyPaths(repoRoot) : resolvePaths(repoRoot);

  if (!fs.existsSync(paths.contextDir)) {
    throw new Error(
      `No .cindy/project-knowledge/ found in ${repoRoot}. Run \`project-context init\` first.`,
    );
  }

  const lockHandle = options.checkOnly ? null : tryAcquireLock(paths.lockPath);
  if (options.checkOnly ? fs.existsSync(paths.lockPath) : lockHandle === null) {
    console.log(chalk.dim('update: another instance is running (lock held). Skipping.'));
    return {
      updated: [],
      staled: [],
      readOnlySkipped: [],
      uncoveredFiles: [],
      skippedNoChange: false,
    };
  }

  try {
    const config = loadConfig(paths.configPath);
    const manifest = readManifest(paths.manifestPath);
    if (manifest.entries.length === 0) {
      throw new Error('Manifest is empty. Run `project-context init` first.');
    }

    const head = await getCurrentHead(repoRoot);
    const fallback = options.since ?? manifest.entries.find(entry => entry.last_synced_commit)?.last_synced_commit;
    if (!fallback) {
      throw new Error('No last_synced_commit found in manifest. Re-run `init`.');
    }

    const bases = new Map(manifest.entries.map(entry => [
      entry.id, options.since ?? (entry.last_synced_commit || fallback),
    ]));
    const refs = [...new Set(bases.values())].filter(ref => ref !== head);
    if (!refs.length) {
      console.log(chalk.dim(`update: HEAD == last sync (${head.slice(0, 7)}). Nothing to do.`));
      return {
        updated: [],
        staled: [],
        readOnlySkipped: [],
        uncoveredFiles: [],
        skippedNoChange: true,
      };
    }

    const diffs = new Map<string, Awaited<ReturnType<typeof getDiff>>>();
    const ignoreFilter = buildIgnoreFilter(repoRoot, config.ignore);
    let hasInterestingFiles = false;
    const idToFiles = new Map<string, string[]>();
    const uncovered = new Set<string>();
    const missingRefs = new Set<string>();
    for (const ref of refs) {
      if (!options.since && !(await commitExists(repoRoot, ref))) {
        missingRefs.add(ref);
        continue;
      }
      const diff = await getDiff(repoRoot, ref, head);
      diffs.set(ref, diff);
      for (const file of diff.files) {
        if (ignoreFilter.isIgnored(file)) continue;
        hasInterestingFiles = true;
        const ids = findKnowledgeIdsForFile(file, manifest);
        if (!ids.length) uncovered.add(file);
        for (const id of ids) {
          if (bases.get(id) !== ref) continue;
          if (!idToFiles.has(id)) idToFiles.set(id, []);
          idToFiles.get(id)!.push(file);
        }
      }
    }
    const uncoveredFiles = [...uncovered];
    const range = refs.map(ref => ref.slice(0, 7)).join(', ');
    if (!hasInterestingFiles && !missingRefs.size) {
      console.log(chalk.dim(`update: no interesting changes between ${range}..${head.slice(0, 7)}.`));
      if (!options.checkOnly) {
        bumpAllSyncedCommits(paths.modulesDir, paths.concernsDir, head);
        writeManifest(paths.manifestPath, rebuildManifestFromDisk(paths));
        writeToc(paths);
      }
      return {
        updated: [],
        staled: [],
        readOnlySkipped: [],
        uncoveredFiles: [],
        skippedNoChange: false,
      };
    }

    const adapter = options.checkOnly ? null : makeAdapter(config);

    const updated: string[] = [];
    const staled: string[] = [];
    const readOnlySkipped: string[] = [];

    for (const entry of manifest.entries) {
      const baseRef = bases.get(entry.id)!;
      if (!missingRefs.has(baseRef)) continue;
      const filePath = path.join(paths.contextDir, entry.path.replace(/\//g, path.sep));
      const knowledge = readKnowledgeFile(filePath);
      if (knowledge.frontmatter.auto_update === false) {
        readOnlySkipped.push(entry.id);
        continue;
      }
      if (!options.checkOnly) {
        if (!knowledge.frontmatter.stale) {
          knowledge.frontmatter.stale = true;
          knowledge.frontmatter.stale_reason = `sync commit ${baseRef.slice(0, 7)} is not available in this repository`;
          knowledge.frontmatter.last_synced_at = new Date().toISOString();
        }
        knowledge.frontmatter.last_synced_commit = head;
        writeKnowledgeFile(filePath, knowledge.frontmatter, knowledge.body);
      }
      staled.push(entry.id);
    }

    for (const [id, files] of idToFiles.entries()) {
      const entry = findEntryById(manifest, id);
      if (!entry) continue;
      const filePath = path.join(paths.contextDir, entry.path.replace(/\//g, path.sep));
      const knowledge = readKnowledgeFile(filePath);

      if (knowledge.frontmatter.auto_update === false) {
        readOnlySkipped.push(id);
        continue;
      }

      const baseRef = bases.get(id)!;
      const diff = diffs.get(baseRef)!;
      const moduleFileSet = new Set(files);
      let moduleLines = 0;
      for (const stat of diff.fileStats) {
        if (moduleFileSet.has(stat.file)) {
          moduleLines += stat.insertions + stat.deletions;
        }
      }

      const isSmall =
        files.length <= config.small_diff_threshold.files &&
        moduleLines <= config.small_diff_threshold.lines;

      if (!isSmall) {
        if (options.checkOnly) {
          staled.push(id);
          continue;
        }
        if (!knowledge.frontmatter.stale) {
          knowledge.frontmatter.stale = true;
          knowledge.frontmatter.stale_reason = `${head.slice(0, 7)}: ${files.length} file(s), ${moduleLines} line(s) changed`;
          knowledge.frontmatter.last_synced_commit = head;
          knowledge.frontmatter.last_synced_at = new Date().toISOString();
          writeKnowledgeFile(filePath, knowledge.frontmatter, knowledge.body);
        }
        staled.push(id);
        continue;
      }

      if (options.checkOnly) {
        updated.push(id);
        continue;
      }

      const diffText = await getDiffText(repoRoot, baseRef, head, files);
      try {
        const fullOld = fs.readFileSync(filePath, 'utf8');
        const newBody = await adapter!.rewriteKnowledge({
          oldContent: fullOld,
          diff: diffText,
          instruction: REWRITE_INSTRUCTION,
        });
        const bodyChanged = newBody.trim() !== knowledge.body.trim();
        const metaChanged =
          knowledge.frontmatter.stale ||
          knowledge.frontmatter.last_synced_commit !== head;
        if (bodyChanged || metaChanged) {
          knowledge.frontmatter.stale = false;
          knowledge.frontmatter.stale_reason = null;
          knowledge.frontmatter.last_synced_commit = head;
          knowledge.frontmatter.last_synced_at = new Date().toISOString();
          writeKnowledgeFile(filePath, knowledge.frontmatter, bodyChanged ? newBody : knowledge.body);
        }
        updated.push(id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(chalk.red(`  ! ${id} update failed: ${msg}`));
        if (!knowledge.frontmatter.stale) {
          knowledge.frontmatter.stale = true;
          knowledge.frontmatter.stale_reason = `update failed at ${head.slice(0, 7)}: ${msg.split('\n')[0]}`;
          knowledge.frontmatter.last_synced_commit = head;
          knowledge.frontmatter.last_synced_at = new Date().toISOString();
          writeKnowledgeFile(filePath, knowledge.frontmatter, knowledge.body);
        }
        staled.push(id);
      }
    }

    if (!options.checkOnly) {
      writeManifest(paths.manifestPath, rebuildManifestFromDisk(paths));
      writeToc(paths);
    }

    console.log(chalk.bold(`project-context update`));
    console.log(`  diff: ${range}..${head.slice(0, 7)}`);
    console.log(
      `  ${chalk.green(`updated: ${updated.length}`)}, ` +
        `${chalk.yellow(`staled: ${staled.length}`)}, ` +
        `${chalk.dim(`read-only skipped: ${readOnlySkipped.length}`)}, ` +
        `${chalk.dim(`uncovered files: ${uncoveredFiles.length}`)}`,
    );
    if (updated.length > 0) {
      for (const id of updated) console.log(`    ~ ${id}`);
    }
    if (staled.length > 0) {
      for (const id of staled) console.log(chalk.yellow(`    s ${id}`));
    }
    if (readOnlySkipped.length > 0) {
      for (const id of readOnlySkipped) console.log(chalk.dim(`    r ${id}  (auto_update=false)`));
    }
    if (uncoveredFiles.length > 0) {
      console.log(chalk.dim('  uncovered files (consider adding a module/concern):'));
      for (const f of uncoveredFiles.slice(0, 20)) console.log(chalk.dim(`    - ${f}`));
      if (uncoveredFiles.length > 20) {
        console.log(chalk.dim(`    ... +${uncoveredFiles.length - 20} more`));
      }
    }
    if (options.checkOnly) {
      console.log(chalk.dim('  (check-only: no files written)'));
    }

    return { updated, staled, readOnlySkipped, uncoveredFiles, skippedNoChange: false };
  } finally {
    releaseLock(paths.lockPath, lockHandle);
  }
}

function bumpAllSyncedCommits(modulesDir: string, concernsDir: string, head: string): void {
  for (const dir of [modulesDir, concernsDir]) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.md'))) {
      const filePath = path.join(dir, file);
      const knowledge = readKnowledgeFile(filePath);
      if (knowledge.frontmatter.stale) continue;
      if (knowledge.frontmatter.last_synced_commit === head) continue;
      knowledge.frontmatter.last_synced_commit = head;
      writeKnowledgeFile(filePath, knowledge.frontmatter, knowledge.body);
    }
  }
}

function tryAcquireLock(lockPath: string): number | null {
  try {
    return fs.openSync(lockPath, 'wx');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return null;
    throw err;
  }
}

function releaseLock(lockPath: string, handle: number | null): void {
  if (handle == null) return;
  try {
    fs.closeSync(handle);
  } catch {
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
  }
}
