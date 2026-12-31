import { app, ipcMain } from 'electron';
import { registerRtcTraffic } from './linkTraffic.desktop';
import { DesktopCaptureWindow } from '../remote-desktop/captureWindow';
import { loadDesktopIceServers } from '../remote-desktop/iceConfig';
import { resolveAuthorizedMedia } from './mediaFetch.desktop';
import { readDeviceLinkSettings } from './settings-store.desktop';
import { handlePeerAttachment } from './peerAttachmentStore';
import { remoteFileVersionCache } from './remoteFileVersionCache';
import { setDesktopWebmTranscoder } from './videoCompatCacheCore';
import { FILE_PEER_LOCAL } from '../../shared/filePeer';
import { FILE_PEER_CHUNK_BYTES } from '@cindy/device-link';
import { createFilePeerCore } from './filePeerCore.js';

let finishDataTraffic: ReturnType<typeof registerRtcTraffic> | undefined;
const host = new DesktopCaptureWindow(() => stopFilePeers(), 'files');
const core = createFilePeerCore({
  tempRoot: () => app.getPath('temp'),
  transport: {
    get contents() { return host.contents; },
    start: () => host.start(),
    dispose: () => host.dispose(finishDataTraffic),
    loadIceServers: (...args) => loadDesktopIceServers(...args),
  },
  resolveAuthorizedMedia: (...args) => resolveAuthorizedMedia(...args),
  readDeviceLinkSettings: (...args) => readDeviceLinkSettings(...args),
  handlePeerAttachment: (...args) => handlePeerAttachment(...args),
  remoteFileVersionCache: (...args) => remoteFileVersionCache(...args),
});
export const {
  setFilePeerStreamTransport,
  stopFilePeers,
  stopFilePeerStreams,
  requestFilePeer,
  tryPeerFile,
  copyReceivedFile,
  tryPeerFileRange,
  tryUploadPeerAttachment,
  releaseUploadedPeerAttachment,
  taskCopyPeerPartLimit,
  tryPeerInvoke,
  __filePeerTesting
} = core;
const { serveRpc, stopConnection, reply, readSource, writeSink, transcodeWebmViaFilePeerHost } = core.ipc;

export function registerFilePeerIpc(): () => void {
  setDesktopWebmTranscoder(transcodeWebmViaFilePeerHost);
  ipcMain.handle(FILE_PEER_LOCAL.INVOKE, async (e, id: unknown, text: unknown, body: unknown) => {
    host.assertSender(e);
    return serveRpc(id, text, body, () => host.assertSender(e));
  });
  finishDataTraffic = registerRtcTraffic(host, FILE_PEER_LOCAL);
  ipcMain.handle(FILE_PEER_LOCAL.CLOSED, (e, id: unknown, reason: unknown) => {
    if (host.retiringSender(e)) return;
    host.assertSender(e);
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('FILE_PEER_CLOSED');
    stopConnection(id, reason === 'failed' || reason === 'closed' || reason === 'disconnect-timeout'
      ? `transport-${reason}` : 'transport-closed');
  });
  ipcMain.handle(FILE_PEER_LOCAL.REPLY, (e, id: unknown, ok: unknown, value: unknown) => {
    if (host.retiringSender(e)) return;
    host.assertSender(e);
    reply(id, ok, value);
  });
  ipcMain.handle(
    FILE_PEER_LOCAL.READ,
    async (e, connection: unknown, ticket: unknown, offset: unknown, requestedBytes: unknown = FILE_PEER_CHUNK_BYTES) => {
      host.assertSender(e);
      return readSource(connection, ticket, offset, requestedBytes, () => host.assertSender(e));
    },
  );
  ipcMain.handle(
    FILE_PEER_LOCAL.WRITE,
    async (e, id: unknown, offset: unknown, base64: unknown) => {
      host.assertSender(e);
      return writeSink(id, offset, base64, () => host.assertSender(e));
    },
  );
  return () => stopFilePeers();
}
