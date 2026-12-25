import { describe, expect, it } from 'vitest';
import { FileServiceRpcError } from '@cindy/remote-file-service';
import { remoteWriteRefusal } from '../deviceOpCore.js';

describe('remoteWriteRefusal', () => {
  it.each([
    'FILE_TARGET_CHANGED: file target changed; reopen the file before saving',
    'FILE_NOT_UTF8: not saved, only UTF-8 text files can be edited: a.md',
  ])('returns the refusal code for "%s"', (message) => {
    expect(remoteWriteRefusal(new FileServiceRpcError('OPERATION_FAILED', message))).toBe(message.split(':')[0]);
  });

  it('returns null for another error code', () => {
    expect(remoteWriteRefusal(new FileServiceRpcError('PERMISSION_DENIED', 'FILE_NOT_UTF8: denied'))).toBeNull();
    expect(remoteWriteRefusal(new FileServiceRpcError('NOT_FOUND', 'FILE_TARGET_CHANGED: missing'))).toBeNull();
  });

  it('returns null when the message prefix does not match', () => {
    expect(remoteWriteRefusal(new FileServiceRpcError('OPERATION_FAILED', 'FILE_NOT_UTF8 rejected'))).toBeNull();
    expect(remoteWriteRefusal(new FileServiceRpcError('OPERATION_FAILED', 'write failed: FILE_NOT_UTF8: a.md'))).toBeNull();
    expect(remoteWriteRefusal(new FileServiceRpcError('OPERATION_FAILED', ''))).toBeNull();
  });

  it('returns null for errors that are not FileServiceRpcError', () => {
    expect(remoteWriteRefusal(new Error('FILE_NOT_UTF8: plain error'))).toBeNull();
    expect(remoteWriteRefusal({ code: 'OPERATION_FAILED', message: 'FILE_TARGET_CHANGED: lookalike' })).toBeNull();
    expect(remoteWriteRefusal(null)).toBeNull();
    expect(remoteWriteRefusal(undefined)).toBeNull();
  });
});
