import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

export type PdfParserIdentity = { pid: number; creationId: string };
export type PdfParserState = { creationId: string; stopped: boolean } | 'gone' | undefined;
export type ReadPdfParserState = (pid: number) => Promise<PdfParserState>;

const exec = promisify(execFile);

export function isPdfParserCreationId(value: unknown): value is string {
  return typeof value === 'string' && /^[\x20-\x7e]{1,32}$/.test(value);
}

export function pdfWindowsCommand(script: string) {
  return {
    shell: path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
  };
}

export function pdfWindowsProcessScript(pid: number) {
  return "$ErrorActionPreference='Stop'; $parser=[Diagnostics.Process]::GetProcessById(" + pid +
    '); $null=$parser.Handle; $created=$parser.StartTime.ToUniversalTime().Ticks; ';
}

export const readPdfParserState: ReadPdfParserState = async pid => {
  if (!Number.isSafeInteger(pid) || pid < 1) return;
  try { process.kill(pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'gone';
  }
  try {
    if (process.platform === 'darwin') {
      const { stdout } = await exec('/bin/ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], {
        env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 200, maxBuffer: 512,
      });
      const match = /^(\S+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/.exec(stdout.trim());
      if (match) return { creationId: match[2]!, stopped: match[1]!.startsWith('Z') };
    } else if (process.platform === 'linux') {
      const stat = await readFile('/proc/' + pid + '/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
      const creationId = fields[19];
      if (creationId && /^\d+$/.test(creationId)) return { creationId, stopped: fields[0] === 'Z' || fields[0] === 'X' };
    } else if (process.platform === 'win32') {
      const { shell, args } = pdfWindowsCommand(pdfWindowsProcessScript(pid) + '[Console]::WriteLine($created);');
      const { stdout } = await exec(shell, args, { windowsHide: true, timeout: 750, maxBuffer: 512 });
      const creationId = stdout.trim();
      if (/^\d{1,19}$/.test(creationId)) return { creationId, stopped: false };
    }
  } catch { return undefined; }
};

export async function waitForPdfParserStop(parser: PdfParserIdentity, readState: ReadPdfParserState) {
  const deadline = performance.now() + 1_000;
  do {
    const state = await readState(parser.pid);
    if (state === 'gone' || (state && (state.stopped || state.creationId !== parser.creationId))) return;
    await delay(25);
  } while (performance.now() < deadline);
  throw new Error('PDF parser exit could not be confirmed');
}
