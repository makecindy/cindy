import { createHash } from 'node:crypto';
import { serialize } from 'node:v8';
import { z } from 'zod';
import type { ChatRoomPorts, RoomAuthority } from '../../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';

type Commands = NonNullable<ChatRoomPorts['lookup']>;
type Check = () => void;
export interface ChatReceiptKey {
  principal: string;
  operationId: string;
  stage: keyof Commands;
  digest: string;
}

type Receipt =
  | { state: 'unknown' | 'absent' }
  | { state: 'committed'; key: ChatReceiptKey; value: unknown };

export interface ChatReceiptTransport {
  lookup(key: Readonly<ChatReceiptKey>, check: Check): Promise<Receipt>;
  commands(key: Readonly<ChatReceiptKey>): Commands;
}

const text = z.string().min(1);
const issued = z.object({ token: text, expiresAt: text.nullable(), reusable: z.boolean().optional() });
const accepted = z.object({
  groupId: text,
  status: z.enum(['joined', 'pending']).optional(),
  requestId: text.optional(),
  expiresAt: text.nullable().optional(),
});
const managed = z.object({
  listState: z.object({ conversationId: text, hidden: z.boolean(), revision: z.number().int() }).optional(),
  decidedBy: text.nullable().optional(),
  finalStatus: text.optional(),
});

export function bindChatInviteReceipts(auth: RoomAuthority, transport: ChatReceiptTransport) {
  function bind(recover: boolean): Commands {
    async function run<T>(stage: keyof Commands, operationId: string | undefined, room: string | undefined, subject: unknown,
      parse: (value: unknown) => T, send: (commands: Commands) => Promise<T>): Promise<T> {
      if (!operationId) throw Error('INVALID_OPERATION');
      const key = Object.freeze({
        principal: auth.principal, operationId, stage,
        digest: createHash('sha256').update(serialize(subject)).digest('hex'),
      });
      const assertQuery = () => {
        auth.assertReadable(room);
        if (!recover) auth.assertWritable(room);
      };
      assertQuery();
      const receipt = await transport.lookup(key, assertQuery);
      assertQuery();
      if (receipt.state === 'committed') {
        const k = receipt.key;
        if (k.principal !== key.principal || k.operationId !== operationId || k.stage !== stage || k.digest !== key.digest)
          throw Error('OPERATION_CONFLICT');
        return parse(receipt.value);
      }
      if (recover || receipt.state !== 'absent') throw Error('UNKNOWN_OUTCOME');
      return send(transport.commands(key));
    }
    return {
      issueInvite(room, id, actor, check) {
        return run('issueInvite', id, room, [room, actor], value => issued.parse(value),
          c => c.issueInvite(room, id, actor, check));
      },
      shareInvite(room, token, actor, check, id) {
        return run('shareInvite', id, room, [room, actor, token], value => text.parse(value),
          c => c.shareInvite(room, token, actor, check, id));
      },
      accept(target, id, check, options) {
        return run('accept', id, undefined, options ? [target, options] : target, value => accepted.parse(value),
          c => c.accept(target, id, check, options));
      },
      revoke(room, token, id, actor, check) {
        return run('revoke', id, room, [room, actor, token], value => z.object({ revoked: z.literal(true) }).parse(value),
          c => c.revoke(room, token, id, actor, check));
      },
      react(input, id, check) {
        return run('react', id, input.groupId, input, () => undefined, c => c.react(input, id, check));
      },
      manage(input, id, check, effects) {
        const room = input.action.type === 'withdrawJoinRequest' ? undefined : input.groupId;
        return run('manage', id, room, input, value => managed.parse(value), c => c.manage(input, id, check, effects));
      },
    };
  }
  return { ...bind(false), lookup: bind(true) };
}
