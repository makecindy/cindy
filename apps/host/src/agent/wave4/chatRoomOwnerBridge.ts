import { captureRoomForeground } from '../../../../desktop/src/main/host-window-adapters/m8RoomForeground.js';
import { createChatRoomOwner, type ChatRoomSession, type RoomOwnerPorts } from '../m8/chatRoomOwner.js';
import type { ChatReceiptKey, ChatReceiptTransport } from '../m8/chatInviteReceipts.js';
import type { createHostGroupChanges } from '../group-changes.js';

type Document = Parameters<RoomOwnerPorts['current']>[0];
type Capture = ReturnType<RoomOwnerPorts['capture']>;
type Window = NonNullable<ReturnType<Parameters<typeof captureRoomForeground>[1]>> & { registrationId: string };
type Session = Omit<ChatRoomSession, 'lifetime' | 'connection' | 'admission'> & {
  admission: ChatRoomSession['admission'] & { assertDeliveryCurrent?(): void };
};

interface BridgePorts {
  currentSession(): Session | null;
  groupEntry(): Pick<ReturnType<typeof createHostGroupChanges>, 'captureConnectionLifetime'> | null;
  currentWindow(id: number): Window | null;
  capture(document: Document, session: Readonly<ChatRoomSession>): Omit<Capture, 'transport' | 'foreground'>;
  receiptTransport?: ChatReceiptTransport;
}

function missingTransport(): never { throw Error('CHAT_RECEIPT_TRANSPORT_UNAVAILABLE'); }

function documentReceipts(transport: ChatReceiptTransport | undefined, scope: string): ChatReceiptTransport {
  const requireTransport = () => transport ?? missingTransport();
  const scoped = (key: Readonly<ChatReceiptKey>) => ({ ...key, principal: JSON.stringify([key.principal, scope]) });
  return {
    async lookup(key, check) {
      check();
      const original = scoped(key);
      const receipt = await requireTransport().lookup(original, check);
      check();
      if (receipt.state !== 'committed') return receipt;
      if (receipt.key.principal !== original.principal) throw Error('OPERATION_CONFLICT');
      return { ...receipt, key: { ...receipt.key, principal: key.principal } };
    },
    commands: key => requireTransport().commands(scoped(key)),
  };
}

export function createHostChatRoomOwnerBridge(ports: BridgePorts): ReturnType<typeof createChatRoomOwner> {
  return document => {
    document.assertCurrent();
    const window = ports.currentWindow(document.id);
    if (!window?.registrationId || window.document !== document || window.sender.isDestroyed()) throw Error('DOCUMENT_CHANGED');
    const { registrationId, sender } = window;
    const { revision } = document;
    const frame = sender.mainFrame;
    const scope = JSON.stringify([registrationId, document.id, revision]);
    const foreground = captureRoomForeground(document, id => ports.currentWindow(id));
    const capture = createChatRoomOwner({
      current() {
        const live = ports.currentWindow(document.id);
        if (!live || live.registrationId !== registrationId || live.document !== document || document.revision !== revision ||
          live.sender !== sender || sender.id !== document.id || sender.isDestroyed() || !frame || sender.mainFrame !== frame)
          throw Error('DOCUMENT_CHANGED');
        const session = ports.currentSession();
        const connection = ports.groupEntry()?.captureConnectionLifetime();
        if (!session || !connection) return null;
        connection.assertCurrent();
        const lease = session.admission;
        if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
        else lease.assertCurrent();
        return { ...session, connection: connection.identity, lifetime: connection.signal };
      },
      capture(doc, session) {
        const source = ports.capture(doc, session);
        return {
          ...source, foreground, transport: documentReceipts(ports.receiptTransport, scope),
          queries: ports.receiptTransport ? source.queries : {
            ...source.queries, prepareManage: missingTransport, invitation: missingTransport,
          },
          assertWritable(room) { session.admission.assertCurrent(); source.assertWritable(room); },
        };
      },
    })(document);
    const principal = JSON.stringify([capture.authority.principal, scope, Boolean(ports.receiptTransport)]);
    return { ...capture, authority: { ...capture.authority, principal } };
  };
}
