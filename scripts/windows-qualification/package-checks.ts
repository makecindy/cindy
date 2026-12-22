import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

export function check(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(reason);
}
export async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}
export async function physical(file: string) {
  check(path.isAbsolute(file) && path.relative(await realpath(file), path.resolve(file)) === '', 'unexpected-physical-path');
  return file;
}
export function powershell() {
  check(process.platform === 'win32' && process.env.SystemRoot, 'requires-windows');
  return path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
export function script(name: string) { return fileURLToPath(new URL(name, import.meta.url)); }

export function fileArgs(name: string, ...args: string[]) {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script(name), ...args];
}

export async function machine(file: string) {
  const fd = await open(file, 'r');
  try {
    const header = Buffer.alloc(64);
    if ((await fd.read(header, 0, 64, 0)).bytesRead !== 64 || header.readUInt16LE() !== 0x5a4d) return 0;
    const pos = header.readUInt32LE(60);
    if ((await fd.read(header, 0, 6, pos)).bytesRead !== 6 || header.readUInt32LE() !== 0x4550) return 0;
    return header.readUInt16LE(4);
  } finally { await fd.close(); }
}

type Area = 'setup' | 'installed' | 'update' | 'host';
type Publisher = { subject: string; fingerprint: string };
type Signature = Publisher & { index: number; selfIssued: boolean; timestamp: string };
type Policy = Record<string, Publisher[]>;
type Entry = { area: Area; path: string; role: string; sha256: string };
export function verifySignatures(rows: Signature[], permitted: Publisher[]) {
  check(Array.isArray(rows) && rows.length > 0, 'unsigned');
  for (const [index, s] of rows.entries()) {
    check(s.index === index && s.selfIssued === false && Number.isFinite(Date.parse(s.timestamp)), 'signature-index-or-time');
    check(/^[0-9a-f]{64}$/i.test(s.fingerprint) && permitted.some(p =>
      p.subject === s.subject && p.fingerprint.toLowerCase() === s.fingerprint.toLowerCase()), 'unapproved-publisher');
  }
}
export function inventoryOnlyAllowed(entry: Entry) {
  const runtimeDll = /^(?:ffmpeg|d3dcompiler_47|dxil|dxcompiler|libEGL|libGLESv2|vk_swiftshader|vulkan-1|chrome_elf)\.dll$/i;
  const desktop = entry.area === 'installed' || entry.area === 'update';
  const hostRuntime = /^resources\/(?:credential-runtime|chromium)\/([^/]+)$/.exec(entry.path);
  const excluded = /^resources\/cindy-updater-runtime\/vcruntime140(?:_1)?\.dll$/i.test(entry.path) ||
    entry.path === 'resources/remote-daemon/release/native/cindy-remote-media.exe';
  return (desktop && (excluded || runtimeDll.test(entry.path))) ||
    (entry.area === 'host' && hostRuntime && runtimeDll.test(hostRuntime[1]));
}
export async function auditPackages(roots: Record<Area, string> | null, entries: Entry[], policy: Policy | null,
  signTool: string | null, inspect = inspectEmbedded) {
  if (!roots || !policy || !Object.keys(policy).length || !signTool) return { status: 'blocked' as const };
  if (inspect === inspectEmbedded && (process.platform !== 'win32' || !await lstat(signTool).catch(() => null))) return { status: 'blocked' as const };
  if (entries.some(e => e.role !== 'inventory-only' && (!Object.hasOwn(policy, e.role) || !policy[e.role]?.length))) return { status: 'blocked' as const, reason: 'missing-role-policy' };
  const receipts: (Entry & { signatures: Signature[] })[] = [];
  const remaining = new Map(entries.map(e => [e.area + '/' + e.path, e]));
  check(remaining.size === entries.length, 'duplicate-inventory');
  for (const [area, roles] of Object.entries({ setup: ['setup'], installed: ['desktop', 'updater', 'uninstaller', 'helper'],
    update: ['desktop', 'helper'], host: ['node', 'credential-runtime', 'helper'] })) {
    for (const role of roles) check(entries.some(e => e.area === area && e.role === role), 'missing-role-' + role);
  }
  async function visit(area: Area, file: string, relative: string) {
    const stat = await lstat(file);
    check(!stat.isSymbolicLink(), 'linked-entry');
    if (stat.isDirectory()) {
      check(area !== 'setup', 'setup-must-be-file');
      for (const name of await readdir(file)) await visit(area, path.join(file, name), path.posix.join(relative, name));
      return;
    }
    check(stat.isFile(), 'unexpected-entry');
    const pe = await machine(file);
    if (!pe && !/\.(exe|dll|node|sys|ocx)$/i.test(file) && area !== 'setup') return;
    const key = area + '/' + relative;
    const entry = remaining.get(key);
    check(pe && entry, 'unlisted-or-invalid-pe');
    if (entry.role === 'inventory-only') {
      check(inventoryOnlyAllowed(entry), 'inventory-only-role-mismatch');
      check(await digest(file) === entry.sha256, 'file-digest');
      receipts.push({ ...entry, signatures: [] });
    } else receipts.push(await auditPe(file, entry, policy!, signTool!, inspect));
    remaining.delete(key);
  }
  try {
    for (const area of ['setup', 'installed', 'update', 'host'] as const)
      await visit(area, await physical(roots[area]), area === 'setup' ? path.basename(roots.setup) : '');
  } catch (err) {
    if (err instanceof TrustUnavailable) return { status: 'blocked' as const, reason: 'revocation-evidence-unavailable' };
    throw err;
  }
  check(!remaining.size, 'missing-pe');
  return { status: 'passed' as const, receipts };
}
export async function auditPe(file: string, entry: Entry, policy: Policy, sdk: string, inspect = inspectEmbedded) {
  await physical(file);
  check(await digest(file) === entry.sha256, 'file-digest');
  check(entry.role !== 'inventory-only', 'signed-role-required');
  if (inspect === inspectEmbedded) await physical(sdk);
  const signatures = inspect(file, sdk);
  verifySignatures(signatures, policy[entry.role] ?? []);
  check(await digest(file) === entry.sha256, 'file-changed-during-verification');
  return { ...entry, signatures };
}
class TrustUnavailable extends Error {}
export function isInstalledSignTool(sdk: string, kits: string | null = process.env['ProgramFiles(x86)'] ?? null): boolean {
  if (!kits || !path.win32.isAbsolute(sdk)) return false;
  const relative = path.win32.relative(path.win32.join(kits, 'Windows Kits', '10', 'bin'), sdk);
  return /^10\.0\.\d+\.\d+\\(?:x64|arm64)\\signtool\.exe$/i.test(relative);
}
function inspectEmbedded(file: string, sdk: string): Signature[] {
  check(isInstalledSignTool(sdk), 'installed-sdk-required');
  const result = spawnSync(powershell(), fileArgs('authenticode.ps1', '-File', file, '-SignTool', sdk), { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return decodeTrust(result);
}
export function decodeTrust(result: { status: number | null; error?: Error; stdout: string }): Signature[] {
  if (result.status === 3) throw new TrustUnavailable();
  check(!result.error && result.status === 0, 'embedded-trust-failed');
  return JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
}
