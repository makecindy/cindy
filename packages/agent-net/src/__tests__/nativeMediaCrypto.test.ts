import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MEDIA_ENCRYPTED_HEADER_BYTES as HEADER, MEDIA_PLAINTEXT_CHUNK_BYTES as BLOCK } from '@cindy/agent-net-protocol';
import { uploadNativeMedia, type NativeMediaApi } from '../nativeMedia.js';
import type { NativeEnginePort } from '../nativeTransport.js';
import { PortableAgentNetClient } from '../portableClient.js';
import { fromBase64Url, toBase64Url, utf8 } from '../portableBytes.js';

const HEADER_BYTES = new Uint8Array(HEADER).fill(7);
const HEADER_SHA256 = createHash('sha256').update(HEADER_BYTES).digest('hex');
const MEDIA_ID = '11111111-2222-4333-8444-555555555555';

function makeApi(chunkBytes = 4 * 1024 * 1024): { api: NativeMediaApi; uploads: Array<{ offset: number; length: number }> } {
  const uploads: Array<{ offset: number; length: number }> = [];
  let received = 0;
  const api: NativeMediaApi = {
    request: vi.fn(async () => ({}) as never),
    createMedia: vi.fn(async () => ({ id: MEDIA_ID, chunkBytes })),
    putMediaChunk: vi.fn(async (_id, offset, bytes) => {
      uploads.push({ offset, length: bytes.length });
      received += bytes.length;
      return { received, complete: false };
    }),
    withMediaResponse: vi.fn(async () => { throw new Error('unused'); }),
  };
  return { api, uploads };
}

function makeFakeCipher(plain: Uint8Array): Uint8Array {
  const out = new Uint8Array(plain.length + 16);
  out.set(plain, 0);
  out.fill(0xab, plain.length);
  return out;
}

describe('uploadNativeMedia native crypto paths and fallback', () => {
  it('uses mediaEncryptFileChunk directly when fileUri and native method are available', async () => {
    const size = BLOCK + 128;
    const source = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) source[i] = i & 0xff;
    const expectedSha = createHash('sha256').update(source).digest('hex');
    const encryptedSize = HEADER + size + 2 * 16;
    const { api } = makeApi();
    const read = vi.fn(async () => { throw new Error('JS read must not run when mediaEncryptFileChunk is active'); });
    const command = vi.fn(async (input: Record<string, unknown>) => {
      if (input.op === 'mediaCreateUpload') {
        return { id: 9, header: toBase64Url(HEADER_BYTES), size, encryptedSize, headerSha256: HEADER_SHA256 };
      }
      if (input.op === 'mediaFinish') return { sha256: expectedSha };
      if (input.op === 'mediaClose') return null;
      throw new Error('Unexpected command op: ' + String(input.op));
    });
    const mediaEncryptFileChunk = vi.fn(async (sessionId: number, fileUri: string, offset: number, length: number) => {
      expect(sessionId).toBe(9);
      expect(fileUri).toBe('file:///cache/upload.bin');
      return makeFakeCipher(source.subarray(offset, offset + length));
    });
    const mediaEncryptBytes = vi.fn(async () => { throw new Error('bytes path should not run when file path is active'); });
    const engine: NativeEnginePort = {
      command: command as NativeEnginePort['command'],
      mediaEncryptFileChunk,
      mediaEncryptBytes,
      destroy: async () => {},
    };

    const result = await uploadNativeMedia(api, engine, 'peer-1', 'key-1', size, read, {
      fileUri: 'file:///cache/upload.bin',
    });

    expect(result).toEqual({ id: MEDIA_ID, sha256: expectedSha, headerSha256: HEADER_SHA256 });
    expect(read).not.toHaveBeenCalled();
    expect(mediaEncryptBytes).not.toHaveBeenCalled();
    expect(mediaEncryptFileChunk).toHaveBeenCalledTimes(2);
    expect(mediaEncryptFileChunk).toHaveBeenNthCalledWith(1, 9, 'file:///cache/upload.bin', 0, BLOCK);
    expect(mediaEncryptFileChunk).toHaveBeenNthCalledWith(2, 9, 'file:///cache/upload.bin', BLOCK, 128);
  });

  it('uses mediaEncryptBytes when fileUri is absent and skips base64 command', async () => {
    const source = new Uint8Array(2048).fill(0x33);
    const expectedSha = createHash('sha256').update(source).digest('hex');
    const encryptedSize = HEADER + source.length + 16;
    const { api } = makeApi();
    const read = vi.fn(async (offset: number, length: number) => source.subarray(offset, offset + length));
    const command = vi.fn(async (input: Record<string, unknown>) => {
      if (input.op === 'mediaCreateUpload') {
        return { id: 4, header: toBase64Url(HEADER_BYTES), size: source.length, encryptedSize, headerSha256: HEADER_SHA256 };
      }
      if (input.op === 'mediaFinish') return { sha256: expectedSha };
      if (input.op === 'mediaClose') return null;
      throw new Error('Unexpected command op: ' + String(input.op));
    });
    const mediaEncryptBytes = vi.fn(async (sessionId: number, plain: Uint8Array) => {
      expect(sessionId).toBe(4);
      return makeFakeCipher(plain);
    });
    const engine: NativeEnginePort = {
      command: command as NativeEnginePort['command'],
      mediaEncryptBytes,
      destroy: async () => {},
    };

    const result = await uploadNativeMedia(api, engine, 'peer-1', 'key-1', source.length, read);

    expect(result.sha256).toBe(expectedSha);
    expect(read).toHaveBeenCalledExactlyOnceWith(0, source.length);
    expect(mediaEncryptBytes).toHaveBeenCalledOnce();
  });

  it('falls back to base64 mediaEncrypt command on older native binaries', async () => {
    const source = new Uint8Array(1024).fill(0x55);
    const expectedSha = createHash('sha256').update(source).digest('hex');
    const encryptedSize = HEADER + source.length + 16;
    const { api } = makeApi();
    const read = vi.fn(async (offset: number, length: number) => source.subarray(offset, offset + length));
    const command = vi.fn(async (input: Record<string, unknown>) => {
      if (input.op === 'mediaCreateUpload') {
        return { id: 7, header: toBase64Url(HEADER_BYTES), size: source.length, encryptedSize, headerSha256: HEADER_SHA256 };
      }
      if (input.op === 'mediaEncrypt') {
        const plain = fromBase64Url(String(input.data));
        return toBase64Url(makeFakeCipher(plain));
      }
      if (input.op === 'mediaFinish') return { sha256: expectedSha };
      if (input.op === 'mediaClose') return null;
      throw new Error('Unexpected command op: ' + String(input.op));
    });
    const engine: NativeEnginePort = {
      command: command as NativeEnginePort['command'],
      destroy: async () => {},
    };

    const result = await uploadNativeMedia(api, engine, 'peer-1', 'key-1', source.length, read, {
      fileUri: 'file:///cache/upload.bin',
    });

    expect(result.sha256).toBe(expectedSha);
    expect(read).toHaveBeenCalledOnce();
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ op: 'mediaEncrypt', id: 7 }));
  });
});

describe('PortableAgentNetClient async hash support', () => {
  it('awaits async sha256 once per relay media chunk and awaits async md5 for direct upload', async () => {
    const chunk = new Uint8Array(8192).fill(0x2a);
    const expectedSha = toBase64Url(createHash('sha256').update(chunk).digest());
    const expectedMd5Bytes = new Uint8Array(createHash('md5').update(chunk).digest());
    const expectedMd5B64 = Buffer.from(expectedMd5Bytes).toString('base64');

    const sha256Calls: number[] = [];
    const md5Calls: number[] = [];
    let observedRelayHeaderSha: string | null = null;
    let observedUploadMd5: string | null = null;

    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/media')) {
        return new Response(JSON.stringify({ id: MEDIA_ID, chunkBytes: 1024 * 1024, transfer: 'direct-v1' }), { status: 200 });
      }
      if (url.endsWith('/upload')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { md5?: string };
        observedUploadMd5 = parsed.md5 ?? null;
        return new Response(JSON.stringify({
          request: {
            url: 'https://oss.example.test/part-1',
            method: 'PUT',
            headers: { 'content-md5': expectedMd5B64 },
            expiresAt: Date.now() + 60_000,
          },
        }), { status: 200 });
      }
      if (url === 'https://oss.example.test/part-1') {
        return new Response('', { status: 200 });
      }
      if (url.endsWith('/commit')) {
        return new Response(JSON.stringify({ received: chunk.length, complete: true }), { status: 200 });
      }
      if (url.includes('?offset=0')) {
        const headers = new Headers(init?.headers);
        observedRelayHeaderSha = headers.get('x-agent-net-content-sha256');
        return new Response(JSON.stringify({ received: chunk.length, complete: true }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const signer = {
      identity: { deviceId: 'dev-1', signingKey: 'sig-key', transportKey: 'tx-key' },
      random: async () => toBase64Url(new Uint8Array(24).fill(9)),
      sign: async () => toBase64Url(new Uint8Array(64).fill(3)),
    };
    const certificate = {
      version: 2,
      networkId: 'account:test',
      subject: 'user-1',
      deviceId: 'dev-1',
      name: 'phone',
      signingKey: 'sig-key',
      transportKey: 'tx-key',
      issuedAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
      signature: 'cert-sig',
    };

    const api = new PortableAgentNetClient('https://relay.example.test', signer, certificate as never, 'root-key', {
      assertCurrent: () => {},
      verifyCertificate: ((_r: string, _c: unknown) => true) as never,
      createWebSocket: () => { throw new Error('unused'); },
      fetch: fakeFetch as unknown as typeof fetch,
      sha256: async (data) => {
        sha256Calls.push(data.byteLength);
        return toBase64Url(createHash('sha256').update(data).digest());
      },
      md5: async (data) => {
        md5Calls.push(data.byteLength);
        return new Uint8Array(createHash('md5').update(data).digest());
      },
    });

    await api.createMedia('peer-1', chunk.length);
    await api.putMediaChunk(MEDIA_ID, 0, chunk);
    expect(md5Calls).toEqual([chunk.length]);
    expect(observedUploadMd5).toBe(expectedMd5B64);

    sha256Calls.length = 0;
    await api.putMediaChunk('22222222-2222-4333-8444-555555555555', 0, chunk);
    expect(observedRelayHeaderSha).toBe(expectedSha);
    expect(sha256Calls).toEqual([chunk.length]);
    expect(utf8('ok').byteLength).toBe(2);
  });
});
