import { beforeAll, describe, expect, it } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { attachmentFailureKey } from '@/session/attachmentFailure';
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

  it('points to Agent-Net settings when the remote media peer is unavailable', () => {
    const failures = [
      new DeviceLinkError('MEDIA_FETCH_FAILED', 'AGENT_NET_MEDIA_PEER_UNAVAILABLE'),
      new Error('[MEDIA_FETCH_FAILED] AGENT_NET_MEDIA_PEER_UNAVAILABLE'),
      { code: 'AGENT_NET_MEDIA_PEER_UNAVAILABLE', message: 'unavailable' },
    ];
    for (const error of failures) {
      expect(attachmentFailureKey(error)).toBe('message.lightbox.agentNetUnavailable');
      expect(filePreviewFailureKind(error)).toBe('remoteError');
      expect(filePreviewFailureText(error)).toBe(i18n.t('message.lightbox.agentNetUnavailable'));
    }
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
