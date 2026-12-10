import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire, Module } from 'node:module';
import ts from 'typescript';
import { generateSQLiteDrizzleJson } from 'drizzle-kit/api';
import { createExpected, currentSnapshot, desktopRoot, drizzleDir, generateAdditiveStatements, replay, schemaDifferences } from './migration-schema.mjs';

const args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== '--base' || args[2] !== '--name' || !/^[a-z][a-z0-9_]*$/.test(args[3])) {
  throw new Error('Usage: pnpm db:generate --base <migration-complete Git ref> --name <snake_case_name>');
}
const repo = path.resolve(desktopRoot, '../..');
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const base = git('rev-parse', '--verify', '--end-of-options', `${args[1]}^{commit}`).trim();
const journalPath = path.join(drizzleDir, 'meta/_journal.json');
const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
const actual = replay();
const target = await currentSnapshot();
const expected = await createExpected(target);
try {
  if (!schemaDifferences(actual, expected).length) {
    console.log('No schema changes to generate (existing migrations already cover schema).');
  } else {
    const baselineJournal = JSON.parse(git('show', `${base}:apps/desktop/drizzle/meta/_journal.json`));
    if (JSON.stringify(journal) !== JSON.stringify(baselineJournal)) {
      throw new Error('Existing migrations differ from base journal. Choose a migration-complete base or write an explicit migration; do not generate duplicate SQL.');
    }
    // Require an unchanged migration history, including companions. Snapshots are irrelevant.
    for (const entry of journal.entries) {
      for (const relative of [`${entry.tag}.sql`, `scripts/${entry.tag}.ts`]) {
        const filename = path.join(drizzleDir, relative);
        const gitPath = `apps/desktop/drizzle/${relative}`;
        const tracked = git('ls-tree', '--name-only', base, '--', gitPath).trim();
        if (Boolean(tracked) !== fs.existsSync(filename) || (tracked && git('show', `${base}:${gitPath}`).replace(/\r\n/g, '\n') !== fs.readFileSync(filename, 'utf8').replace(/\r\n/g, '\n'))) throw new Error(`Migration differs from base: ${relative}`);
      }
    }
    const schemaPath = 'apps/desktop/src/main/localDb/schema.ts';
    const filename = path.join(repo, schemaPath);
    const source = git('show', `${base}:${schemaPath}`);
    // Evaluate base schema using the checkout's dependency versions, with its original
    // module resolution. No temporary schema or snapshot file is written.
    const baselineModule = new Module(filename);
    baselineModule.filename = filename;
    baselineModule.require = createRequire(filename);
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    (baselineModule as Module & { _compile(source: string, filename: string): void })._compile(compiled, filename);
    const previous = await generateSQLiteDrizzleJson(baselineModule.exports);
    const baselineDb = await createExpected(previous);
    try {
      const differences = schemaDifferences(actual, baselineDb);
      if (differences.length) throw new Error(`Base schema does not match replayed migrations:\n${differences.join('\n')}`);
    } finally { baselineDb.close(); }
    const statements = await generateAdditiveStatements(previous, target);
    if (!statements.length) throw new Error('Schema still differs from replay but Drizzle produced no SQL. Write an explicit migration.');
    const sql = statements.join('\n--> statement-breakpoint\n') + '\n';
    actual.exec(sql);
    const differences = schemaDifferences(actual, expected);
    if (differences.length) throw new Error(`Generated SQL does not match schema:\n${differences.join('\n')}`);
    const idx = journal.entries.length;
    const tag = `${String(idx).padStart(4, '0')}_${args[3]}`;
    const migrationPath = path.join(drizzleDir, `${tag}.sql`);
    const entries = journal.entries;
    entries.push({ idx, version: journal.version, when: Math.max(Date.now(), (entries.at(-1)?.when ?? 0) + 1), tag, breakpoints: true });
    fs.writeFileSync(migrationPath, sql, { flag: 'wx' });
    fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2) + '\n');
    console.log(`Generated ${tag}.sql from ${base}; review SQL and journal, then run pnpm db:validate before committing both.`);
  }
} finally { actual.close(); expected.close(); }
