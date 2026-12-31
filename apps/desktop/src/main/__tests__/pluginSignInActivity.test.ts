import { expect, it } from 'vitest';
import { duringPluginSignIn, pluginSignInActive } from '../pluginSignInActivity.js';

it('stays active until every sign-in has ended', async () => {
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const first = duringPluginSignIn(() => new Promise<void>((resolve) => { finish = resolve; }));
  const second = duringPluginSignIn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
  expect(pluginSignInActive()).toBe(true);
  finish();
  await first;
  expect(pluginSignInActive()).toBe(true);
  fail(new Error('cancelled'));
  await expect(second).rejects.toThrow('cancelled');
  expect(pluginSignInActive()).toBe(false);
});
