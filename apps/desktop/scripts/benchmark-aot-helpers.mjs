import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ExcelJS from 'exceljs';
import sharp from 'sharp';

const DESKTOP_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const BYTES_KEY = '__cindyAotBytes';
const BIGINT_KEY = '__cindyAotBigInt';

const { values: args } = parseArgs({
  options: {
    runs: { type: 'string', default: '10' },
    only: { type: 'string', default: '' },
    smoke: { type: 'boolean', default: false },
    'skip-electron': { type: 'boolean', default: false },
  },
});
const runs = Math.max(1, Number(args.runs) || 10);

function encodeMessage(value) {
  return JSON.stringify(value, (_key, item) => {
    if (typeof item === 'bigint') return { [BIGINT_KEY]: item.toString() };
    if (item instanceof Uint8Array) {
      return { [BYTES_KEY]: Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('base64') };
    }
    return item;
  });
}

function decodeMessage(line) {
  return JSON.parse(line, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const keys = Object.keys(item);
    if (keys.length !== 1) return item;
    if (keys[0] === BYTES_KEY && typeof item[BYTES_KEY] === 'string') {
      return new Uint8Array(Buffer.from(item[BYTES_KEY], 'base64'));
    }
    if (keys[0] === BIGINT_KEY && typeof item[BIGINT_KEY] === 'string') return BigInt(item[BIGINT_KEY]);
    return item;
  });
}

function readRssKb(pid) {
  try {
    return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) || null;
  } catch {
    return null;
  }
}

function round(value) {
  return Math.round(value * 10) / 10;
}

function summarize(times, rss) {
  if (!times.length) return null;
  const sorted = [...times].sort((left, right) => left - right);
  const pick = (ratio) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1))];
  const rssSorted = [...rss].sort((left, right) => left - right);
  return {
    runs: sorted.length,
    p50Ms: round(pick(0.5)),
    p95Ms: round(pick(0.95)),
    meanMs: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
    rssMb: rssSorted.length ? round(rssSorted[Math.floor(rssSorted.length / 2)] / 1024) : null,
  };
}

function buildPdf(text) {
  const stream = `BT /F1 24 Tf 72 760 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, index) => {
    offsets[index] = out.length;
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

function minimalEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SystemRoot|WINDIR|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|TMPDIR|TEMP|TMP|LANG|LC_ALL)$/i.test(key)));
}

async function createContexts(tempRoot) {
  const root = await realpath(tempRoot);
  const docsRoot = path.join(root, 'docs');
  const scanRoot = path.join(root, 'scan');
  const previewRoot = path.join(root, 'preview');
  const betaRoot = path.join(root, 'beta');
  const pdfRoot = path.join(root, 'pdf');
  const iconRoot = path.join(root, 'icon');
  for (const dir of [docsRoot, scanRoot, previewRoot, betaRoot, pdfRoot, iconRoot]) await mkdir(dir, { recursive: true });
  const env = minimalEnv();

  const docsStat = statSync(docsRoot, { bigint: true });
  const docsRealPath = await realpath(docsRoot);
  const docsRequest = {
    type: 'write',
    request: {
      expectedRoot: { realPath: docsRealPath, dev: docsStat.dev, ino: docsStat.ino },
      expectedParent: null,
      parentRelativePath: '',
      targetName: 'benchmark.txt',
      data: new Uint8Array(Buffer.from('aot-benchmark-payload')),
      overwrite: true,
    },
  };

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Bench');
  sheet.getCell('A1').value = 'hello';
  sheet.getCell('B2').value = 42;
  const archive = new Uint8Array(await workbook.xlsx.writeBuffer());

  const betaFile = path.join(betaRoot, 'cindy-local-v1.db');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(betaFile);
  try {
    db.exec(`
      CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE migration_history(seq INTEGER PRIMARY KEY, file_name TEXT, content_hash TEXT);
      CREATE TABLE sessions(id TEXT PRIMARY KEY);
      CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT);
      INSERT INTO migration_meta VALUES ('schema_version','0');
      INSERT INTO migration_history VALUES (0, '0000_init.sql', 'hash-0');
    `);
  } finally {
    db.close();
  }

  const pdfBytes = buildPdf('Hello AOT benchmark');
  const iconInput = path.join(iconRoot, 'icon.png');
  await sharp({ create: { width: 128, height: 128, channels: 4, background: { r: 30, g: 120, b: 200, alpha: 1 } } })
    .png()
    .toFile(iconInput);

  const base = {
    'directory-probe': {
      entry: 'src/main/session-import/importDirectoryProcess.ts',
      cwd: root,
      env: process.env,
      request: root,
      validate: (value) => Boolean(value && typeof value === 'object' && value.exists === true),
    },
    'docs-output-writer': {
      entry: 'src/main/doc-tools/docsOutputWriterUtilityProcess.ts',
      cwd: docsRoot,
      env,
      needsReady: true,
      request: docsRequest,
      validate: (value) => Boolean(value && value.ok === true),
    },
    'customization-scan': {
      entry: 'src/main/skillhub/customizationScanProcess.ts',
      cwd: scanRoot,
      env,
      request: {
        kind: 'project',
        id: 'bench-1',
        input: {
          projects: [],
          listed: { items: [], errors: [] },
          registryEntries: [],
          managedSkillRoots: [],
          builtInSkills: [],
          disabledPaths: [],
          userDataDir: scanRoot,
          appDataDir: scanRoot,
        },
      },
      validate: (value) => Boolean(value && value.kind === 'result' && Array.isArray(value.result?.skills)),
    },
    'spreadsheet-preview': {
      entry: 'src/main/spreadsheetPreviewUtilityProcess.ts',
      cwd: previewRoot,
      env,
      request: { id: 1, archive, sheetIndex: 0, maxRows: 10, maxColumns: 10 },
      validate: (value) => Boolean(value && value.id === 1 && Array.isArray(value.data?.sheetNames)),
    },
    'beta-probe': {
      entry: 'src/main/localDb/betaProbeProcess.ts',
      cwd: betaRoot,
      env,
      needsReady: true,
      request: {
        uri: pathToFileURL(betaFile).href + '?mode=ro',
        migrations: [{ seq: 0, fileName: '0000_init.sql', sqlHash: 'hash-0' }],
        schema: 0,
      },
      validate: (value) => value === true,
    },
    'review-pdf': {
      entry: 'src/main/reviewer/reviewPdfUtilityProcess.ts',
      cwd: pdfRoot,
      env,
      request: {
        kind: 'extract',
        id: 'pdf-1',
        data: pdfBytes,
        maxInputBytes: 16_384,
        maxChars: 2_000,
        maxPages: 4,
      },
      validate: (value) => Boolean(value && value.ok === true && Array.isArray(value.result?.sections)),
    },
    'forge-icon-conversion': {
      entry: 'src/main/mcp-integrations/forgeIconConversionProcess.ts',
      cwd: iconRoot,
      env,
      request: { kind: 'convert', id: 'icon-1', absPath: iconInput, timeoutSeconds: 5 },
      validate: (value) => Boolean(value && value.ok === true && value.png instanceof Uint8Array && value.png.byteLength > 0),
    },
  };
  return { root, base };
}

async function runOnce({ command, args: commandArgs, cwd, env, request, needsReady, timeoutMs = 20_000 }) {
  const started = performance.now();
  const child = spawn(command, commandArgs, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let buffer = '';
  let sent = !needsReady;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGKILL');
      } catch {}
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('timeout waiting for helper response')), timeoutMs);
    child.once('error', (error) => finish(reject, error));
    child.once('exit', (code) => {
      if (!settled) finish(reject, new Error(`helper exited with code ${String(code)}`));
    });
    const send = () => {
      try {
        child.stdin.write(`${encodeMessage(request)}\n`);
      } catch (error) {
        finish(reject, error);
      }
    };
    if (sent) send();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try {
          message = decodeMessage(line);
        } catch {
          continue;
        }
        if (!sent) {
          sent = true;
          send();
          continue;
        }
        if (message && typeof message === 'object' && 'partial' in message) continue;
        finish(resolve, {
          elapsedMs: performance.now() - started,
          rssKb: readRssKb(child.pid),
          response: message,
        });
        return;
      }
    });
  });
}

async function measure(commandArgs, context, count) {
  const times = [];
  const rss = [];
  let lastResponse;
  for (let index = 0; index < count; index += 1) {
    const result = await runOnce({ ...commandArgs, ...context });
    if (!context.validate(result.response)) {
      throw new Error(`unexpected response: ${JSON.stringify(result.response).slice(0, 200)}`);
    }
    times.push(result.elapsedMs);
    if (result.rssKb) rss.push(result.rssKb);
    lastResponse = result.response;
  }
  return { stats: summarize(times, rss), response: lastResponse };
}

async function runElectronBaseline(selected, contexts, tempRoot, count) {
  const electronPath = createRequire(import.meta.url)('electron');
  const bun = existsSync(path.join(os.homedir(), '.bun', 'bin', 'bun'))
    ? path.join(os.homedir(), '.bun', 'bin', 'bun')
    : 'bun';
  const bundleDir = path.join(tempRoot, 'electron-bundles');
  await mkdir(bundleDir, { recursive: true });
  const entries = [];
  for (const name of selected) {
    const context = contexts[name];
    const bundle = path.join(bundleDir, `${name}.cjs`);
    const build = spawnSync(bun, [
      'build', path.join(DESKTOP_ROOT, context.entry),
      '--target=node', '--format=cjs', '--outfile', bundle,
    ], { cwd: DESKTOP_ROOT, encoding: 'utf8', windowsHide: true });
    if (build.status !== 0 || !existsSync(bundle)) {
      entries.push({ name, error: 'bundle failed' });
      continue;
    }
    entries.push({
      name,
      bundle,
      cwd: context.cwd,
      env: context.env,
      needsReady: Boolean(context.needsReady),
      request: encodeMessage(context.request),
    });
  }
  const configPath = path.join(tempRoot, 'electron-bench.json');
  await writeFile(configPath, JSON.stringify({ runs: count, helpers: entries.filter(entry => !entry.error) }));
  const scriptPath = path.join(tempRoot, 'electron-bench.cjs');
  await writeFile(scriptPath, `
const { app, utilityProcess } = require('electron');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const BYTES_KEY = '__cindyAotBytes';
const BIGINT_KEY = '__cindyAotBigInt';
function decode(value) {
  return JSON.parse(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const keys = Object.keys(item);
    if (keys.length !== 1) return item;
    if (keys[0] === BYTES_KEY && typeof item[BYTES_KEY] === 'string') return new Uint8Array(Buffer.from(item[BYTES_KEY], 'base64'));
    if (keys[0] === BIGINT_KEY && typeof item[BIGINT_KEY] === 'string') return BigInt(item[BIGINT_KEY]);
    return item;
  });
}
const config = JSON.parse(fs.readFileSync(process.env.CINDY_AOT_BENCH_CONFIG, 'utf8'));
function runHelper(helper) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = utilityProcess.fork(helper.bundle, [], { cwd: helper.cwd, env: helper.env, stdio: 'ignore', serviceName: 'bench-' + helper.name });
    let sent = !helper.needsReady;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('timeout')), 15000);
    child.once('error', () => finish(reject, new Error('utility process error')));
    child.once('exit', (code) => { if (!settled) finish(reject, new Error('exit ' + code)); });
    const send = () => {
      try { child.postMessage(decode(helper.request)); } catch (error) { finish(reject, error); }
    };
    if (sent) send();
    child.on('message', (message) => {
      if (!sent) { sent = true; send(); return; }
      if (message && typeof message === 'object' && 'partial' in message) return;
      let rssKb = null;
      try { rssKb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }).trim()) || null; } catch {}
      finish(resolve, { elapsedMs: performance.now() - started, rssKb });
    });
  });
}
app.whenReady().then(async () => {
  const results = {};
  for (const helper of config.helpers) {
    const times = [];
    const rss = [];
    try {
      for (let index = 0; index < config.runs; index += 1) {
        const result = await runHelper(helper);
        times.push(result.elapsedMs);
        if (result.rssKb) rss.push(result.rssKb);
      }
      results[helper.name] = { times, rss };
    } catch (error) {
      results[helper.name] = { error: String(error && error.message || error) };
    }
  }
  process.stdout.write('\\nCINDY_AOT_BENCH_RESULT ' + JSON.stringify(results) + '\\n');
  app.exit(0);
}).catch((error) => {
  process.stderr.write(String(error) + '\\n');
  app.exit(1);
});
`);
  const profile = path.join(tempRoot, 'electron-profile');
  const child = spawn(electronPath, [`--user-data-dir=${profile}`, scriptPath], {
    cwd: DESKTOP_ROOT,
    env: {
      ...minimalEnv(),
      HOME: tempRoot,
      USERPROFILE: tempRoot,
      TMPDIR: tempRoot,
      TEMP: tempRoot,
      TMP: tempRoot,
      CINDY_AOT_BENCH_CONFIG: configPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const finished = new Promise((resolve) => child.once('exit', resolve));
  const timeout = setTimeout(() => child.kill('SIGKILL'), 240_000);
  await finished;
  clearTimeout(timeout);
  const marker = 'CINDY_AOT_BENCH_RESULT ';
  const line = stdout.split('\n').find(entry => entry.startsWith(marker));
  if (!line) throw new Error(`electron baseline produced no result: ${stderr.slice(0, 500)}`);
  const raw = JSON.parse(line.slice(marker.length));
  const output = {};
  for (const entry of entries) {
    if (entry.error) {
      output[entry.name] = { error: entry.error };
      continue;
    }
    const result = raw[entry.name];
    output[entry.name] = result?.error
      ? { error: result.error }
      : { stats: summarize(result.times, result.rss), runs: result.times.length };
  }
  return output;
}

const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cindy-aot-bench-'));
const keep = process.argv.includes('--keep');
try {
  const { base } = await createContexts(tempRoot);
  const helpers = Object.keys(base);
  const only = new Set(args.only.split(',').map(name => name.trim()).filter(Boolean));
  const selected = helpers.filter(name => !only.size || only.has(name));
  const binaryDir = path.join(DESKTOP_ROOT, 'resources', 'tools', 'aot');
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const missing = selected.filter(name => !existsSync(path.join(binaryDir, name + suffix)));
  if (missing.length) {
    spawnSync(process.execPath, [path.join(DESKTOP_ROOT, 'scripts', 'build-aot-helpers.mjs'), '--force'], {
      cwd: DESKTOP_ROOT,
      stdio: 'inherit',
      windowsHide: true,
    });
  }
  const results = {};
  for (const name of selected) {
    const context = base[name];
    const binary = path.join(binaryDir, name + suffix);
    const entry = path.join(DESKTOP_ROOT, context.entry);
    if (!existsSync(binary)) {
      results[name] = { aot: { error: 'binary missing' } };
      continue;
    }
    const result = { binaryMb: round(Number(statSync(binary, { bigint: true }).size) / 1024 / 1024) };
    try {
      const aotRun = await measure({ command: binary, args: ['--stdio'] }, context, args.smoke ? 1 : runs);
      result.aot = aotRun.stats;
    } catch (error) {
      result.aot = { error: error.message };
    }
    if (!args.smoke) {
      try {
        const nodeRun = await measure(
          { command: process.execPath, args: ['--import', tsxLoader, '--no-warnings', entry, '--stdio'] },
          context,
          runs,
        );
        result.nodeTsx = nodeRun.stats;
      } catch (error) {
        result.nodeTsx = { error: error.message };
      }
    }
    results[name] = result;
    const status = args.smoke
      ? (result.aot?.error ? `FAIL ${result.aot.error}` : `ok p50=${result.aot.p50Ms}ms`)
      : `aot p50=${result.aot?.p50Ms ?? '-'}ms rss=${result.aot?.rssMb ?? '-'}MB | node-tsx p50=${result.nodeTsx?.p50Ms ?? '-'}ms rss=${result.nodeTsx?.rssMb ?? '-'}MB | ${result.binaryMb}MB`;
    console.log(`[aot-bench] ${name}: ${status}`);
  }
  if (!args.smoke && !args['skip-electron']) {
    try {
      const electron = await runElectronBaseline(selected, base, tempRoot, runs);
      for (const name of selected) {
        results[name].electronUtilityProcess = electron[name];
        const stats = electron[name]?.stats;
        console.log(`[aot-bench] ${name}: electron utilityProcess p50=${stats?.p50Ms ?? '-'}ms rss=${stats?.rssMb ?? '-'}MB${electron[name]?.error ? ` (${electron[name].error})` : ''}`);
      }
    } catch (error) {
      console.warn(`[aot-bench] electron baseline skipped: ${error.message}`);
    }
  }
  if (!args.smoke) {
    console.log(`[aot-bench] ${JSON.stringify(results, null, 2)}`);
  } else {
    const failed = selected.filter(name => results[name]?.aot?.error);
    if (failed.length) {
      console.error(`[aot-bench] smoke failed: ${failed.join(', ')}`);
      process.exitCode = 1;
    }
  }
} finally {
  if (!keep) await rm(tempRoot, { recursive: true, force: true });
}
