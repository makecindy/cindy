import { beforeAll, describe, expect, it } from 'vitest';
import {
  attachmentFailureKey,
  isMediaTransferCancelled,
  mediaTransferFailureKey,
  readMediaTransferStage,
  withMediaTransferStage,
} from '@/session/attachmentFailure';
import { i18n } from '@/i18n';
import {
  filePreviewFailureKind,
  filePreviewFailureText,
} from '@/session/filePreviewFailure';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

describe('filePreviewFailure', () => {
  it('describes a missing file without assuming it is an image', () => {
    const error = new Error('[MEDIA_FETCH_FAILED] [MEDIA_SOURCE_MISSING] Media source is missing on this Host');
    expect(filePreviewFailureKind(error)).toBe('sourceMissing');
    const text = filePreviewFailureText(error);
    expect(text).toBe(i18n.t('files.presentation.preview.failure.notFound'));
    expect(text).not.toContain('MEDIA_SOURCE_MISSING');
    expect(text).not.toContain('MEDIA_FETCH_FAILED');
  });

  it('recognizes the source-missing marker through the transport wrapper as well', () => {
    expect(filePreviewFailureKind(new Error('[MEDIA_SOURCE_MISSING] missing'))).toBe('sourceMissing');
    expect(filePreviewFailureKind({ code: 'MEDIA_SOURCE_MISSING' })).toBe('sourceMissing');
  });

  it('tells an offline computer apart from a missing file', () => {
    expect(filePreviewFailureKind(new Error('[NOT_CONNECTED] relay closed'))).toBe('deviceOffline');
    expect(filePreviewFailureText(new Error('[NOT_CONNECTED] relay closed')))
      .toBe(i18n.t('message.lightbox.deviceOffline'));
  });

  it('localizes other remote failures without leaking the internal code', () => {
    const text = filePreviewFailureText(new Error('[ACCESS_REVOKED] revoked'));
    expect(text).toBe(i18n.t('deviceLink.remoteError.accessRevoked'));
    expect(text).not.toContain('ACCESS_REVOKED');
  });

  it('keeps local copy untouched when the failure carries no remote code', () => {
    expect(filePreviewFailureKind('下载失败')).toBe('plain');
    expect(filePreviewFailureText('下载失败')).toBe('下载失败');
  });
});

it.each([
  ['MEDIA_SOURCE_MISSING', 'files.presentation.preview.failure.notFound'],
  ['ENOENT', 'files.presentation.preview.failure.notFound'],
  ['DEVICE_OFFLINE', 'message.lightbox.deviceOffline'],
  ['PERMISSION_DENIED', 'files.presentation.preview.failure.forbidden'],
  ['OTHER', 'deviceLink.remoteError.mediaFetchFailed'],
])('shows a localized attachment failure without raw diagnostics for %s', (code, key) => {
  expect(attachmentFailureKey(Object.assign(new Error('internal path'), { code }))).toBe(key);
  expect(i18n.exists(key)).toBe(true);
});

describe('mediaTransferFailureKey', () => {
  it.each([
    ['prepare', 'files.preview.prepareFailed'],
    ['upload', 'files.preview.uploadFailed'],
    ['download', 'files.preview.downloadStageFailed'],
  ] as const)('maps %s stage errors to a distinct localized key', (stage, key) => {
    const original = new Error('transient error');
    const tagged = withMediaTransferStage(original, stage);
    expect(tagged).toBe(original);
    expect(readMediaTransferStage(tagged)).toBe(stage);
    expect(mediaTransferFailureKey(tagged, 'files.preview.downloadFailed')).toBe(key);
    expect(i18n.exists(key)).toBe(true);
  });

  it('infers upload and download stages from existing error codes without clobbering specific notices', () => {
    expect(readMediaTransferStage(new Error('FILE_EXPORT_TIMEOUT'))).toBe('upload');
    expect(mediaTransferFailureKey(new Error('FILE_EXPORT_TIMEOUT'))).toBe('files.preview.uploadFailed');
    expect(mediaTransferFailureKey(new Error('FILE_EXPORT_FAILED'))).toBe('files.preview.uploadFailed');
    expect(mediaTransferFailureKey(new Error('DOWNLOAD_FAILED'))).toBe('files.preview.downloadStageFailed');
    expect(mediaTransferFailureKey(new Error('PREVIEW_DOWNLOAD_FAILED'))).toBe('files.preview.downloadStageFailed');
    expect(mediaTransferFailureKey(new Error('STREAMING_MANIFEST_NOT_DOWNLOADABLE'))).toBe('files.preview.streamingNotDownloadable');
    expect(i18n.exists('files.preview.streamingNotDownloadable')).toBe(true);
    expect(mediaTransferFailureKey(withMediaTransferStage(new Error('NOT_CONNECTED'), 'upload')))
      .toBe('message.lightbox.deviceOffline');
    expect(mediaTransferFailureKey(withMediaTransferStage(new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE'), 'prepare')))
      .toBe('message.lightbox.agentNetUnavailable');
    expect(mediaTransferFailureKey(withMediaTransferStage(new Error('MEDIA_SOURCE_MISSING'), 'prepare')))
      .toBe('files.presentation.preview.failure.notFound');
    expect(mediaTransferFailureKey(withMediaTransferStage(new Error('PERMISSION_DENIED'), 'upload')))
      .toBe('files.presentation.preview.failure.forbidden');
    expect(mediaTransferFailureKey(withMediaTransferStage(new Error('ACCESS_REVOKED'), 'upload')))
      .toBe('deviceLink.remoteError.accessRevoked');
  });

  it('keeps cancellation semantics intact and never tags cancelled errors with a failure stage', () => {
    for (const code of ['FILE_PEER_CANCELLED', 'DOWNLOAD_CANCELLED', 'ABORTED', 'PREVIEW_CANCELLED']) {
      const error = new Error(code);
      expect(isMediaTransferCancelled(error)).toBe(true);
      expect(withMediaTransferStage(error, 'upload')).toBe(error);
      expect(readMediaTransferStage(error)).toBeUndefined();
    }
    const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
    expect(isMediaTransferCancelled(abortError)).toBe(true);
    expect(isMediaTransferCancelled(new Error('INVOKE_TIMEOUT'))).toBe(false);
  });
});
