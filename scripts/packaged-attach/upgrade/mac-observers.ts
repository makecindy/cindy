import { execFile } from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { open, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assertRunAllowed } from '../run-dir.mts';
import { withLaunchIsolation, type LaunchScope } from './admission.ts';

type Target = LaunchScope & { bundle: string; tag: string; publicKey: string };
type LocalScope = { uid: number; consoleUid: number; guest: boolean; tag: string; fileSystem: string; home: string; targetBundle: string };
type Inventory = { nonce: string; tag: string; disk: string; running: boolean; network: number;
  sockets: number; consoles: number; usb: number; shares: number; disks: number };
type GuestPorts = { local(share: string, bundle: string): Promise<LocalScope>; waitReply(nonce: string, file: string): Promise<void> };
const blocked = (reason: string) => ({ status: 'blocked' as const, reason });
const failed = (reason: string) => ({ status: 'failed' as const, reason });

export const macPolicyDigest = () => createHash('sha256').update('mac-vz-v1:audited-clone:one-mailbox:no-network-or-passthrough').digest('hex');

async function native(...args: string[]) {
  assertRunAllowed(process.env);
  if (process.platform !== 'darwin') throw Error('macOS required');
  const script = fileURLToPath(new URL('./mac-guest-observation.swift', import.meta.url));
  const { stdout } = await promisify(execFile)('/usr/bin/swift', [script, ...args], { timeout: 25_000, maxBuffer: 8192 });
  return JSON.parse(stdout);
}

const guestPorts: GuestPorts = {
  local: (share, bundle) => native('scope', share, bundle),
  async waitReply(_nonce, file) {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        const handle = await open(file, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
        await handle.close();
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || Date.now() >= deadline) throw error;
        await delay(50);
      }
    }
  },
};

async function readInventory(file: string, authority: string): Promise<Inventory> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4096) throw Error('invalid measurement');
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== stat.size) throw Error('incomplete measurement');
    const wire = bytes.toString('utf8', 0, bytesRead);
    const envelope = JSON.parse(wire);
    if (JSON.stringify(envelope) !== wire.replaceAll('\\/', '/')) throw Error('ambiguous witness envelope');
    if (Object.keys(envelope).sort().join(',') !== 'payload,signature') throw Error('unknown envelope fields');
    const { payload, signature } = envelope;
    const data = Buffer.from(payload, 'base64');
    const raw = Buffer.from(authority, 'base64');
    if (raw.length !== 32) throw Error('invalid witness key');
    const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') } });
    if (!verify(null, data, key, Buffer.from(signature, 'base64'))) throw Error('untrusted witness');
    const facts = JSON.parse(data.toString());
    const fields = 'consoles,disk,disks,network,nonce,purpose,running,shares,sockets,tag,usb,version';
    if (facts.purpose !== 'cindy.mac-upgrade.image-witness' || facts.version !== 1 ||
        Object.keys(facts).sort().join(',') !== fields || JSON.stringify(facts) !== data.toString())
      throw Error('invalid image witness protocol');
    return facts;
  } finally { await handle.close(); }
}

export async function withMacUpgradeGuest<T>(pin: Readonly<Target>, share: string, launch: (readWindow: WindowReader, readBirth: (pid: number) => Promise<string | null>, challenge: string) => Promise<T>, ports = guestPorts) {
  const expected = { ...pin };
  let local: LocalScope;
  try { local = await ports.local(share, expected.bundle); } catch { return blocked('guest-observer-unavailable'); }
  if (!local.guest || local.fileSystem !== 'virtiofs' || local.tag !== expected.tag || !/^up-[0-9a-f]{32}$/.test(expected.tag))
    return blocked('dedicated-guest-mailbox');
  if (local.uid !== expected.uid || local.consoleUid !== local.uid || !(local.uid > 0)) return blocked('aqua-user');
  const root = path.posix.join(local.home, 'Applications') + path.posix.sep;
  if (local.targetBundle !== expected.bundle || !path.posix.isAbsolute(root) || !expected.bundle.startsWith(root) ||
      path.posix.resolve(expected.bundle) !== expected.bundle || !expected.bundle.endsWith('.app'))
    return blocked('test-installation');
  if (expected.policyDigest !== macPolicyDigest() || !/^[0-9a-f]{64}$/.test(expected.image)) return blocked('unpinned-policy-or-image');
  const nonce = randomUUID();
  const request = path.join(share, 'ask-' + nonce);
  const reply = path.join(share, 'reply-' + nonce);
  let inventory: Inventory;
  try {
    await writeFile(request, '', { flag: 'wx', mode: 0o600 });
    try {
      await ports.waitReply(nonce, reply);
      inventory = await readInventory(reply, expected.publicKey);
    } finally { await unlink(request); }
  } catch { return blocked('live-image-witness'); }
  if (!inventory || inventory.nonce !== nonce || inventory.tag !== local.tag || inventory.running !== true || inventory.disk !== expected.image)
    return blocked('guest-generation-or-image');
  if (inventory.network !== 0 || inventory.sockets !== 0 || inventory.consoles !== 0) return blocked('external-transport');
  if (inventory.disks !== 1 || inventory.shares !== 1 || inventory.usb !== 0) return blocked('host-resources');
  let latest: LocalScope;
  try { latest = await ports.local(share, expected.bundle); } catch { return blocked('guest-observer-unavailable'); }
  if (latest.uid !== local.uid || latest.consoleUid !== local.consoleUid || latest.tag !== local.tag ||
      latest.fileSystem !== local.fileSystem || latest.guest !== true || latest.home !== local.home ||
      latest.targetBundle !== local.targetBundle) return blocked('launch-scope-changed');
  return withLaunchIsolation(expected, async () => ({ uid: local.uid, image: inventory.disk, policyDigest: macPolicyDigest(),
    targetBundle: expected.bundle, source: 'effective-policy', launch: 'LaunchServices', coversHelpers: true,
    realCredentialsDenied: true, externalNetworkDenied: true, defaultKeychainUntouched: true, searchListUntouched: true }), () =>
    launch(async (target, marker) => ports === guestPorts && target.bundle === local.targetBundle
      ? readMainWindow(target, marker) : undefined, pid => ports === guestPorts && Number.isSafeInteger(pid) && pid > 0
      ? native('birth', String(pid)) : Promise.resolve(null), nonce));
}

type Successor = { oldPid: number; pid: number; started: string; bundle: string; executable: string; version: string; commit: string };
type Frame = { pid: number; axPid: number; started: string; bundle: string; executable: string; bundleVersion: string;
  commit: string; main: boolean; standard: boolean; document: string; marker: string };
type WindowReader = (target: Readonly<Successor>, marker: string) => Promise<Frame | undefined>;
const readMainWindow: WindowReader = (target, marker) => native('window', String(target.pid), target.started, target.bundle, target.executable, marker);

export async function observeMacSuccessor(input: Readonly<Successor>, publish: (marker: string) => Promise<void>, read: WindowReader, phase: 'preflight' | 'replacement' = 'replacement') {
  const target = Object.freeze({ ...input });
  if (target.pid === target.oldPid || !Number.isSafeInteger(target.pid) || target.pid <= 0 || !target.started ||
      !path.posix.isAbsolute(target.bundle) || path.posix.resolve(target.bundle) !== target.bundle || !target.bundle.endsWith('.app') ||
      path.posix.dirname(target.executable) !== path.posix.join(target.bundle, 'Contents/MacOS') || !target.version || !/^[a-f0-9]{40}$/.test(target.commit))
    return failed('invalid-successor');
  const document = path.posix.join(target.bundle, 'Contents/Resources/app.asar/.vite/renderer/main_window/index.html');
  const marker = randomUUID();
  for (const wanted of ['', marker]) {
    let frame: Frame | undefined;
    try {
      if (wanted) await publish(marker);
      frame = await read(target, wanted);
    } catch {
      return phase === 'preflight' && !wanted ? blocked('main-window-unobservable') : failed('successor-observation-failed');
    }
    if (!frame) return wanted || phase === 'replacement' ? failed('main-window-missing') : blocked('main-window-unobservable');
    if (frame.pid !== target.pid || frame.axPid !== target.pid || frame.started !== target.started ||
        frame.bundle !== target.bundle || frame.executable !== target.executable ||
        frame.bundleVersion !== target.version || frame.commit !== target.commit) return failed('successor-identity');
    if (frame.main !== true || frame.standard !== true || frame.document !== document) return failed('wrong-main-window');
    if (frame.marker !== wanted) return failed('fresh-marker-missing');
  }
  return { status: 'observed' as const, pid: target.pid, started: target.started, marker,
    bundleVersion: target.version, sourceCommit: target.commit,
    runtimeVersion: blocked('renderer-version-unobserved'), hostSubscription: blocked('subscription-unobserved') };
}
