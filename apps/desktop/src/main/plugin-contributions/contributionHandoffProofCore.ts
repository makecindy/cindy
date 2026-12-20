import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const key = z.string().min(1).max(512);
export const CONTRIBUTION_HANDOFF_REQUIRED = 'Desktop contribution writers have not been handed off';

export const contributionHandoffChallengeSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const digest = z.string().regex(/^(none|[0-9a-f]{64})$/);

export const contributionHandoffBindingSchema = z.object({
  instance: key,
  streamId: key,
  connectionGeneration: z.number().int().min(1),
  documentId: key,
  windowRole: z.enum(['main', 'secondary']),
  dataOwnerId: key,
  ownerGeneration: z.number().int().min(0),
  accountDigest: z.string().regex(/^[0-9a-f]{64}$/),
  profile: key,
}).strict();

export const contributionHandoffReceiptSchema = contributionHandoffBindingSchema.extend({
  version: z.literal(1),
  challenge: contributionHandoffChallengeSchema,
  handoffId: key,
  journalDigest: digest,
  sealedAt: z.number().int().min(0),
  proof: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
}).strict();

export const contributionHandbackAckSchema = z.object({
  version: z.literal(1),
  handoffId: key,
  instance: key,
  drained: z.literal(true),
}).strict();

export const contributionHostWitnessSchema = z.object({
  pid: z.number().int().min(2),
  scope: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

export const contributionHandoffMarkerSchema = z.object({
  version: z.literal(2),
  receipt: contributionHandoffReceiptSchema,
  host: contributionHostWitnessSchema.nullable(),
}).strict();

export type ContributionHostWitness = z.infer<typeof contributionHostWitnessSchema>;
export type ContributionHandoffBinding = z.infer<typeof contributionHandoffBindingSchema>;
export type ContributionHandoffReceipt = z.infer<typeof contributionHandoffReceiptSchema>;
export type ContributionHandbackAck = z.infer<typeof contributionHandbackAckSchema>;

export function contributionHandoffMessage(receipt: Omit<ContributionHandoffReceipt, 'proof'>): string {
  return JSON.stringify(['cindy-contribution-handoff', receipt.version, receipt.instance, receipt.streamId,
    receipt.connectionGeneration, receipt.documentId, receipt.windowRole, receipt.dataOwnerId, receipt.ownerGeneration,
    receipt.accountDigest, receipt.profile, receipt.challenge, receipt.handoffId, receipt.journalDigest, receipt.sealedAt]);
}

export function contributionAccountDigest(accountKey: string): string {
  return crypto.createHash('sha256').update(accountKey).digest('hex');
}

export function contributionProfileDigest(ownerDataDir: string): string {
  return crypto.createHash('sha256').update(path.resolve(ownerDataDir)).digest('hex');
}

export function contributionJournalDigest(file: string): string {
  let bytes: Buffer;
  try {
    const named = fs.lstatSync(file, { bigint: true });
    if (!named.isFile()) throw Object.assign(new Error('Invalid journal'), { code: 'EINVAL' });
    bytes = fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'none';
    throw error;
  }
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function invalidJournal(): never {
  throw Object.assign(new Error('Invalid journal'), { code: 'EINVAL' });
}

function fsyncDirectory(target: string): void {
  let fd: number;
  try {
    fd = fs.openSync(target, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || process.platform === 'win32') return;
    throw error;
  }
  try { fs.fsyncSync(fd); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'EPERM' && code !== 'EISDIR') throw error;
  } finally { fs.closeSync(fd); }
}

function fsyncExistingFile(file: string): void {
  const named = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!named) return;
  if (!named.isFile()) invalidJournal();
  const fd = fs.openSync(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) invalidJournal();
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

export function flushContributionJournal(file: string): void {
  fsyncExistingFile(file);
  fsyncDirectory(path.dirname(file));
}

export function writeHandoffMarker(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  try { fs.renameSync(temporary, file); }
  catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  fsyncDirectory(path.dirname(file));
}

export function readHandoffMarker(file: string): string | null {
  try {
    const named = fs.lstatSync(file, { bigint: true });
    if (!named.isFile()) return '';
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return '';
  }
}

export function clearHandoffMarker(file: string): void {
  fs.rmSync(file, { force: true });
  fsyncDirectory(path.dirname(file));
}
