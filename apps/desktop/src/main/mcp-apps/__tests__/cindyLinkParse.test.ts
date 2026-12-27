import { expect, it } from 'vitest';
import { buildSettingsNavigationUrl } from '@cindy/maker-shared/settings-navigation';
import { parseMcpAppCindyLink } from '../cindyLinkParse.js';

it.each([
  ['cindy://session/task-1', { type: 'session', id: 'task-1' }],
  ['cindy://session/task%201?message=m-1&device=dev-1', { type: 'session', id: 'task 1', messageClientId: 'm-1', deviceId: 'dev-1' }],
])('reads %s without the desktop link handler', (url, target) => {
  expect(parseMcpAppCindyLink(url)?.target).toMatchObject(target);
});

it('reads a settings link', () => {
  const url = buildSettingsNavigationUrl({ tab: 'general', deviceId: 'device-a' });
  expect(parseMcpAppCindyLink(url)?.target.type).toBe('settings-navigation');
});

it.each(['cindy://session/', 'cindy://session/%E0%A4%A', 'cindy://ask/hello', 'https://example.com', 'cindy://plugin/install'])('refuses %s', url => {
  expect(parseMcpAppCindyLink(url)).toBeNull();
});
