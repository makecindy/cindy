import { createHash } from 'node:crypto';
import { beforeAll, expect, it, vi } from 'vitest';
import type { InteractionRequest, Session } from '@cindy/maker-core';
import { getSharp } from '../../utils/lazySharp.js';
import type { GroupChatAgentService } from '../../maker-ipc/chatServerAgentTools.js';
import { createGroupToolAuthorityRegistry, GroupToolDenial } from '../../maker-ipc/botGroupToolAuthorizationCore.js';
import { createGroupChatToolCallbacks } from '../groupChatToolCallbacks.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', async importOriginal => {
  const logger = await importOriginal<typeof import('../../logger.js')>();
  return { ...logger, createLogger: (scope: string) => scope === 'mcp/group-avatar'
    ? { ...logger.createLogger(scope), warn } : logger.createLogger(scope) };
});

const groupId = '20000000-0000-4000-8000-000000000001';
const self = '10000000-0000-4000-8000-000000000001';
let bytes: Buffer;
let image: string;
beforeAll(async () => {
  bytes = await getSharp()({ create: { width: 1024, height: 768, channels: 3, background: 'blue' } }).webp().toBuffer();
  image = 'cindy-media://blobs/' + createHash('sha256').update(bytes).digest('hex') + '.webp';
});

function setup(mode: 'owner' | 'tools' = 'owner', delivered = false) {
  const member = { id: self, kind: 'human', ownerActorId: self, state: 'joined', role: 'owner' };
  const room = { id: groupId, kind: 'group', name: 'Design', revision: 4, archived: false };
  const state = { account: true, capable: true, readable: true, answer: 'allow', turn: 1, permission: 1, afterPreview: () => {} };
  const authority = createGroupToolAuthorityRegistry(() => new GroupToolDenial('denied'));
  const release = authority.registerGroupToolAuthority('session', {
    botId: 'assistant', mode, sourceGroup: { groupId }, requesterId: self,
    deliveredImages: () => delivered ? [image] : [],
    isCurrent: () => true, validate: async () => {},
  }, 'turn');
  const readFile = vi.fn(async () => ({ buffer: bytes, mimeType: 'image/webp' }));
  const upload = vi.fn(async (_image: { data: Uint8Array }) => 'https://example.org/new.jpg');
  const patch = vi.fn(async (_route: string, _method: string, _body: unknown, _actor: string) => ({}));
  const changed = vi.fn();
  const service = { groupAvatar: {
    api: async (route: string) => {
      if (route === '/me') return { actor: { id: self }, capabilities: { groupAvatar: Number(state.capable) } };
      if (route === '/conversations/' + groupId + '/snapshot') return { room, members: [member] };
      throw new Error('wrong target');
    }, upload, patch, changed,
  } } as unknown as GroupChatAgentService;
  const confirm = vi.fn(async (request: Extract<InteractionRequest, { kind: 'permission' }>) => {
    state.afterPreview();
    return { kind: 'permission', behavior: state.answer === 'deny' ? 'deny' : 'allow',
      updatedInput: { groupAvatarPreview: state.answer === 'stale' ? 'old' : request.requestId } };
  });
  const session = {
    instanceId: 'instance', getTurnGeneration: () => state.turn, isTurnRunning: () => true, onStatusChange: () => () => {},
    get stablePermissionModeState() { return { mode: 'bypassPermissions', generation: state.permission }; },
    stablePlanModeState: { enabled: false, generation: 1 }, runHostInteraction: confirm,
  } as unknown as Session;
  const canRead = vi.fn(async (id: string) => id === 'session' && state.readable);
  const callbacks = createGroupChatToolCallbacks({
    getService: () => service,
    withAccountDataAccess: async (_id, operation) => operation(async () => {
      if (!state.account) throw new Error('Account changed');
    }),
    avatar: {
      getSession: () => session, t: key => key,
      authorize: id => authority.authorizeGroupAvatar(id, 'turn'),
      media: {
        parseBlobUrl: url => url === image ? { hash: image.slice(-69, -5), ext: '.webp' } : null,
        readFile,
      },
      canRead,
    },
  });
  return { member, room, release, state, readFile, canRead, confirm, upload, patch, changed,
    call: (url = image) => callbacks.setAvatar!({ callerSessionId: 'session', image: url }) };
}

it.each(['owner', 'admin'])('requires an exact preview for every %s change even with full permission', async role => {
  const h = setup();
  h.member.role = role;
  expect(await h.call()).toMatchObject({ ok: true, group_id: groupId });
  const request = h.confirm.mock.calls[0]![0];
  expect(request).toMatchObject({ toolName: 'cindy.group.avatar', metadata: { hostOwnedConfirmation: 'group_avatar' } });
  expect(request.description).toContain('Design');
  const preview = Buffer.from(String(request.input.preview).split(',')[1]!, 'base64');
  expect(await getSharp()(preview).metadata()).toMatchObject({ format: 'jpeg', width: 512, height: 512 });
  expect(h.upload).toHaveBeenCalledTimes(1);
  expect(Buffer.from(h.upload.mock.calls[0]![0].data).equals(preview)).toBe(true);
  expect(h.patch).toHaveBeenCalledTimes(1);
  expect(h.patch.mock.calls[0]).toMatchObject({ 0: '/conversations/' + groupId, 1: 'PATCH',
    2: { avatar: 'https://example.org/new.jpg', expectedRevision: 4 }, 3: self });
  expect(h.changed).toHaveBeenCalledWith(groupId);
  h.state.answer = 'deny';
  expect(await h.call()).toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
  expect(h.confirm.mock.calls[1]![0].requestId).not.toBe(request.requestId);
  expect(h.upload).toHaveBeenCalledTimes(1);
  expect(h.patch).toHaveBeenCalledTimes(1);
});

it('accepts a selected group image delivered to this turn from the group cache', async () => {
  const h = setup('owner', true);
  h.state.readable = false;
  expect(await h.call()).toMatchObject({ ok: true, group_id: groupId });
  expect(h.upload).toHaveBeenCalledOnce();
});

it('refuses another member’s companion even with tools enabled', async () => {
  const h = setup('tools');
  expect(await h.call()).toMatchObject({ ok: false, message: expect.stringMatching(/自己的伙伴/) });
  expect(h.readFile).not.toHaveBeenCalled();
});

it.each(['member', 'foreign', 'archived', 'unsupported', 'local', 'unreadable', 'path'])('refuses %s before processing bytes', async mode => {
  const h = setup();
  if (mode === 'member') h.member.role = 'member';
  if (mode === 'foreign') h.member.ownerActorId = 'someone-else';
  if (mode === 'archived') h.room.archived = true;
  if (mode === 'unsupported') h.state.capable = false;
  if (mode === 'local') h.release();
  if (mode === 'unreadable') h.state.readable = false;
  const result = await h.call(mode === 'path' ? '/file.png' : image);
  expect(result).toMatchObject({ ok: false, message: expect.stringMatching(
    mode === 'member' ? /群主或管理员/ : mode === 'foreign' ? /自己的伙伴/ : mode === 'local' ? /本地群/ :
      mode === 'unsupported' ? /不支持/ : mode === 'archived' ? /归档/ : /图片/) });
  expect(h.readFile).not.toHaveBeenCalled();
  expect(h.confirm).not.toHaveBeenCalled();
  expect(h.upload).not.toHaveBeenCalled();
  expect(h.patch).not.toHaveBeenCalled();
});

it('logs only fixed diagnostics per failure stage, throttling retries and ignoring cancellation', async () => {
  const h = setup();
  vi.useFakeTimers();
  warn.mockClear();
  try {
    h.state.answer = 'deny';
    expect(await h.call()).toMatchObject({ errorCode: 'USER_CANCELLED' });
    h.state.answer = 'allow';
    h.upload.mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'));
    expect(await h.call()).toMatchObject({ ok: false });
    expect(warn).not.toHaveBeenCalled();

    const failure = Object.assign(new Error(image), { code: 'PRIVATE_ACCOUNT' });
    h.canRead.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    h.upload.mockRejectedValue(failure);
    for (let i = 0; i < 3; i++) {
      expect(await h.call()).toMatchObject({ ok: false, errorCode: 'GROUP_AVATAR_FAILED' });
    }
    expect(warn.mock.calls).toEqual([
      [{ stage: 'image-access', code: 'GROUP_AVATAR_FAILED' }],
      [{ stage: 'upload', code: 'GROUP_AVATAR_FAILED' }],
    ]);
    vi.advanceTimersByTime(60_000);
    expect(await h.call()).toMatchObject({ errorCode: 'GROUP_AVATAR_FAILED' });
    expect(warn).toHaveBeenCalledTimes(3);
    expect(h.patch).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('discards late confirmation after the preview expires', async () => {
  const h = setup();
  vi.useFakeTimers();
  try {
    h.state.afterPreview = () => vi.advanceTimersByTime(120_000);
    expect(await h.call()).toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.patch).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['turn', 'stale', 'account', 'permission', 'role', 'capability', 'session', 'image', 'revision'])('rechecks %s after confirmation', async mode => {
  const h = setup();
  h.state.afterPreview = () => {
    if (mode === 'turn') h.state.turn++;
    if (mode === 'stale') h.state.answer = 'stale';
    if (mode === 'account') h.state.account = false;
    if (mode === 'permission') h.state.permission++;
    if (mode === 'role') h.member.role = 'member';
    if (mode === 'capability') h.state.capable = false;
    if (mode === 'session') h.release();
    if (mode === 'image') h.state.readable = false;
    if (mode === 'revision') h.room.revision++;
  };
  expect(await h.call()).toMatchObject({ ok: false });
  expect(h.confirm).toHaveBeenCalledOnce();
  expect(h.upload).not.toHaveBeenCalled();
  expect(h.patch).not.toHaveBeenCalled();
});
