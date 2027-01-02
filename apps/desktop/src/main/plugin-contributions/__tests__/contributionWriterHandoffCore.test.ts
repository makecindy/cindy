import { generateKeyPairSync, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { contributionHandoffMessage, contributionJournalDigest, type ContributionHandoffReceipt } from '../contributionHandoffProofCore';
import { createContributionWriterHandoff, type ContributionHandoffWindow } from '../contributionWriterHandoffCore';

let root = '';
const keys = generateKeyPairSync('ed25519');
const account = { accountDigest: 'a'.repeat(64), profile: 'profile-1' };
const challenge = 'H'.repeat(43);

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'contribution-handoff-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function ports(id = 'handoff-1') {
  return {
    markerFile: () => path.join(root, 'plugin-contributions', 'writer-handoff.v1.json'),
    journalFile: () => path.join(root, 'owner', 'plugin-contributions', `pending-${account.accountDigest}.v1.json`),
    now: () => 1_000,
    randomId: () => id,
  };
}

function window(state = { current: true }): ContributionHandoffWindow {
  return {
    assertCurrent() { if (!state.current) throw Object.assign(new Error('Original Host window retired'), { code: 'PERMISSION_DENIED' }); },
    binding: () => ({ instance: 'host-1', streamId: 'stream-1', connectionGeneration: 1, documentId: 'doc-1',
      windowRole: 'main', dataOwnerId: 'owner-1', ownerGeneration: 3 }),
    signContributionHandoff: unsigned => sign(null, Buffer.from(contributionHandoffMessage(unsigned)), keys.privateKey).toString('base64url'),
  };
}

function writeJournal(rows: unknown[]) {
  const file = ports().journalFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(rows));
}

function verified(receipt: ContributionHandoffReceipt) {
  const { proof, ...unsigned } = receipt;
  return verify(null, Buffer.from(contributionHandoffMessage(unsigned)), keys.publicKey, Buffer.from(proof, 'base64url'));
}

it('signs the handoff only after accepted IPC, device and AI writes settle and their journal is on disk', async () => {
  const handoff = createContributionWriterHandoff(ports());
  const ipc = handoff.enter(), device = handoff.enter(), ai = handoff.enter();
  let sealed: ContributionHandoffReceipt | undefined;
  const sealing = handoff.seal(window(), account, challenge).then(value => { sealed = value; });
  await Promise.resolve();
  expect(handoff.current().state).toBe('sealing');
  expect(() => handoff.enter()).toThrow('Contribution writes moved to the execution Host');
  ipc();
  device();
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(sealed).toBeUndefined();
  writeJournal([{ operationId: 'op-ai' }]);
  ai();
  await sealing;
  expect(sealed).toMatchObject({ version: 1, handoffId: 'handoff-1', instance: 'host-1', documentId: 'doc-1',
    dataOwnerId: 'owner-1', ownerGeneration: 3, ...account, challenge, journalDigest: contributionJournalDigest(ports().journalFile()) });
  expect(sealed!.journalDigest).not.toBe('none');
  expect(verified(sealed!)).toBe(true);
  expect(JSON.parse(fs.readFileSync(ports().markerFile(), 'utf8'))).toEqual({ version: 2, receipt: sealed, host: null });
  expect(() => handoff.enter()).toThrow('Contribution writes moved to the execution Host');
});

it('keeps writers sealed across a Desktop restart until the same Host hands the receipt back', async () => {
  const first = createContributionWriterHandoff(ports());
  const receipt = await first.seal(window(), account, challenge);
  const restarted = createContributionWriterHandoff(ports('handoff-2'));
  expect(() => restarted.enter()).toThrow('Contribution writes moved to the execution Host');
  expect(restarted.current().receipt).toEqual(receipt);
  await expect(restarted.seal(window(), account, challenge)).rejects.toThrow('already in progress');
  expect(restarted.handback({ version: 1, handoffId: 'handoff-2', instance: 'host-1', drained: true })).toBe(false);
  expect(restarted.handback({ version: 1, handoffId: 'handoff-1', instance: 'host-2', drained: true })).toBe(false);
  expect(restarted.handback({ version: 1, handoffId: 'handoff-1', instance: 'host-1' })).toBe(false);
  expect(() => restarted.enter()).toThrow();
  expect(restarted.handback({ version: 1, handoffId: 'handoff-1', instance: 'host-1', drained: true })).toBe(true);
  expect(fs.existsSync(ports().markerFile())).toBe(false);
  restarted.enter()();
});

it('reopens writers without leaving a receipt when the original window retires during the drain', async () => {
  const handoff = createContributionWriterHandoff(ports());
  const state = { current: true };
  const leave = handoff.enter();
  const sealing = handoff.seal(window(state), account, challenge);
  state.current = false;
  leave();
  await expect(sealing).rejects.toThrow('Original Host window retired');
  expect(fs.existsSync(ports().markerFile())).toBe(false);
  expect(handoff.current()).toEqual({ state: 'open', receipt: null });
  handoff.enter()();
});

it('releases on a Host exit notice only when the receipt Host is proven gone, and never for an unreadable marker', async () => {
  const proof = { gone: false, checked: [] as Array<[string, unknown]> };
  const host = {
    witness: (instance: string) => (instance === 'host-1' ? { pid: 4242, scope: 'b'.repeat(64) } : null),
    exited: (receipt: ContributionHandoffReceipt, held: unknown) => { proof.checked.push([receipt.instance, held]); return proof.gone; },
  };
  const handoff = createContributionWriterHandoff({ ...ports(), host });
  await handoff.seal(window(), account, challenge);
  expect(JSON.parse(fs.readFileSync(ports().markerFile(), 'utf8')).host).toEqual({ pid: 4242, scope: 'b'.repeat(64) });
  expect(handoff.hostExited('host-1')).toBe(false);
  expect(() => handoff.enter()).toThrow('Contribution writes moved to the execution Host');
  expect(handoff.hostExited('host-2')).toBe(false);
  proof.gone = true;
  expect(handoff.hostExited('host-2')).toBe(false);
  const restarted = createContributionWriterHandoff({ ...ports(), host });
  restarted.enter()();
  expect(proof.checked.at(-1)).toEqual(['host-1', { pid: 4242, scope: 'b'.repeat(64) }]);
  expect(fs.existsSync(ports().markerFile())).toBe(false);

  fs.mkdirSync(path.dirname(ports().markerFile()), { recursive: true });
  fs.writeFileSync(ports().markerFile(), '{"version":2');
  const corrupt = createContributionWriterHandoff({ ...ports(), host });
  expect(() => corrupt.enter()).toThrow('Contribution writes moved to the execution Host');
  expect(corrupt.hostExited()).toBe(false);
  expect(corrupt.handback({ version: 1, handoffId: 'handoff-1', instance: 'host-1', drained: true })).toBe(false);
  expect(() => corrupt.enter()).toThrow('Contribution writes moved to the execution Host');
});

it('refuses to seal when the attached Host endpoint does not vouch for the receipt instance', async () => {
  const handoff = createContributionWriterHandoff({ ...ports(), host: { witness: () => null, exited: () => true } });
  await expect(handoff.seal(window(), account, challenge)).rejects.toThrow('The execution Host identity could not be verified');
  expect(fs.existsSync(ports().markerFile())).toBe(false);
  handoff.enter()();
});

it.each([
  ['the receipt Host exits', 'host-1'],
  ['an unnamed Host exit arrives', undefined],
])('%s while an accepted write drains: the late seal never persists', async (_label, exited) => {
  const handoff = createContributionWriterHandoff(ports());
  const leave = handoff.enter();
  const sealing = handoff.seal(window(), account, challenge).then(() => 'sealed', (error: Error) => error.message);
  expect(handoff.hostExited(exited)).toBe(true);
  expect(() => handoff.enter()).toThrow('Contribution writes moved to the execution Host');
  leave();
  expect(await sealing).toMatch(/The execution Host exited before the writer handoff$/);
  expect(fs.existsSync(ports().markerFile())).toBe(false);
  expect(handoff.current()).toEqual({ state: 'open', receipt: null });
  expect(createContributionWriterHandoff(ports()).current().state).toBe('open');
  handoff.enter()();
  const successor = await handoff.seal(window(), account, challenge);
  expect(handoff.current()).toEqual({ state: 'sealed', receipt: successor });
});

it('another Host exiting during the drain leaves the seal to the receipt Host', async () => {
  const handoff = createContributionWriterHandoff(ports());
  const leave = handoff.enter();
  const sealing = handoff.seal(window(), account, challenge);
  expect(handoff.hostExited('host-2')).toBe(false);
  leave();
  const receipt = await sealing;
  expect(createContributionWriterHandoff(ports()).current()).toEqual({ state: 'sealed', receipt });
});

it('flushes the journal through a write-capable handle to the same file without creating or truncating it', async () => {
  writeJournal([{ operationId: 'accepted' }]);
  const file = ports().journalFile();
  const before = fs.readFileSync(file);
  const opened: Array<{ target: string; flags: unknown }> = [];
  const open = fs.openSync;
  const spy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
    opened.push({ target: String(target), flags });
    return open(target, flags ?? 'r', mode);
  }) as typeof fs.openSync);
  try {
    await createContributionWriterHandoff(ports()).seal(window(), account, challenge);
  } finally { spy.mockRestore(); }
  const journal = opened.find(entry => entry.target === file)!;
  expect(typeof journal.flags).toBe('number');
  expect((journal.flags as number) & (fs.constants.O_RDWR | fs.constants.O_WRONLY)).not.toBe(0);
  expect((journal.flags as number) & (fs.constants.O_CREAT | fs.constants.O_TRUNC)).toBe(0);
  expect(fs.readFileSync(file).equals(before)).toBe(true);
});

it('refuses to seal over a journal that is not a regular file, and over a failed journal flush', async () => {
  const file = ports().journalFile();
  fs.mkdirSync(file, { recursive: true });
  const handoff = createContributionWriterHandoff(ports());
  await expect(handoff.seal(window(), account, challenge)).rejects.toThrow('Invalid journal');
  fs.rmSync(file, { recursive: true });
  writeJournal([{ operationId: 'accepted' }]);
  const spy = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('flush failed'), { code: 'EIO' });
  });
  try {
    await expect(handoff.seal(window(), account, challenge)).rejects.toThrow('flush failed');
  } finally { spy.mockRestore(); }
  expect(fs.existsSync(ports().markerFile())).toBe(false);
  expect(handoff.current().state).toBe('open');
});
