import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { ChatLoginAssemblyPorts } from '../../assembly/cloud-login-chat-operations-stage5.js';
import type {
  ChatRoomPorts, RoomAuthority, ScopedAvatarPorts,
} from '../../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
import { captureBotResourceRoot } from '../../../../desktop/src/main/maker-ipc/botReadStateCore.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { sniffMediaMime } from '../../../../desktop/src/main/cindy-media/sniffMediaMime.js';
import { bindChatInviteReceipts, type ChatReceiptTransport } from './chatInviteReceipts.js';

type Document = Parameters<ChatLoginAssemblyPorts['capture']>[0];
type Check = () => void;
type Queries = Omit<ChatRoomPorts, keyof NonNullable<ChatRoomPorts['lookup']> | 'lookup' | 'registerForeground'>;

export interface ChatRoomSession {
  profile: string;
  owner: string;
  generation: number;
  realm: string;
  connection: object;
  lifetime: AbortSignal;
  admission: DomainAdmissionLease;
  holdGeneration: number;
  profileHeld: boolean;
}

export interface RoomOwnerPorts {
  current(document: Document): ChatRoomSession | null;
  capture(document: Document, session: Readonly<ChatRoomSession>): {
    requestId: string;
    registerReplyCheck(check: () => boolean): void;
    assertMember(room: string): void;
    assertWritable(room?: string): void;
    foreground: Check;
    registerForeground(document: Document, check: Check): Promise<void>;
    queries: Queries;
    transport: ChatReceiptTransport;
    avatars: Omit<ScopedAvatarPorts, 'sniff' | 'authorize'> & {
      authorize: NonNullable<ScopedAvatarPorts['authorize']>;
      directory: string;
    };
  };
}

function avatarPorts(
  session: ChatRoomSession, source: ReturnType<RoomOwnerPorts['capture']>['avatars'],
  remember: (check: Check) => void,
): ScopedAvatarPorts {
  const { directory, scopeKey } = source;
  const pathGuard = captureBotResourceRoot(session.profile);
  const checkRoot = () => {
    if (!scopeKey || directory !== source.directory || scopeKey !== source.scopeKey) throw Error('AVATAR_OWNER_CHANGED');
    pathGuard(directory);
  };
  return {
    scopeKey: JSON.stringify([scopeKey, session.holdGeneration]),
    authorize(input) {
      checkRoot();
      const ticket = source.authorize(input);
      if (!ticket.key) throw Error('AVATAR_AUTHORITY_UNAVAILABLE');
      const assertCurrent = () => { checkRoot(); ticket.assertCurrent(); };
      remember(assertCurrent);
      return { key: ticket.key, assertCurrent };
    },
    localBlob: url => source.localBlob(url),
    get: key => source.get(key),
    fetchPublic: (url, check) => source.fetchPublic(url, check),
    fetchFromDevice: (id, url, check) => source.fetchFromDevice(id, url, check),
    sniff: bytes => sniffMediaMime(bytes),
    async put(key, bytes, mime, check) {
      const name = createHash('sha256').update(key).digest('hex');
      const lock = join(directory, name + '.lock');
      const beforeAttempt = () => { check(); checkRoot(); pathGuard(lock, true, true); };
      beforeAttempt();
      return withCrossProcessLock(lock, { label: 'companion-avatar', beforeAttempt }, async status => {
        if (!status.held) throw Error('AVATAR_CACHE_BUSY');
        beforeAttempt();
        const hit = await source.get(key);
        beforeAttempt();
        return hit ?? source.put(key, bytes, mime, beforeAttempt);
      });
    },
  };
}

export function createChatRoomOwner(ports: RoomOwnerPorts): ChatLoginAssemblyPorts['capture'] {
  return document => {
    document.assertCurrent();
    const initial = ports.current(document);
    if (!initial?.owner || !initial.realm || !initial.connection || initial.lifetime.aborted
      || !Number.isSafeInteger(initial.generation) || !Number.isSafeInteger(initial.holdGeneration))
      throw Error('CHAT_UNAVAILABLE');
    const session = Object.freeze({ ...initial });
    const { owner, generation, profile, realm, connection, lifetime, admission, holdGeneration } = session;
    const admitted = captureDomainAdmission(profile, admission);
    const source = ports.capture(document, session);
    if (!source.requestId) throw Error('INVALID_OPERATION');
    const rooms = new Set<string>();
    let foreground = false;
    let avatarAccess: Check | undefined;
    function recipient() {
      document.assertCurrent();
      const live = ports.current(document);
      if (!live || live.owner !== owner || live.generation !== generation || live.realm !== realm ||
        live.profile !== profile || live.connection !== connection || live.lifetime !== lifetime ||
        lifetime.aborted || live.admission !== admission) throw Error('CHAT_AUTHORITY_CHANGED');
      try { admitted(); } catch (error) {
        if (!live.profileHeld || live.holdGeneration === holdGeneration ||
          !(error instanceof AdmissionError && error.code === 'WRITER_STILL_RUNNING')) throw error;
      }
      if (foreground) source.foreground();
      for (const room of rooms) source.assertMember(room);
      return live;
    }
    const authority: RoomAuthority = {
      principal: JSON.stringify([profile, owner, generation, realm]),
      receiptLifetime: lifetime,
      requestId: source.requestId,
      assertReadable(room) {
        if (room !== undefined) {
          if (!room) throw Error('INVALID_INPUT');
          rooms.add(room);
        }
        recipient();
      },
      assertWritable(room) {
        const live = recipient();
        if (live.profileHeld || live.holdGeneration !== holdGeneration) throw Error('HOLD_ADVANCED');
        source.assertWritable(room);
      },
    };
    recipient();
    source.registerReplyCheck(() => {
      try { recipient(); avatarAccess?.(); return true; } catch { return false; }
    });
    return {
      authority,
      rooms: {
        ...source.queries,
        ...bindChatInviteReceipts(authority, source.transport),
        async registerForeground(effects) {
          foreground = true;
          effects.write();
          await source.registerForeground(document, effects.write);
          effects.read();
        },
      },
      avatars: avatarPorts(session, source.avatars, check => { avatarAccess = check; }),
    };
  };
}
