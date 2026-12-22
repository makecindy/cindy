import { createFilePeerRuntime, FILE_PEER_WRITE_BATCH_BYTES } from '@cindy/device-link';
import type { FilePeerHostApi } from '../shared/filePeer';
import { createRtcTrafficObserver } from './rtcTraffic';
import { transcodeWebmBytesToMp4 } from './webmTranscode';

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
    const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + 0x8000));
    let chunk = '';
    for (let i = 0; i < slice.length; i += 1) chunk += String.fromCharCode(slice[i]);
    parts.push(chunk);
  }
  return btoa(parts.join(''));
}

async function runTranscodeWebm(
  api: FilePeerHostApi,
  connection: string,
  ticket: string,
  size: number,
  sink: string,
): Promise<void> {
  const input = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    const base64 = await api.read(connection, ticket, offset, Math.min(FILE_PEER_WRITE_BATCH_BYTES, size - offset));
    if (!base64) throw new Error('TRANSCODE_READ_EOF');
    const chunk = decodeBase64(base64);
    if (!chunk.byteLength || offset + chunk.byteLength > size) throw new Error('TRANSCODE_READ_SIZE');
    input.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const mp4 = await transcodeWebmBytesToMp4(input);
  let writeOffset = 0;
  while (writeOffset < mp4.byteLength) {
    const slice = mp4.subarray(writeOffset, Math.min(mp4.byteLength, writeOffset + FILE_PEER_WRITE_BATCH_BYTES));
    await api.write(sink, writeOffset, encodeBase64(slice));
    writeOffset += slice.byteLength;
  }
}

export function startFilePeerHost(api: FilePeerHostApi) {
  const traffic = createRtcTrafficObserver(api.traffic);
  let finishing = false;
  const runtime = createFilePeerRuntime({ ...api, writeBatch: api.write, readBatch: api.read,
    observePeerConnection: traffic.observe,
    closed: (connection, reason) => { if (!finishing) void api.closed(connection, reason).catch(() => {}); },
  });
  const off = api.onCommand((id, c) => {
    void (async () => {
      try {
        let result: string | undefined;
        switch (c.action) {
          case 'offer':
            result = await runtime.offer(c.connection, c.servers, c.streaming);
            break;
          case 'stats':
            result = await runtime.stats(c.connection);
            break;
          case 'invoke':
            result = await runtime.invoke(c.connection, c.payload, c.timeoutMs, c.body);
            break;
          case 'accept':
            result = await runtime.accept(c.connection, c.servers, c.sdp);
            break;
          case 'answer':
            await runtime.answer(c.connection, c.sdp);
            break;
          case 'receive':
            await runtime.receive(c.connection, c.ticket, c.size, c.sink);
            break;
          case 'transcode-webm':
            await runTranscodeWebm(api, c.connection, c.ticket, c.size, c.sink);
            break;
          case 'close':
            runtime.close(c.connection);
            break;
        }
        await api.reply(id, true, result);
      } catch {
        await api.reply(id, false);
      }
    })();
  });
  api.onFinishTraffic(() => {
    finishing = true;
    off();
    return traffic.finish(runtime.dispose);
  });
  void api.register();
  return () => {
    off();
    runtime.dispose();
  };
}
