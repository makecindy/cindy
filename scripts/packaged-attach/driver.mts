import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertRunAllowed, claimRunDir, DriverError, EXIT, exitCodeOf, fail, failureKind, readJsonFile, settleExit, until, writeJsonAtomic, type ExitKind } from './run-dir.mts';

const self = fileURLToPath(import.meta.url);
export const CLIENT_COMMANDS = ['wait', 'release', 'status', 'stop', 'lock-queue', 'release-queue', 'restart-host', 'launch-desktop', 'close-desktop'] as const;
const OPTIONS = { 'run-dir': { type: 'string' }, host: { type: 'string' }, desktop: { type: 'string' }, commit: { type: 'string' }, region: { type: 'string', default: 'global' },
  'deadline-s': { type: 'string', default: '600' }, event: { type: 'string' }, turn: { type: 'string' }, session: { type: 'string' }, request: { type: 'string' } } as const;

export function parseDriverArgs(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  let parsed;
  try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true }); }
  catch (error) { return fail('usage', (error as Error).message); }
  const [command, scenario, ...extra] = parsed.positionals;
  const values = parsed.values;
  const known = ['start', 'scenario', '__serve', ...CLIENT_COMMANDS];
  if (!command || !known.includes(command) || extra.length || (command === 'scenario') !== (scenario !== undefined)) {
    fail('usage', `Usage: driver.mts <${known.filter(item => item !== '__serve').join('|')}> --run-dir <dir>`);
  }
  if (command === 'scenario' && !['host-contract', 'attach'].includes(scenario)) fail('usage', `Unknown scenario ${scenario}`);
  if (!values['run-dir'] || !path.isAbsolute(values['run-dir'])) fail('usage', '--run-dir must be an absolute path');
  const deadlineS = Number(values['deadline-s']);
  if (!Number.isInteger(deadlineS) || deadlineS < 30 || deadlineS > 3600) fail('usage', '--deadline-s must be 30-3600');
  if (values.region !== 'global' && values.region !== 'cn') fail('usage', '--region must be global or cn');
  const commit = values.commit ?? env.GITHUB_SHA;
  if (['start', 'scenario', '__serve'].includes(command) && (!values.host || !commit)) fail('usage', `${command} needs --host and --commit`);
  if (scenario === 'attach' && !values.desktop) fail('usage', 'attach needs --desktop');
  return { command, scenario, desktopOutput: values.desktop, runDir: values['run-dir']!, hostOutput: values.host ?? '', commit: commit ?? '', region: values.region as 'global' | 'cn',
    deadlineS, event: values.event, turn: values.turn, session: values.session, request: values.request };
}
type Args = ReturnType<typeof parseDriverArgs>;

export async function control(runDir: string, input: Record<string, string | undefined>): Promise<any> {
  const driver = await readJsonFile<{ controlUrl: string; controlToken: string; deadline?: number }>(path.join(runDir, 'driver.json'))
    .catch(() => fail('usage', `No running driver in ${runDir}`));
  return new Promise((resolve, reject) => {
    const req = request(driver.controlUrl, { method: 'POST',
      headers: { authorization: `Bearer ${driver.controlToken}`, 'content-type': 'application/json' } }, res => {
      let raw = '';
      res.setEncoding('utf8').on('data', chunk => { raw += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try {
          const body = JSON.parse(raw);
          if (res.statusCode !== 200) throw new DriverError(body.kind as ExitKind, body.message);
          resolve(body);
        } catch (error) { reject(error); }
      });
    });
    const minTimeoutMs = input.op === 'stop' ? 120_000 : 30_000;
    req.setTimeout(Math.max(minTimeoutMs, (driver.deadline ?? Date.now() + 3_600_000) - Date.now() + 10_000), () => req.destroy(new DriverError('deadline', 'Driver control deadline expired')));
    req.once('error', error => reject(error instanceof DriverError ? error : new DriverError('cleanup', 'The driver control port is gone')));
    req.end(JSON.stringify(input));
  });
}

async function start(args: Args) {
  assertRunAllowed(process.env);
  if (args.desktopOutput) (await import('./window.ts')).windowPreflight(process.env);
  await claimRunDir(args.runDir);
  const log = openSync(path.join(args.runDir, 'driver.log'), 'a');
  const child = spawn(process.execPath, [...process.execArgv, self, '__serve', '--run-dir', args.runDir, '--host', args.hostOutput,
    ...(args.desktopOutput ? ['--desktop', args.desktopOutput] : []), '--commit', args.commit, '--region', args.region, '--deadline-s', String(args.deadlineS)], { detached: true, stdio: ['ignore', log, log], windowsHide: true });
  closeSync(log);
  child.unref();
  await writeJsonAtomic(path.join(args.runDir, 'driver.pid'), child.pid);
  return until('the driver to start', Date.now() + args.deadlineS * 1000, async () => {
    const failed = path.join(args.runDir, 'driver-failed.json');
    if (existsSync(failed)) {
      const reason = await readJsonFile<{ kind: ExitKind; message: string }>(failed);
      throw new DriverError(reason.kind, reason.message);
    }
    if (existsSync(path.join(args.runDir, 'driver.json'))) return (await readJsonFile<{ summary: unknown }>(path.join(args.runDir, 'driver.json'))).summary;
    if (child.exitCode !== null) fail('crash', `Driver exited with ${child.exitCode}; see driver.log`);
    return undefined;
  }, 100);
}

async function serve(args: Args) {
  assertRunAllowed(process.env);
  try {
    const { serveDriver } = await import('./daemon.mts');
    await serveDriver(args);
  } catch (error) {
    const kind = failureKind(error);
    await writeJsonAtomic(path.join(args.runDir, 'driver-failed.json'), { kind, message: (error as Error).message });
    process.exit(exitCodeOf(error));
  }
}

async function scenario(args: Args) {
  const summary = await start(args);
  let primary: number = EXIT.ok;
  let result: unknown;
  try {
    if (args.scenario === 'attach') result = await control(args.runDir, { op: 'window-scenario' });
    else {
      const { runHostContract } = await import('./contract.mts');
      result = await runHostContract(args.runDir, summary as never, input => control(args.runDir, input));
    }
  } catch (error) {
    primary = exitCodeOf(error);
    process.stderr.write(`${(error as Error).message}\n`);
  }
  let cleanup: number = EXIT.ok;
  await control(args.runDir, { op: 'stop' }).catch(error => {
    cleanup = exitCodeOf(error) === EXIT.crash ? EXIT.cleanup : exitCodeOf(error);
    process.stderr.write(`${(error as Error).message}\n`);
  });
  process.exitCode = settleExit(primary, cleanup);
  return { scenario: args.scenario, exitCode: process.exitCode, result };
}

export async function main(argv: string[]) {
  try {
    const args = parseDriverArgs(argv);
    if (args.command === 'launch-desktop') assertRunAllowed(process.env);
    if (args.command === '__serve') return await serve(args);
    const output = args.command === 'start' ? await start(args)
      : args.command === 'scenario' ? await scenario(args)
        : await control(args.runDir, { op: args.command, event: args.event, turn: args.turn, session: args.session, request: args.request });
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = exitCodeOf(error);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === self) await main(process.argv.slice(2));
