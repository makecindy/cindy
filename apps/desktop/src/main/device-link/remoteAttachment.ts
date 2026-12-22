import { downloadToFile } from './mediaTransfer.desktop';
import { copyPeerAttachment } from './peerAttachmentStore';

import { createRemoteAttachmentCore } from './remoteAttachmentCore.js';

export { type RemoteAttachment, isRemoteAttachmentRef, parseRemoteAttachmentRef } from './remoteAttachmentCore.js';
const materializeRemoteAttachmentCore = createRemoteAttachmentCore({
  copyPeerAttachment: (ref, destination, peerDeviceId) => copyPeerAttachment(ref, destination, peerDeviceId),
  downloadToFile: (...args) => downloadToFile(...args),
});

export const materializeRemoteAttachment: (
  ref: import('./remoteAttachmentCore.js').RemoteAttachment, destination: string,
  integrity?: import('@cindy/device-link').AttachmentIntegrity, peerDeviceId?: string,
) => Promise<void> = (ref, destination, integrity, peerDeviceId) =>
  materializeRemoteAttachmentCore(ref, destination, integrity, undefined, peerDeviceId);
