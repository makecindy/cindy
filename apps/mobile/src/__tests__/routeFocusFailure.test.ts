import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { resolveVisibleConnectionError } from '@/components/connectionBannerVisibility';
import { classifyRouteFocusFailure } from '@/session/routeFocusFailure';

const bannerShows = (error: Error) => resolveVisibleConnectionError(formatRemoteError(error), false) !== null;

describe('when locating a linked message fails', () => {
  it.each([
    ['the computer did not answer in time', '[INVOKE_TIMEOUT] invoke timed out'],
    ['the link is not connected', '[NOT_CONNECTED] link is not connected'],
    ['the computer went offline', '[DEVICE_OFFLINE] peer is offline'],
    ['the computer stopped responding', '[DEVICE_UNRESPONSIVE] device stopped responding'],
    ['the network dropped', 'Network request failed'],
  ])('treats it as unreachable when %s, because the page banner would hide it', (_case, message) => {
    const error = new Error(message);
    expect(classifyRouteFocusFailure(error)).toBe('unreachable');
    expect(bannerShows(error)).toBe(false);
  });

  it.each([
    ['permission was denied', '[PERMISSION_DENIED] not allowed'],
    ['the request was invalid', '[INVALID_PARAMS] bad client id'],
  ])('keeps the usual error display when %s, which the page banner does show', (_case, message) => {
    const error = new Error(message);
    expect(classifyRouteFocusFailure(error)).toBe('error');
    expect(bannerShows(error)).toBe(true);
  });

  it('reports a missing message as not found', () => {
    expect(classifyRouteFocusFailure(new Error('[NOT_FOUND] Message 不存在'))).toBe('notFound');
  });

  it('shows the could-not-locate notice for an unreachable computer in both the jump and the old lookup', () => {
    const screen = readFileSync('app/sessions/[sessionId].tsx', 'utf8').replace(/\r\n/g, '\n');
    const notice = "showTransientNotice(t('session.screen.locateMessageTimedOut'), SESSION_TRANSIENT_NOTICE_READ_MS);";
    expect(screen).toContain(`if (classifyRouteFocusFailure(error) === 'unreachable') {\n        ${notice}`);
    expect(screen).toContain(`} else if (failure === 'unreachable') {\n          ${notice}\n          finishLegacyRouteFocus('timeout');`);
  });
});
