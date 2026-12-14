import type { IpcMainInvokeEvent } from 'electron';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { GhostFormDialogBridge } from '../cindy-brain/ghostFormDialogBridge.js';
import type { ForgeOidcInstallConfirmBridge } from '../cindy-brain/forgeOidcInstallConfirmBridge.js';
import type { GhostModelPicker } from '../cindy-brain/ghostModelPicker.js';
import type { WindowReplyTarget } from '../cindy-brain/pluginWindowRepliesCore.js';
import { throwIpcError } from '../utils/ipcValidate.js';

interface OriginalWindow {
  callerDocument: string;
  owner: HostIpcOwnerStamp;
  assertDocumentCurrent(): void;
  assertTrustedAppRendererEvent(event: IpcMainInvokeEvent): void;
  windowReplies: WindowReplyTarget['replies'];
  picker: Pick<GhostModelPicker, 'resolve'>;
  form: Pick<GhostFormDialogBridge, 'resolve'> | null;
  forge: Pick<ForgeOidcInstallConfirmBridge, 'resolve'> | null;
}

export function capturePluginReplyWindow(event: IpcMainInvokeEvent, original: OriginalWindow) {
  const { sender, senderFrame: frame } = event;
  const senderId = sender.id;
  const { callerDocument, picker, form, forge, windowReplies } = original;
  const owner = { ...original.owner };
  const assertCurrent = () => {
    original.assertDocumentCurrent();
    if (!callerDocument || original.callerDocument !== callerDocument || !frame || frame.detached ||
        sender.isDestroyed() || sender.id !== senderId || event.sender !== sender ||
        event.senderFrame !== frame || sender.mainFrame !== frame || frame.parent !== null)
      throwIpcError('PERMISSION_DENIED', 'Original plugin window is unavailable');
    original.assertTrustedAppRendererEvent(event);
  };
  assertCurrent();
  const target: WindowReplyTarget = {
    document: frame,
    replies: windowReplies,
    picker: (id, route, options) => picker.resolve(senderId, id, route, options),
    form: (id, answer) => form?.resolve(senderId, id, answer) ?? false,
    forge: (id, confirmed) => forge?.resolve(id, confirmed) ?? false,
  };
  return { callerDocument, owner, assertCurrent, target };
}
