import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState';
import { ScheduleReplyOrigins } from './replyOrigin';
import { hasFeishuOutputAssociation, readFeishuReplyInput } from '../im/feishu/notificationOrigin';
import { ChannelReplyUnavailableError } from '../maker-ipc/channelTurnSignal';

/** Missing legacy provenance permits execution, but supplies no output authority. */
export async function scheduledReplyRequest(schedule: { id: string; targetSessionId?: string }) {
  if (!schedule.targetSessionId) return undefined;
  const request = await scheduleReplyOrigins.read(schedule.id, schedule.targetSessionId);
  if (request) {
    const source = await readFeishuReplyInput(request.sessionId, request.clientId);
    // Keep even legacy Feishu input references visible to dispatch admission.
    // Dedicated lanes can reauthorize them; shared tasks lacking a topic cannot.
    if (source?.im === 'feishu') return request;
    // A deleted/rewound accepted input is not proof of a desktop-only task.
    if (await hasFeishuOutputAssociation(schedule.targetSessionId)) throw new ChannelReplyUnavailableError();
    return undefined;
  }
  // Legacy schedules predate this store. Let dispatch restore an existing dedicated
  // lane, or run locally with a visible delivery failure; never guess a shared topic.
  return undefined;
}

export async function shouldSendScheduleOwnerNotification(schedule: { id: string; targetSessionId?: string }): Promise<boolean> {
  if (!schedule.targetSessionId) return true;
  // A channel-bound task's result uses the channel output path. An independent owner
  // notification is neither delivery proof nor a fallback when that path is blocked.
  return !await hasFeishuOutputAssociation(schedule.targetSessionId);
}

/** Small host-owned input references, separate from the immutable release migration chain. */
export const scheduleReplyOrigins = new ScheduleReplyOrigins(() => {
  const owner = activeOwnerScopeKey();
  const root = ownerScopedUserDataPath('scheduler-reply-origins');
  const assertCurrent = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('CHANNEL_REPLY_OWNER_CHANGED');
  };
  return createScheduleReplyOriginFiles(root, assertCurrent);
});

/** File storage receives an owner-pinned root; it never resolves a live account itself. */
export function createScheduleReplyOriginFiles(root: string, assertCurrent: () => void) {
  const fileFor = (id: string) => path.join(root, createHash('sha256').update(id).digest('hex') + '.json');
  return {
    assertCurrent,
    async read(id: string) {
      assertCurrent();
      const target = fileFor(id);
      let file;
      let before;
      try {
        if (!(await fs.lstat(root)).isDirectory()) throw new Error('CHANNEL_REPLY_SOURCE_INVALID');
        before = await fs.lstat(target);
        if (!before.isFile() || before.nlink !== 1) throw new Error('CHANNEL_REPLY_SOURCE_INVALID');
        file = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 8192 || stat.nlink !== 1 ||
            stat.dev !== before.dev || stat.ino !== before.ino) throw new Error('CHANNEL_REPLY_SOURCE_INVALID');
        const value = await file.readFile('utf8');
        assertCurrent();
        return value;
      } finally { await file.close(); }
    },
    async write(id: string, value: string) {
      assertCurrent();
      if (Buffer.byteLength(value) > 8192) throw new Error('CHANNEL_REPLY_SOURCE_INVALID');
      await fs.mkdir(root, { recursive: true });
      if (!(await fs.lstat(root)).isDirectory()) throw new Error('CHANNEL_REPLY_SOURCE_INVALID');
      const temporary = path.join(root, randomUUID() + '.tmp');
      try {
        const file = await fs.open(temporary, 'wx', 0o600);
        try { await file.writeFile(value); await file.sync(); } finally { await file.close(); }
        assertCurrent();
        await fs.rename(temporary, fileFor(id));
      } finally { await fs.unlink(temporary).catch(() => undefined); }
    },
  };
}
