import { expect, it } from 'vitest';
import { buildSettingsNavigationUrl } from '@cindy/maker-shared/settings-navigation';
import { parseMcpAppCindyLink } from '../cindyLinkParse.js';

it.each([
  ['cindy://session/task-1', { type: 'session', id: 'task-1' }, 'cindy://session/task-1'],
  ['cindy://session/task%201?message=m-1&device=dev-1', { type: 'session', id: 'task 1', messageClientId: 'm-1', deviceId: 'dev-1' }, 'cindy://session/task%201?message=m-1&device=dev-1'],
  ['cindycn://session/task-9?device=mac-1&message=m-2', { type: 'session', id: 'task-9', messageClientId: 'm-2', deviceId: 'mac-1' }, 'cindy://session/task-9?message=m-2&device=mac-1'],
  ['CindyDev://session/task-9?deviceId=mac-1&focusClientId=m-2', { type: 'session', id: 'task-9', messageClientId: 'm-2', deviceId: 'mac-1' }, 'cindy://session/task-9?message=m-2&device=mac-1'],
])('reads %s without the desktop link handler', (url, target, canonicalUrl) => {
  expect(parseMcpAppCindyLink(url)).toEqual({ target, url: canonicalUrl });
});

it('reads a settings link across regional schemes', () => {
  const url = buildSettingsNavigationUrl({ tab: 'general', deviceId: 'device-a' });
  expect(parseMcpAppCindyLink(url)?.target.type).toBe('settings-navigation');
  expect(parseMcpAppCindyLink(url.replace(/^cindy:/, 'CindyCN:'))).toEqual({
    target: { type: 'settings-navigation', target: { tab: 'general', deviceId: 'device-a' } },
    url,
  });
});

it.each(['cindy://session/', 'cindy://session/%E0%A4%A', 'cindy://ask/hello', 'https://example.com', 'cindy://plugin/install'])('refuses %s', url => {
  expect(parseMcpAppCindyLink(url)).toBeNull();
});
