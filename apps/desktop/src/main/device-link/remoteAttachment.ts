import { downloadToFile } from './mediaTransfer.desktop';
import { copyPeerAttachment } from './peerAttachmentStore';

import { createRemoteAttachmentCore } from './remoteAttachmentCore.js';

export { type RemoteAttachment, isRemoteAttachmentRef, parseRemoteAttachmentRef } from './remoteAttachmentCore.js';
export const materializeRemoteAttachment: (
  ref: import('./remoteAttachmentCore.js').RemoteAttachment, destination: string, integrity?: import('@cindy/device-link').AttachmentIntegrity,
) => Promise<void> = createRemoteAttachmentCore({
  copyPeerAttachment: (ref, destination) => copyPeerAttachment(ref, destination),
  downloadToFile: (...args) => downloadToFile(...args),
});
