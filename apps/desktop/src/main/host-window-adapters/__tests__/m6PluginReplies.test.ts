import { describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { GhostModelPicker } from '../../cindy-brain/ghostModelPicker.js';
import { GhostFormDialogBridge } from '../../cindy-brain/ghostFormDialogBridge.js';
import { ForgeOidcInstallConfirmBridge } from '../../cindy-brain/forgeOidcInstallConfirmBridge.js';
import { createPluginWindowReplies, resolvePluginWindowReply } from '../../cindy-brain/pluginWindowRepliesCore.js';
import { capturePluginReplyWindow } from '../m6PluginReplies.js';

const formKey = 'ghosts:form:resolve';
const pickerKey = 'ghosts:model-picker:resolve';
const forgeKey = 'forge-oidc-install:resolve-confirm';
const route = { agentKind: 'codex', providerId: 'mine', model: 'model', effort: 'high', fastMode: 'ultrafast' };
const ghost = {
  enabled: true, manifest: { id: 'plugin', name: 'Example', cindy: { models: ['decisions'] } },
  approval: { state: 'approved' }, approvedCindyModelActions: ['decisions'],
} as unknown as InstalledGhost;

function windowFixture(id = 7, replies = createPluginWindowReplies()) {
  let current = true, trusted = true;
  const frame = { detached: false, parent: null };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const form = { resolve: vi.fn(() => true) };
  const forge = { resolve: vi.fn(() => true) };
  const picker = { resolve: vi.fn(async () => ({ handled: true, accepted: true })) };
  const original = {
    callerDocument: 'window-' + id, owner: { dataOwnerId: 'fixture', ownerGeneration: 1 },
    assertDocumentCurrent() { if (!current) throw Error('navigation'); },
    assertTrustedAppRendererEvent(input: IpcMainInvokeEvent) { if (input !== event || !trusted) throw Error('untrusted'); },
    windowReplies: replies, picker, form, forge,
  };
  const capture = () => capturePluginReplyWindow(event, original);
  const issue = (kind: 'picker' | 'forge' | 'form', key: string) => replies.issue(frame, kind, key, () => current, 90000);
  return { original, capture, frame, sender, issue, replies, form, forge, picker, event,
    navigate() { current = false; }, revoke() { trusted = false; } };
}

describe('original plugin window replies', () => {
  it.each([['form', formKey], ['forge', forgeKey], ['picker', pickerKey]] as const)(
    'keeps identical %s ids independent across documents and invokes each resolver once', async (kind, key) => {
      const a = windowFixture(), b = windowFixture(8, a.replies);
      const raw = { requestId: 'same', answer: { outcome: 'cancel' }, confirmed: true, route };
      a.issue(kind, 'same');
      const first = a.capture(), second = b.capture();
      expect((await resolvePluginWindowReply(key, raw, second.target)).handled).toBe(false);
      b.issue(kind, 'same');
      for (const binding of [first, second]) {
        expect((await resolvePluginWindowReply(key, raw, binding.target)).handled).toBe(true);
        expect((await resolvePluginWindowReply(key, raw, binding.target)).handled).toBe(false);
      }
      for (const f of [a, b]) {
        expect(f[kind].resolve).toHaveBeenCalledTimes(1);
        if (kind !== 'forge') expect(f[kind].resolve.mock.calls[0]).toContain(f.sender.id);
      }
    },
  );

  it('rejects subframes, replacement of the main frame, trust loss and same-frame navigation', () => {
    const f = windowFixture();
    const binding = f.capture();
    f.sender.mainFrame = { ...f.frame };
    expect(f.capture).toThrow();
    expect(binding.assertCurrent).toThrow();
    f.sender.mainFrame = f.frame;
    f.revoke();
    expect(binding.assertCurrent).toThrow('untrusted');
    const next = windowFixture();
    const old = next.capture();
    next.navigate();
    expect(old.assertCurrent).toThrow('navigation');
  });

  it('uses the real form and confirmation bridges pinned before a resolver replacement', async () => {
    const f = windowFixture();
    let formId = '', forgeId = '';
    const form = new GhostFormDialogBridge({ deliver(payload) {
      formId = payload.requestId;
      f.issue('form', formId);
      return { windowId: f.sender.id, onClosed: () => () => {}, dismiss: vi.fn() };
    } });
    const forge = new ForgeOidcInstallConfirmBridge({ sendToWindow(payload) {
      forgeId = payload.requestId;
      f.issue('forge', forgeId);
      return true;
    } });
    const assigned = { ...f.original, form, forge };
    const { target } = capturePluginReplyWindow(f.event, assigned);
    Object.assign(assigned, { form: f.form, forge: f.forge });
    try {
      const submitted = form.request({ ghostId: 'x', ghostName: 'Example', spec: { title: 'Test',
        fields: [], description: null, submitText: null, cancelText: null, values: {}, action: null } });
      const confirmed = forge.request({ ghostId: 'x', ghostName: 'Example', hosts: [] });
      const answer = { outcome: 'submit', values: { name: 'example' } };
      await resolvePluginWindowReply(formKey, { requestId: formId, answer }, target);
      await resolvePluginWindowReply(forgeKey, { requestId: forgeId, confirmed: true }, target);
      expect(form.pendingCount + forge.pendingCount).toBe(0);
      expect(await submitted).toEqual(answer);
      expect(await confirmed).toBe(true);
      expect(f.form.resolve).not.toHaveBeenCalled();
      expect(f.forge.resolve).not.toHaveBeenCalled();
    } finally { form.cancelAll(); forge.cancelAll(); }
  });
});

function pickerFixture() {
  const f = windowFixture();
  const live = Promise.withResolvers<boolean>();
  const updated = Promise.withResolvers<void>();
  const remote = { model: 'model', providerId: 'mine', name: 'Model', modelName: 'Model', groupName: 'Models',
    source: 'remote' as const, subscription: true, agentKind: 'codex' as const,
    agentDeviceId: 'share:example', deviceName: 'Another device', shared: true };
  let requestId = '';
  const send = (request: { requestId: string }) => {
    requestId = request.requestId;
    f.issue('picker', requestId);
    return true;
  };
  const available = vi.fn(() => live.promise);
  const dismiss = vi.fn();
  const picker = new GhostModelPicker({
    getGhost: () => ghost, installation: () => 'fixture:1', available,
    target: () => ({ id: f.sender.id, send, dismiss, supportsRemoteRoutes: true, supportsDecisionPicker: true,
      sendDecision: send, updateDecision: () => updated.resolve() }),
    listRemoteDecisionModels: async device => !device || await live.promise ? [remote] : [],
  });
  const resolve = vi.spyOn(picker, 'resolve');
  const { target } = capturePluginReplyWindow(f.event, { ...f.original, picker });
  const reply = (decision = false) => resolvePluginWindowReply(pickerKey, {
    requestId, route: decision ? null : route,
    ...(decision ? { decisionChoice: { kind: 'model', model: 'model', providerId: 'mine', agentDeviceId: remote.agentDeviceId } } : {}),
  }, target);
  return { ...f, live, picker, reply, available, resolve, dismiss, updated, id: () => requestId };
}

it('blocks parallel and completed picker replays before the real resolver or model lookup', async () => {
  const f = pickerFixture();
  try {
    const result = f.picker.request('plugin');
    const first = f.reply(), duplicate = f.reply();
    f.live.resolve(true);
    expect(await first).toEqual({ handled: true, accepted: true });
    expect(await duplicate).toEqual({ handled: false, accepted: false });
    expect(await f.reply()).toEqual({ handled: false, accepted: false });
    expect(await result).toEqual({ ok: true, route });
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(f.available).toHaveBeenCalledTimes(1);
    expect(f.dismiss).toHaveBeenCalledTimes(1);
    expect(f.replies.permits(f.frame, 'picker', f.id())).toBe(false);
  } finally { f.picker.cancel(); }
});

it('allows correction after unavailability and preserves a successor issued during dismissal', async () => {
  const f = pickerFixture();
  try {
    f.available.mockResolvedValueOnce(false);
    const result = f.picker.request('plugin');
    expect(await f.reply()).toEqual({ handled: true, accepted: false });
    f.dismiss.mockImplementation(() => f.issue('picker', f.id()));
    f.live.resolve(true);
    expect(await f.reply()).toEqual({ handled: true, accepted: true });
    expect((await result).ok).toBe(true);
    expect(f.replies.permits(f.frame, 'picker', f.id())).toBe(true);
  } finally { f.picker.cancel(); }
});

it.each(['route', 'remote decision'])('rejects replacement of a pending %s registration during lookup', async mode => {
  const f = pickerFixture();
  try {
    const decision = mode === 'remote decision';
    const result = decision ? f.picker.requestDecision('plugin') : f.picker.request('plugin');
    if (decision) await f.updated.promise;
    const reply = f.reply(decision);
    f.issue('picker', f.id());
    f.live.resolve(true);
    expect(await reply).toEqual({ handled: false, accepted: false });
    expect(f.dismiss).not.toHaveBeenCalled();
    expect(f.replies.permits(f.frame, 'picker', f.id())).toBe(true);
    f.picker.cancel();
    expect((await result).ok).toBe(false);
  } finally { f.picker.cancel(); }
});
