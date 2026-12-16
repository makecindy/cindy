import os from 'node:os';
import path from 'node:path';
import { promises as fsp, type BigIntStats } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { unified } from 'unified';
import remarkParse from 'remark-parse';

export const CODEX_GLOBAL_RULES_FILE_NAME = 'AGENTS.md';
export const CODEX_GLOBAL_RULES_MARKER_FILE_NAME = 'AGENTS.md.xdt-managed';
export const CODEX_GLOBAL_RULES_OVERRIDE_FILE_NAME = 'AGENTS.override.md';
export const CODEX_GLOBAL_RULES_OVERRIDE_MARKER_FILE_NAME = 'AGENTS.override.md.xdt-managed';

export type CodexGlobalRulesStatus =
  | 'missing'
  | 'copied'
  | 'updated'
  | 'kept'
  | 'user-kept'
  | 'removed'
  | 'marker-removed'
  | 'error';

export interface CodexGlobalRulesPrepareResult {
  codexHome: string;
  source: string;
  destination: string;
  marker: string;
  changed: boolean;
  status: CodexGlobalRulesStatus;
  reason?: string;
  warnings: string[];
}

interface PrepareOptions {
  homeDir?: string;
  sourceCodexHome?: string;
  assertAccountCurrent?: () => void;
}

interface PathState {
  exists: boolean;
  isFile: boolean;
  shared?: boolean;
  stamp?: string;
  reason?: string;
}

const VERIFIED_RULES_CACHE_MAX = 8;
const verifiedRulesStamps = new Map<string, string>();

function rememberVerifiedRulesStamp(cacheKey: string, stamp: string): void {
  verifiedRulesStamps.delete(cacheKey);
  verifiedRulesStamps.set(cacheKey, stamp);
  while (verifiedRulesStamps.size > VERIFIED_RULES_CACHE_MAX) {
    verifiedRulesStamps.delete(verifiedRulesStamps.keys().next().value!);
  }
}

export function codexGlobalRulesPaths(
  codexHome: string,
  homeDir = os.homedir(),
  sourceCodexHome = path.join(homeDir, '.codex'),
  fileName: typeof CODEX_GLOBAL_RULES_FILE_NAME | typeof CODEX_GLOBAL_RULES_OVERRIDE_FILE_NAME = CODEX_GLOBAL_RULES_FILE_NAME,
) {
  const markerFileName = fileName === CODEX_GLOBAL_RULES_OVERRIDE_FILE_NAME
    ? CODEX_GLOBAL_RULES_OVERRIDE_MARKER_FILE_NAME
    : CODEX_GLOBAL_RULES_MARKER_FILE_NAME;
  return {
    codexHome,
    sourceRulesFile: path.join(sourceCodexHome, fileName),
    managedRulesFile: path.join(codexHome, fileName),
    markerFile: path.join(codexHome, markerFileName),
  };
}

function managedRulesContent(source: Buffer, sourceRulesFile: string): Buffer {
  const original = source.toString('utf8');
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = original.slice(bom.length);
  const base = pathToFileURL(sourceRulesFile);
  const edits: { start: number; end: number; value: string }[] = [];
  const capture = (
    node: { type: string; url?: string } | undefined,
    token: { start: { offset: number }; end: { offset: number } },
  ) => {
    if (node?.type !== 'link' && node?.type !== 'definition') return;
    const url = node.url;
    if (!url || /^(?:[a-z][a-z0-9+.-]*:|[/\\#?]|~(?:[/\\]|$))/i.test(url)) return;

    const value = new URL(url.replace(/%(?![\da-f]{2})/gi, '%25'), base).href
      .replace(/&/g, '&amp;').replace(/\(/g, '%28').replace(/\)/g, '%29');
    const enclosed = text[token.start.offset] === '<';
    edits.push({
      start: token.start.offset + (enclosed ? 1 : 0),
      end: token.end.offset - (enclosed ? 1 : 0),
      value,
    });
  };

  unified().use(remarkParse).data('fromMarkdownExtensions', [{
    exit: {
      resourceDestination(token) { capture(this.stack.at(-1), token); },
      definitionDestination(token) { capture(this.stack.at(-1), token); },
    },
  }]).parse(text);

  if (!edits.length) return source;
  let result = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.value + result.slice(edit.end);
  }
  return Buffer.from(bom + result, 'utf8');
}

type RulesPaths = ReturnType<typeof codexGlobalRulesPaths> & Pick<PrepareOptions, 'assertAccountCurrent'>;

function fileStamp(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function writeManagedRules(
  paths: RulesPaths,
  content: Buffer,
  previousStamp?: string,
): Promise<void> {
  const mode = Number((await fsp.stat(paths.sourceRulesFile, { bigint: true })).mode & 0o777n);
  paths.assertAccountCurrent?.();
  const flags = paths.assertAccountCurrent ? (previousStamp ? 'r+' : 'wx') : 'w';
  const file = await fsp.open(paths.managedRulesFile, flags, mode);
  try {
    if (paths.assertAccountCurrent && !previousStamp) {
      const created = await file.stat({ bigint: true });
      try {
        paths.assertAccountCurrent();
        await fsp.writeFile(paths.markerFile, '', { flag: 'wx' });
      } catch (error) {
        const current = await statFile(paths.managedRulesFile, false);
        if (created.ino !== 0n && created.size === 0n && current.isFile && !current.shared && current.stamp === fileStamp(created))
          await fsp.unlink(paths.managedRulesFile);
        throw error;
      }
      paths.assertAccountCurrent();
    } else if (paths.assertAccountCurrent) {
      const opened = await file.stat({ bigint: true });
      const marker = await statFile(paths.markerFile, false);
      paths.assertAccountCurrent();
      if (opened.nlink !== 1n || fileStamp(opened) !== previousStamp || !marker.isFile || marker.shared)
        throw new Error('Account rules changed during preparation');
      await file.truncate();
    }
    await file.writeFile(content);
    await file.chmod(mode);
  } finally {
    await file.close();
  }
}

async function statFile(value: string, followSymlink: boolean): Promise<PathState> {
  try {
    const stat = followSymlink
      ? await fsp.stat(value, { bigint: true })
      : await fsp.lstat(value, { bigint: true });
    return {
      exists: true,
      isFile: stat.isFile(),
      shared: stat.nlink > 1n,
      stamp: fileStamp(stat),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { exists: false, isFile: false };
    return { exists: false, isFile: false, reason: (err as Error).message };
  }
}

function makeResult(
  paths: ReturnType<typeof codexGlobalRulesPaths>,
  status: CodexGlobalRulesStatus,
  changed: boolean,
  warnings: string[] = [],
  reason?: string,
): CodexGlobalRulesPrepareResult {
  return {
    codexHome: paths.codexHome,
    source: paths.sourceRulesFile,
    destination: paths.managedRulesFile,
    marker: paths.markerFile,
    changed,
    status,
    reason,
    warnings,
  };
}

async function removeMarker(paths: RulesPaths): Promise<CodexGlobalRulesPrepareResult> {
  try {
    paths.assertAccountCurrent?.();
    await fsp.unlink(paths.markerFile);
    return makeResult(paths, 'marker-removed', true);
  } catch (err) {
    const warning = `cannot remove orphan Codex rules marker ${paths.markerFile}: ${(err as Error).message}`;
    return makeResult(paths, 'error', false, [warning], warning);
  }
}

async function removeManagedCopy(paths: RulesPaths): Promise<CodexGlobalRulesPrepareResult> {
  try {
    paths.assertAccountCurrent?.();
    await fsp.unlink(paths.managedRulesFile);
  } catch (err) {
    const warning = `cannot remove managed Codex rules copy ${paths.managedRulesFile}: ${(err as Error).message}`;
    return makeResult(paths, 'error', false, [warning], warning);
  }

  try {
    paths.assertAccountCurrent?.();
    await fsp.unlink(paths.markerFile);
    return makeResult(paths, 'removed', true);
  } catch (err) {
    const warning = `cannot remove Codex rules marker ${paths.markerFile}: ${(err as Error).message}`;
    return makeResult(paths, 'error', true, [warning], warning);
  }
}

async function copyWithMarker(paths: RulesPaths): Promise<CodexGlobalRulesPrepareResult> {
  try {
    if (!paths.assertAccountCurrent) await fsp.writeFile(paths.markerFile, '');
  } catch (err) {
    const warning = `cannot create Codex rules marker ${paths.markerFile}: ${(err as Error).message}`;
    return makeResult(paths, 'error', false, [warning], warning);
  }

  try {
    const source = await fsp.readFile(paths.sourceRulesFile);
    await writeManagedRules(paths, managedRulesContent(source, paths.sourceRulesFile));
    return makeResult(paths, 'copied', true);
  } catch (err) {
    const warning = `cannot copy Codex rules from ${paths.sourceRulesFile} to ${paths.managedRulesFile}: ${
      (err as Error).message
    }`;
    return makeResult(paths, 'error', true, [warning], warning);
  }
}

async function updateManagedCopy(
  paths: RulesPaths,
  content: Buffer,
  previousStamp?: string,
): Promise<CodexGlobalRulesPrepareResult> {
  try {
    await writeManagedRules(paths, content, previousStamp);
  } catch (err) {
    const warning = `cannot update Codex rules copy ${paths.managedRulesFile}: ${(err as Error).message}`;
    return makeResult(paths, 'error', false, [warning], warning);
  }

  try {
    if (!paths.assertAccountCurrent) await fsp.writeFile(paths.markerFile, '');
    return makeResult(paths, 'updated', true);
  } catch (err) {
    const warning = `cannot refresh Codex rules marker ${paths.markerFile}: ${(err as Error).message}`;
    return makeResult(paths, 'updated', true, [warning], warning);
  }
}

async function prepareCodexGlobalRulesCopyInner(
  paths: RulesPaths,
  target?: RulesTarget,
): Promise<CodexGlobalRulesPrepareResult> {
  if (!paths.assertAccountCurrent) await fsp.mkdir(paths.codexHome, { recursive: true });

  const [source, { markerState, destination }] = await Promise.all([
    statFile(paths.sourceRulesFile, true), target ?? readRulesTarget(paths),
  ]);
  const markerExists = markerState.exists;

  if (source.reason) {
    const warning = `cannot inspect Codex global rules source ${paths.sourceRulesFile}: ${source.reason}`;
    return makeResult(paths, 'error', false, [warning], warning);
  }

  if (destination.reason) {
    const warning = `cannot inspect Codex rules destination ${paths.managedRulesFile}: ${destination.reason}`;
    return makeResult(paths, 'error', false, [warning], warning);
  }

  if (!source.exists) {
    if (markerExists && destination.exists) return removeManagedCopy(paths);
    if (markerExists) return removeMarker(paths);
    if (destination.exists) {
      return makeResult(paths, 'user-kept', false, [], 'source missing and destination is not managed');
    }
    return makeResult(paths, 'missing', false);
  }

  if (!source.isFile) {
    const warning = `Codex global rules source is not a file: ${paths.sourceRulesFile}`;
    return makeResult(paths, 'error', false, [warning], warning);
  }

  if (!markerExists && destination.exists) {
    return makeResult(paths, 'user-kept', false, [], 'destination exists without managed marker');
  }

  if (markerExists && !destination.exists) {
    const cleanup = await removeMarker(paths);
    if (cleanup.status === 'error') return cleanup;
    const copyResult = await copyWithMarker(paths);
    return copyResult.changed ? copyResult : { ...copyResult, changed: true };
  }

  if (!destination.exists) return copyWithMarker(paths);

  if (!destination.isFile) {
    const warning = `managed Codex rules destination is not a file: ${paths.managedRulesFile}`;
    return makeResult(paths, 'error', false, [warning], warning);
  }

  const cacheKey = `${paths.sourceRulesFile}\0${paths.managedRulesFile}`;
  const combinedStamp = source.stamp && destination.stamp && markerState.stamp
    ? `${source.stamp}|${destination.stamp}|${markerState.stamp}`
    : null;
  if (combinedStamp && verifiedRulesStamps.get(cacheKey) === combinedStamp) {
    return makeResult(paths, 'kept', false);
  }

  try {
    const [sourceBuffer, destinationBuffer] = await Promise.all([
      fsp.readFile(paths.sourceRulesFile),
      fsp.readFile(paths.managedRulesFile),
    ]);
    const content = managedRulesContent(sourceBuffer, paths.sourceRulesFile);
    if (content.equals(destinationBuffer)) {
      if (combinedStamp) rememberVerifiedRulesStamp(cacheKey, combinedStamp);
      return makeResult(paths, 'kept', false);
    }
    const updated = await updateManagedCopy(paths, content, destination.stamp);
    if (updated.status === 'updated' && updated.warnings.length === 0) {
      const [postSource, postMarker, postDestination] = await Promise.all([
        statFile(paths.sourceRulesFile, true),
        statFile(paths.markerFile, false),
        statFile(paths.managedRulesFile, false),
      ]);
      if (
        source.stamp
        && postSource.stamp === source.stamp
        && postDestination.stamp
        && postMarker.stamp
      ) {
        rememberVerifiedRulesStamp(cacheKey, `${postSource.stamp}|${postDestination.stamp}|${postMarker.stamp}`);
      } else {
        verifiedRulesStamps.delete(cacheKey);
      }
    } else {
      verifiedRulesStamps.delete(cacheKey);
    }
    return updated;
  } catch (err) {
    verifiedRulesStamps.delete(cacheKey);
    const warning = `cannot compare Codex rules files: ${(err as Error).message}`;
    return makeResult(paths, 'error', false, [warning], warning);
  }
}

async function readRulesTarget(paths: RulesPaths) {
  const [markerState, destination] = await Promise.all([
    statFile(paths.markerFile, false), statFile(paths.managedRulesFile, false),
  ]);
  return { markerState, destination };
}

type RulesTarget = Awaited<ReturnType<typeof readRulesTarget>>;

async function prepareCodexGlobalRulesFile(
  paths: RulesPaths, target?: RulesTarget,
): Promise<CodexGlobalRulesPrepareResult> {
  try {
    return await prepareCodexGlobalRulesCopyInner(paths, target);
  } catch (err) {
    const warning = `prepare Codex global rules failed: ${(err as Error).message}`;
    return makeResult(paths, 'error', false, [warning], warning);
  }
}

export async function prepareCodexGlobalRulesCopy(
  codexHome: string,
  opts: PrepareOptions = {},
): Promise<CodexGlobalRulesPrepareResult> {
  const overridePaths = {
    ...codexGlobalRulesPaths(codexHome, opts.homeDir, opts.sourceCodexHome, CODEX_GLOBAL_RULES_OVERRIDE_FILE_NAME),
    assertAccountCurrent: opts.assertAccountCurrent,
  };
  const primaryPaths = {
    ...codexGlobalRulesPaths(codexHome, opts.homeDir, opts.sourceCodexHome),
    assertAccountCurrent: opts.assertAccountCurrent,
  };
  let primary: RulesTarget | undefined;
  let override: RulesTarget | undefined;
  if (opts.assertAccountCurrent) {
    [primary, override] = await Promise.all([readRulesTarget(primaryPaths), readRulesTarget(overridePaths)]);
    opts.assertAccountCurrent();
    const unsafe = ({ markerState, destination }: RulesTarget) =>
      [markerState, destination].some(file => file.reason || (file.exists && (!file.isFile || file.shared)));
    if (unsafe(override)) return makeResult(overridePaths, 'error', false, ['Unsafe Codex account override target']);
    if (primary.destination.exists && !primary.markerState.exists && !primary.markerState.reason) {
      if (override.markerState.exists) return override.destination.exists
        ? removeManagedCopy(overridePaths) : removeMarker(overridePaths);
      return makeResult(primaryPaths, 'user-kept', false);
    }
    if (unsafe(primary)) return makeResult(primaryPaths, 'error', false, ['Unsafe Codex account rules target']);
    if (override.destination.exists && !override.markerState.exists) return makeResult(overridePaths, 'user-kept', false);
  }
  const [overrideResult, primaryResult] = await Promise.all([
    prepareCodexGlobalRulesFile(overridePaths, override),
    prepareCodexGlobalRulesFile(primaryPaths, primary),
  ]);
  if (overrideResult.status === 'missing') return primaryResult;
  const warnings = [...overrideResult.warnings, ...primaryResult.warnings];
  const changed = overrideResult.changed || primaryResult.changed;
  if (
    (overrideResult.status === 'removed' || overrideResult.status === 'marker-removed')
    && primaryResult.status !== 'missing'
  ) {
    return { ...primaryResult, changed, warnings };
  }
  return { ...overrideResult, changed, warnings };
}
