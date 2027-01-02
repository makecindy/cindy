import { describe, expect, it, vi } from 'vitest';
import { createChatServerUpload } from '@/chat/chatServerUpload';
import type { ChatUploadPendingTransfer } from '@/chat/chatServerUpload';
import { configureNativeBackgroundUploadRuntime } from '@/session/nativeBackgroundUpload';

const room = '00000000-0000-4000-8000-000000000001';
const media = '00000000-0000-4000-8000-000000000002';
const file = { name: 'report.pdf', size: 42, mimeType: 'application/pdf' };
function fixture() {
  let current = true;
  const request = vi.fn().mockResolvedValue({ id: media, uploadUrl: 'https://upload.example.invalid/signed' });
  const put = vi.fn<Parameters<typeof createChatServerUpload>[0]['put']>(async () => {});
  const upload = createChatServerUpload({ request, put, current: () => current, operationId: () => 'upload-operation' });
  return { request, put, upload, invalidate: () => { current = false; } };
}

describe('mobile direct private media upload', () => {
  it.each(['application/pdf', 'image/jpeg'])('prepares, uploads and seals %s without exposing the signed URL in the draft', async mimeType => {
    const f = fixture();
    const result = await f.upload(room, { ...file, mimeType }, 'file:///picked');
    expect(f.request.mock.calls).toEqual([
      [`/conversations/${room}/media`, 'POST', { operationId: 'media:upload-operation', name: file.name, type: mimeType, size: 42 }],
      [`/conversations/${room}/media/${media}/complete`, 'POST', { operationId: `seal:${media}` }],
    ]);
    expect(f.put).toHaveBeenCalledWith('https://upload.example.invalid/signed', 'file:///picked', mimeType, undefined, undefined, expect.any(Function),
      { sizeBytes: file.size, onProgress: undefined, restartProgress: undefined });
    expect(result).toMatchObject({ id: media, name: file.name, path: '', ext: '.pdf', category: mimeType.startsWith('image/') ? 'image' : 'file' });
    expect(JSON.stringify(result)).not.toContain('https:');
  });
  it('accepts exactly 100 MiB and passes the same cancellation signal through all three stages', async () => {
    const f = fixture();
    const { signal } = new AbortController();
    await f.upload(room, { ...file, size: 100 * 1024 ** 2 }, 'file:///picked', signal);
    expect(f.request.mock.calls[0]?.[4]).toBe(signal);
    expect(f.put.mock.calls[0]?.[3]).toBe(signal);
    expect(f.request.mock.calls[1]?.[4]).toBe(signal);
  });
  it('does not seal or send after a failed PUT', async () => {
    const f = fixture(); f.put.mockRejectedValue(new Error('NETWORK'));
    await expect(f.upload(room, file, 'file:///picked')).rejects.toThrow('NETWORK');
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('retries only seal when a completed PUT is recovered (%s)', async beginWithReceipt => {
    const f = fixture();
    const transfer = { transferId: 'receipt-1', kind: 'chat', mediaId: media, roomId: room, mimeType: file.mimeType } as const;
    const acknowledgeUpload = vi.fn(async () => {});
    let pending: ChatUploadPendingTransfer | undefined = beginWithReceipt ? transfer : undefined;
    configureNativeBackgroundUploadRuntime({
      platform: 'ios',
      native: {
        startUpload: vi.fn(),
        getUploadResult: async transferId => ({ state: 'completed', transferId, status: 200 }),
        acknowledgeUpload,
      },
    });
    try {
      f.put.mockImplementation(async (_url, _uri, _type, _signal, onTransferAttempt) => {
        await onTransferAttempt?.(transfer.transferId);
      });
      const seal = vi.fn().mockRejectedValueOnce(new Error('SERVICE_UNAVAILABLE')).mockResolvedValue(undefined);
      f.request.mockImplementation(async path => path.endsWith('/complete')
        ? seal()
        : { id: media, uploadUrl: 'https://upload.example.invalid/signed' });
      const upload = () => f.upload(room, file, 'file:///picked', undefined, {
        pendingTransfer: pending,
        onPendingTransfer: next => { pending = next ?? undefined; },
      });
      await expect(upload()).rejects.toThrow('SERVICE_UNAVAILABLE');
      expect(pending).toEqual(transfer);
      await expect(upload()).resolves.toMatchObject({ id: media });
      expect(f.put).toHaveBeenCalledTimes(beginWithReceipt ? 0 : 1);
      expect(seal).toHaveBeenCalledTimes(2);
      expect(acknowledgeUpload).not.toHaveBeenCalled();
    } finally {
      configureNativeBackgroundUploadRuntime({ platform: 'unknown', native: null });
    }
  });
  it.each(['prepare', 'put', 'complete'])('rejects a late result after owner changes during %s', async stage => {
    const f = fixture();
    if (stage === 'put') f.put.mockImplementation(async () => { f.invalidate(); });
    else f.request.mockImplementation(async path => {
      if ((stage === 'prepare' && path.endsWith('/media')) || path.endsWith('/complete')) f.invalidate();
      return { id: media, uploadUrl: 'https://upload.example.invalid/signed' };
    });
    await expect(f.upload(room, file, 'file:///picked')).rejects.toThrow('OWNER_CHANGED');
    expect(f.request).toHaveBeenCalledTimes(stage === 'complete' ? 2 : 1);
    if (stage === 'prepare') expect(f.put).not.toHaveBeenCalled();
  });
  it('does not seal an upload cancelled while PUT is completing', async () => {
    const f = fixture(); const controller = new AbortController();
    f.put.mockImplementation(async () => { controller.abort(); });
    await expect(f.upload(room, file, 'file:///picked', controller.signal)).rejects.toThrow('UPLOAD_CANCELLED');
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it.each(['file:///private/file', 'http://upload.example.invalid/file', 'https://user:secret@upload.example.invalid/file'])('rejects an unsafe signed target %s', async uploadUrl => {
    const f = fixture(); f.request.mockResolvedValue({ id: media, uploadUrl });
    await expect(f.upload(room, file, 'file:///picked')).rejects.toThrow('INVALID_CHAT_URL');
    expect(f.put).not.toHaveBeenCalled();
  });
  it.each([0, -1, Number.NaN, 100 * 1024 * 1024 + 1])('rejects invalid or oversized bytes before prepare: %s', async size => {
    const f = fixture();
    await expect(f.upload(room, { ...file, size }, 'file:///picked')).rejects.toThrow(size > 0 ? 'ATTACHMENT_TOO_LARGE' : 'ATTACHMENT_UNAVAILABLE');
    expect(f.request).not.toHaveBeenCalled();
  });
  it('propagates revoked membership without uploading bytes', async () => {
    const f = fixture(); f.request.mockRejectedValue(Object.assign(new Error('NOT_MEMBER'), { status: 403 }));
    await expect(f.upload(room, file, 'file:///picked')).rejects.toMatchObject({ status: 403 });
    expect(f.put).not.toHaveBeenCalled();
  });
});
