// Keep the authoritative main tsconfig and all compiler checks, but release the
// TypeScript heap between batches of root files. Imported dependencies are still
// checked normally; no source/test directory is excluded to save memory.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const defaultProject = fileURLToPath(new URL('../tsconfig.main.json', import.meta.url));

export function planMainTypecheck(project = defaultProject) {
  const projectPath = path.resolve(project);
  const errors = [];
  const parsed = ts.getParsedCommandLineOfConfigFile(projectPath, {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: error => errors.push(error),
  });
  errors.push(...(parsed?.errors ?? []));
  if (!parsed || errors.length) {
    throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, {
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getCanonicalFileName: file => file,
      getNewLine: () => ts.sys.newLine,
    }));
  }
  // Declaration merging follows root order; preserve the authoritative order.
  const files = [...new Set(parsed.fileNames)];
  if (files.length === 0) throw new Error('Main typecheck has no root files');
  // Ambient declarations, scripts and module augmentations must stay together:
  // splitting them could hide duplicate globals or change another batch's types.
  const sharedFiles = files.filter(file => {
    if (/\.d\.[cm]?ts$/.test(file)) return true;
    const text = ts.sys.readFile(file);
    if (text === undefined) throw new Error(`Cannot read typecheck input: ${file}`);
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    return !ts.isExternalModule(source) || source.statements.some(ts.isModuleDeclaration);
  });
  const shared = new Set(sharedFiles);
  const modules = files.filter(file => !shared.has(file)).sort();
  const batches = Array.from({ length: Math.min(3, Math.max(1, modules.length)) }, () => [...sharedFiles]);
  modules.forEach((file, index) => batches[index % batches.length].push(file));
  // The generated config lives in the OS temp directory; retain the original
  // project's automatic @types search paths instead of searching under /tmp.
  const typeRoots = ts.getEffectiveTypeRoots(parsed.options, ts.sys);
  return { projectPath, files, batches, sharedFiles, typeRoots };
}

export function runMainTypecheck(project = defaultProject) {
  const { projectPath, files, batches, typeRoots } = planMainTypecheck(project);
  const directory = mkdtempSync(path.join(tmpdir(), 'cindy-typecheck-main-'));
  try {
    for (const [index, batch] of batches.entries()) {
      console.log(`[typecheck-main] batch ${index + 1}/${batches.length}: ${batch.length}/${files.length} root files`);
      const config = path.join(directory, `batch-${index}.json`);
      writeFileSync(config, JSON.stringify({ extends: projectPath, files: batch, include: [], compilerOptions: { typeRoots } }));
      const result = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '-p', config, '--extendedDiagnostics'], { stdio: 'inherit' });
      if (result.error) throw result.error;
      if (result.status !== 0) return result.status ?? 1;
    }
    return 0;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runMainTypecheck();
}
