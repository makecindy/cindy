import { expect, it, vi } from 'vitest';
import { createCloudLoginDocumentCore, type CloudLoginDocumentPorts } from '../cloudLoginDocumentCore.js';
import type { CloudClientHttp } from '../transport.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function documentSlot(id: number) {
  let revision = 1;
  return {
    navigate() { revision++; },
    capture() {
      const original = revision;
      return { id, revision, assertCurrent() {
        if (revision !== original) throw new Error('DOCUMENT_CHANGED');
      } };
    },
  };
}

function setup() {
  const opener = documentSlot(4), window = documentSlot(7);
  const deviceId = 'cloud-device-example';
  const target = { deviceId, name: 'Sample', ordinal: 1, loginRequired: true };
  const row = {
    instanceId: 'instance', deviceId, customLabel: null, nameSequence: 1,
    status: { instanceId: 'instance', deviceId, desiredState: 'running', runtimeState: 'missing',
      image: 'local', readiness: { ready: false }, updateAvailable: false, latestReleaseTag: null,
      upgrade: { state: 'idle' }, loginRequired: true, ownership: { orgSlug: null } },
  };
  let ownerRevision = 1, writable = true;
  const candidates = vi.fn<CloudLoginDocumentPorts['candidates']>().mockResolvedValue([target]);
  const status = vi.fn(async () => ({ status: 'ready' }));
  const rows = [row];
  const request = vi.fn<CloudClientHttp['request']>(async (_identity, path, _method, _body, _signal, check) => {
    check();
    if (path.endsWith('/manage/instances')) return { instances: rows };
    if (path.endsWith('/personal/social')) return { status: 'pending', authorizeUrl:
      'https://auth.example.test/api/auth/social/apple/authorize?device_id=' + deviceId +
      '&redirect_uri=https%3A%2F%2Fauth.example.test%2Fapi%2Fauth%2Fdesktop%2Fcallback&code_challenge=fixture' };
    if (path.endsWith('/status')) return status();
    throw new Error('unexpected request');
  });
  const issued = () => Response.json({ continueUrl: '/instance-login/#attemptId=' + 'a'.repeat(24) + '&attemptSecret=' + 's'.repeat(43) });
  const attemptFetch = vi.fn<typeof fetch>(async () => issued());
  const cancel = vi.fn(async () => {});
  const completed = vi.fn(), ready = vi.fn(), hide = vi.fn(), show = vi.fn(() => window.capture());
  const core = createCloudLoginDocumentCore({
    assertOpener(doc) { if (doc.id !== 4) throw Error('UNTRUSTED_OPENER'); },
    focus: vi.fn(), candidates, completed, ready, hide, show, attemptFetch,
    captureAuthority() {
      const captured = ownerRevision;
      const check = () => { if (captured !== ownerRevision) throw new Error('OWNER_CHANGED'); };
      return { assertCurrent: check, assertWritable() { check(); if (!writable) throw new Error('HOLD'); } };
    },
    login: {
      identity: () => ({ key: 'test', generation: ownerRevision, accessToken: 'synthetic', baseUrl: 'https://core.example.test' }),
      http: { request, cancelLogin: cancel },
      loginAuth: () => ({ baseUrl: 'https://auth.example.test', client: {
        getProviders: async () => ({ region: 'cn', attribution: 'phone', phone: true, email: false, social: ['apple'] }),
        discover: async () => [], discoverSsoOrg: async () => { throw new Error('unused'); },
        requestCode: async () => {},
      } }),
      openExternal: async () => {},
    },
  });
  const open = () => core.open(opener.capture(), deviceId);
  async function start() {
    await open();
    const doc = window.capture();
    const { generation } = core.ready(doc);
    const { handle } = await core.start(doc, generation);
    const browser = () => core.dispatch(doc, generation, handle, {
      type: 'start-browser', kind: 'social', providerOrConnectionId: 'apple', label: 'Apple',
    });
    return { doc, generation, handle, browser, poll: () => core.poll(doc, generation, handle) };
  }
  return { core, candidates, completed, ready, hide, show, cancel, status, request, target, rows,
    opener, window, start, open, issued, attemptFetch, switchOwner: () => ownerRevision++, revoke: () => { writable = false; } };
}

it('discards authorization for a navigated opener with the same contents id', async () => {
  const f = setup(), delay = gate();
  f.candidates.mockImplementationOnce(async () => { await delay.wait; return [f.target]; });
  const pending = f.open();
  f.opener.navigate();
  delay.release();
  await expect(pending).rejects.toThrow('DOCUMENT_CHANGED');
  expect(f.show).toHaveBeenCalledTimes(0);
});

it('requires an unambiguous device in both enumerations and invalidates old window callbacks', async () => {
  const f = setup();
  f.candidates.mockResolvedValueOnce([f.target, { ...f.target, loginRequired: false }]);
  await expect(f.open()).rejects.toThrow('CLOUD_SETTINGS_SCOPE_CHANGED');
  expect(f.show).not.toHaveBeenCalled();
  const a = await f.start();
  f.window.navigate();
  await f.open();
  expect(() => f.core.ready(a.doc)).toThrow();
  f.core.close(a.doc, a.generation);
  const next = f.core.ready(f.window.capture());
  expect(next.generation).toBeGreaterThan(a.generation);
  f.rows.push(f.rows[0]!);
  await expect(f.core.start(f.window.capture(), next.generation)).rejects.toThrow('CLOUD_SETTINGS_INVALID_RESPONSE');
});

it('only shows the last of two concurrent opens', async () => {
  const f = setup(), delay = gate();
  f.candidates.mockImplementationOnce(async () => { await delay.wait; return [f.target]; });
  const first = f.open();
  await f.open();
  delay.release();
  await expect(first).rejects.toThrow('CLOUD_SETTINGS_SCOPE_CHANGED');
  expect(f.show).toHaveBeenCalledTimes(1);
});

it.each([true, false])('checks the original opener at completion (navigated=%s)', async navigate => {
  const f = setup(), a = await f.start(), delay = gate(), entered = gate();
  await a.poll();
  expect(f.status).not.toHaveBeenCalled();
  expect((await a.browser()).state.step).toBe('browser-redirect');
  f.status.mockImplementation(async () => { entered.release(); await delay.wait; return { status: 'ready' }; });
  const pending = a.poll();
  await entered.wait;
  expect((await a.poll()).complete).toBe(false);
  if (navigate) f.opener.navigate();
  delay.release();
  if (navigate) await expect(pending).rejects.toThrow('DOCUMENT_CHANGED');
  else expect((await pending).complete).toBe(true);
  expect(f.completed).toHaveBeenCalledTimes(navigate ? 0 : 1);
  expect(f.status).toHaveBeenCalledTimes(1);
});

it('retires an in-flight handle once and leaves its successor alive', async () => {
  const f = setup(), old = await f.start(), delay = gate(), entered = gate();
  await old.browser();
  f.status.mockImplementation(async () => { entered.release(); await delay.wait; return { status: 'ready' }; });
  const pending = old.poll();
  await entered.wait;
  f.core.end(old.doc, old.generation, old.handle);
  f.core.end(old.doc, old.generation, old.handle);
  f.core.close(old.doc, old.generation);
  f.switchOwner();
  const next = await f.start();
  delay.release();
  await expect(pending).rejects.toThrow();
  expect(f.cancel).toHaveBeenCalledTimes(1);
  expect(f.completed).toHaveBeenCalledTimes(0);
  expect((await next.poll()).handle).toBe(next.handle);
  f.revoke();
  await expect(next.browser()).rejects.toThrow();
});

it('cancels only the issued attempt when its acknowledgement arrives after the dispatch was closed', async () => {
  const f = setup(), delay = gate(), entered = gate();
  const old = await f.start();
  f.attemptFetch.mockImplementationOnce(async () => { entered.release(); await delay.wait; return f.issued(); });
  const pending = old.browser();
  await entered.wait;
  await f.core.end(old.doc, old.generation, old.handle);
  f.core.close(old.doc, old.generation);
  const next = await f.start();
  delay.release();
  await expect(pending).rejects.toThrow();
  expect(f.cancel).toHaveBeenCalledTimes(1);
  expect((await next.poll()).handle).toBe(next.handle);
});

it.each(['close', 'end'] as const)('cancels a navigated login attempt on %s without retiring its successor', async action => {
  const f = setup(), old = await f.start();
  const stop = async (doc = old.doc) => action === 'close'
    ? f.core.close(doc, old.generation) : f.core.end(doc, old.generation, old.handle);
  await old.browser();
  await expect(stop({ ...old.doc, revision: old.doc.revision + 1 })).rejects.toThrow('CLOUD_SETTINGS_SCOPE_CHANGED');
  expect(f.cancel).not.toHaveBeenCalled();
  f.window.navigate();
  await stop(f.window.capture());
  expect(f.cancel).toHaveBeenCalledOnce();
  expect(f.hide).toHaveBeenCalledOnce();
  const next = await f.start();
  await stop();
  expect((await next.poll()).handle).toBe(next.handle);
  expect(f.cancel).toHaveBeenCalledOnce();
});

it('ends only the handle when the opener navigates but the login window remains current', async () => {
  const fixture = setup(), login = await fixture.start();
  await login.browser();
  fixture.opener.navigate();

  await fixture.core.end(login.doc, login.generation, login.handle);

  expect(fixture.cancel).toHaveBeenCalledOnce();
  expect(fixture.hide).not.toHaveBeenCalled();
  await expect(login.poll()).rejects.toThrow('CLOUD_SETTINGS_SCOPE_CHANGED');
  const next = await fixture.core.start(login.doc, login.generation);
  expect((await fixture.core.poll(login.doc, login.generation, next.handle)).handle).toBe(next.handle);
});

it('rejects ending a live window handle after an owner change without implicitly closing the window', async () => {
  const fixture = setup(), login = await fixture.start();
  await login.browser();
  fixture.switchOwner();

  await expect(fixture.core.end(login.doc, login.generation, login.handle)).rejects.toThrow('OWNER_CHANGED');
  expect(fixture.hide).not.toHaveBeenCalled();
  expect(fixture.cancel).not.toHaveBeenCalled();

  fixture.core.close(login.doc, login.generation);
  expect(fixture.hide).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(fixture.cancel).toHaveBeenCalledOnce());
});

it('reopening the same target preserves its live handle and only a workspace can open it', async () => {
  const f = setup(), login = await f.start();
  await f.open();
  expect(f.show).toHaveBeenCalledTimes(1);
  expect((await login.poll()).handle).toBe(login.handle);
  await expect(f.core.open(login.doc, f.target.deviceId)).rejects.toThrow('UNTRUSTED_OPENER');
});
