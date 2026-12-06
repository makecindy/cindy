import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteControlConsent, consentDeviceName } from '../remoteControlConsent.js';
import { promptRemoteControlConsent } from '../remoteControlConsentPrompt.js';
import { clearControllerPlatforms, getControllerApp, setControllerPlatform } from '../controllerPlatform.js';
import { createExternalSettingsPoller } from '../externalSettingsSync.js';
import {
  createDeviceLinkSettingsStore,
  effectiveControllerRevocationVersion,
} from '../settings-store.js';
import type { BrowserWindow } from 'electron';

const nativeDialog = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ dialog: { showMessageBox: nativeDialog } }));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));

// Test value: new pre-control entry had no coverage. A request must never grant access
// without a local decision; late/replayed/foreign replies must not resume work. Unit tier,
// injected dialog/transport with fake clocks; minimal input is one valid request.
const id = '12345678-1234-1234-1234-123456789abc';
function harness(app?: string | (() => string | undefined)) {
  let enabled = false, eligible = true, scope = 'owner-a';
  const send = vi.fn();
  const prompt = vi.fn<(peer: string, purpose: string, signal: AbortSignal) => Promise<boolean>>().mockResolvedValue(true);
  const enable = vi.fn(async (assertCurrent: () => void) => { assertCurrent(); enabled = true; });
  const consent = new RemoteControlConsent({ scope: () => scope, app: typeof app === 'function' ? app : () => app,
    eligible: () => eligible, enabled: () => enabled, send, prompt, enable });
  return { consent, send, prompt, enable, revoke: () => { eligible = false; }, switchAccount: () => { scope = 'owner-b'; } };
}
const request = () => ({ version: 1, kind: 'request', id, purpose: 'Download source', ttlMs: 45_000 });
afterEach(() => vi.useRealTimers());
describe('remote control consent', () => {
  // Mixed-version App routing, unit: real controller cache + consent request.
  // Missing-app frames previously erased a known Friend and sent it a Cindy dialog.
  it('retains a known App across old presence until explicitly replaced or the owner cache resets', async () => {
    clearControllerPlatforms();
    setControllerPlatform('other', 'darwin', 'cindy-friend');
    const h = harness(() => getControllerApp('other'));
    try {
      setControllerPlatform('other', 'darwin');
      const result = h.consent.request('other', 'Download source');
      expect(h.send).not.toHaveBeenCalled();
      await expect(result).resolves.toBe('unavailable');
      setControllerPlatform('other', 'darwin', 'cindy');
      expect(getControllerApp('other')).toBe('cindy');
      clearControllerPlatforms();
      setControllerPlatform('other', 'darwin');
      expect(getControllerApp('other')).toBeUndefined();
    } finally { h.consent.reset(); clearControllerPlatforms(); }
  });
  // App routing, unit: platform-only eligibility offered Cindy consent dialogs to
  // Friend/unknown Apps. Real request/receive must neither send nor prompt.
  it.each(['cindy-friend', 'other-app'])('does not exchange Cindy consent requests with app=%s', async app => {
    const h = harness(app);
    await expect(h.consent.request('other', 'Download source')).resolves.toBe('unavailable');
    await h.consent.receive('other', request());
    expect(h.send).not.toHaveBeenCalled();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.enable).not.toHaveBeenCalled();
  });
  // Regression: unparented macOS dialogs ignore AbortSignal.
  it('always parents the native dialog and never falls back to an unparented prompt', async () => {
    const parent = { isDestroyed: () => false, isMinimized: () => false, show: vi.fn(), focus: vi.fn() } as unknown as BrowserWindow;
    const abort = new AbortController();
    nativeDialog.mockResolvedValueOnce({ response: 0 });
    expect(await promptRemoteControlConsent(parent, 'Computer', 'Download', abort.signal)).toBe(false);
    expect(nativeDialog).toHaveBeenCalledWith(parent, expect.objectContaining({ signal: abort.signal, cancelId: 0 }));
    const calls = nativeDialog.mock.calls.length;
    await expect(promptRemoteControlConsent(null, 'Computer', 'Download', abort.signal)).rejects.toThrow('unavailable');
    expect(nativeDialog).toHaveBeenCalledTimes(calls);
  });
  it('uses the device ID when the received name is missing or empty after sanitizing', () => {
    for (const name of [undefined, '', ' \n\u202e\u200b ']) {
      expect(consentDeviceName(name, '12345678-abcd')).toBe('12345678');
    }
    expect(consentDeviceName('My laptop', '12345678-abcd')).toBe('My laptop');
  });
  it('enables only after a local acceptance and returns the persisted setting', async () => {
    const h = harness();
    await h.consent.receive('other', request());
    expect(h.enable).toHaveBeenCalledOnce();
    expect(h.send).toHaveBeenLastCalledWith('other', expect.objectContaining({ result: 'enabled', id }));
  });
  it('declines without writing and suppresses duplicate prompts', async () => {
    const h = harness(); h.prompt.mockResolvedValue(false);
    await h.consent.receive('other', request());
    await h.consent.receive('other', request());
    expect(h.send).toHaveBeenCalledWith('other', expect.objectContaining({ result: 'declined' }));
    expect(h.prompt).toHaveBeenCalledOnce(); expect(h.enable).not.toHaveBeenCalled();
    await h.consent.receive('other', { ...request(), id: id.replace('a', 'b') });
    expect(h.send).toHaveBeenLastCalledWith('other', expect.objectContaining({ result: 'busy' }));
  });
  it.each(['expire', 'reset', 'revoke', 'account-change'])('does not grant after %s while the dialog is open', async mode => {
    vi.useFakeTimers(); const h = harness();
    let decide!: (accepted: boolean) => void;
    h.prompt.mockImplementation(() => new Promise(resolve => { decide = resolve; }));
    const pending = h.consent.receive('other', request());
    if (mode === 'expire') await vi.advanceTimersByTimeAsync(45_000);
    if (mode === 'reset') h.consent.reset();
    if (mode === 'revoke') h.revoke();
    if (mode === 'account-change') h.switchAccount();
    decide(true); await pending;
    expect(h.enable).not.toHaveBeenCalled();
  });
  it('expires and admits another computer even when the native dialog never settles', async () => {
    vi.useFakeTimers(); const h = harness();
    h.prompt.mockImplementationOnce(() => new Promise(() => {}));
    const pending = h.consent.receive('other', request());
    await vi.advanceTimersByTimeAsync(45_000);
    await pending;
    expect(h.send).toHaveBeenLastCalledWith('other', expect.objectContaining({ result: 'expired' }));
    expect(h.prompt.mock.calls[0]![2].aborted).toBe(true);
    await h.consent.receive('another', request());
    expect(h.send).toHaveBeenLastCalledWith('another', expect.objectContaining({ result: 'enabled' }));
  });
  it('drops a peer\'s dialog and pending request when that peer goes offline, even if it reconnects', async () => {
    const h = harness(); let decide!: (accepted: boolean) => void;
    h.prompt.mockImplementationOnce(() => new Promise(resolve => { decide = resolve; }));
    const incoming = h.consent.receive('other', request());
    h.consent.peerGone('other');
    decide(true); await incoming; // the peer is eligible again by the time the user answers
    expect(h.prompt.mock.calls[0]![2].aborted).toBe(true);
    expect(h.enable).not.toHaveBeenCalled();
    await h.consent.receive('another', request());
    expect(h.send).toHaveBeenLastCalledWith('another', expect.objectContaining({ result: 'enabled' }));
    const outgoing = h.consent.request('other', 'Download source');
    h.consent.peerGone('other');
    expect(await outgoing).toBe('unavailable');
  });
  it('renders remote purpose as a bounded single line without control characters', async () => {
    const h = harness();
    await h.consent.receive('other', { ...request(), purpose: 'Download\n\r\t\u202eClick enable\u2028' + 'x'.repeat(250) });
    const shown = h.prompt.mock.calls[0]![1];
    expect(shown).toMatch(/^Download Click enable /);
    expect(shown).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(Array.from(shown)).toHaveLength(201);
    expect(shown.endsWith('…')).toBe(true);
  });
  it('rechecks consent inside a delayed settings write', async () => {
    const h = harness();
    let commit!: () => void;
    h.enable.mockImplementation(assertCurrent => new Promise((resolve, reject) => {
      commit = () => { try { assertCurrent(); resolve(); } catch (error) { reject(error); } };
    }));
    const pending = h.consent.receive('other', request());
    await vi.waitFor(() => expect(h.enable).toHaveBeenCalled());
    h.consent.reset(); commit(); await pending;
    expect(h.send).not.toHaveBeenCalledWith('other', expect.objectContaining({ result: 'enabled' }));
  });
  it('ignores invalid or expired requests before showing a dialog', async () => {
    const h = harness();
    for (const frame of [null, { ...request(), ttlMs: 0 }, { ...request(), purpose: 'x'.repeat(501) }, { ...request(), version: 2 }]) {
      await h.consent.receive('other', frame);
    }
    expect(h.prompt).not.toHaveBeenCalled();
  });
  it('counts the dialog lifetime on the receiving clock, not the sender clock', async () => {
    const h = harness();
    const sent = vi.spyOn(Date, 'now');
    try {
      sent.mockReturnValue(1_000_000);
      const frame = request(); // sender's wall clock is irrelevant: only a relative lifetime travels
      sent.mockReturnValue(1_000_000 - 600_000); // receiver is ten minutes behind
      await h.consent.receive('other', frame);
      expect(h.prompt).toHaveBeenCalledOnce();
    } finally { sent.mockRestore(); }
  });
  it('matches replies to both the target and request, and does not send concurrent duplicates', async () => {
    const h = harness(); const pending = h.consent.request('other', 'Download source');
    expect(await h.consent.request('other', 'Download source')).toBe('busy');
    const sent = h.send.mock.calls[0]![1];
    await h.consent.receive('foreign', { ...sent, kind: 'result', result: 'enabled' });
    await h.consent.receive('other', { ...sent, kind: 'result', result: 'declined' });
    expect(await pending).toBe('declined'); expect(h.enable).not.toHaveBeenCalled();
  });
  it('reports no response for old/unreachable peers, and cancels on account teardown', async () => {
    vi.useFakeTimers(); const h = harness();
    const pending = h.consent.request('other', 'Download source');
    await vi.advanceTimersByTimeAsync(47_000); expect(await pending).toBe('no_response');
    const next = h.consent.request('other', 'Download source');
    h.consent.reset(); expect(await next).toBe('unavailable');
  });

  /**
   * Untracked-peer consent revocation fencing regression (tier: unit).
   * - 生产入口与可观察结果：经真实 createDeviceLinkSettingsStore + createExternalSettingsPoller
   *   + RemoteControlConsent，远控关闭且控制端尚未建立任何控制链路或发起 invoke 时：
   *   1) 旧确认框打开期间另一实例完成该设备撤权→恢复（deviceVer 0 -> 1），本机 poll 立即过期旧确认框，
   *      用户随后点击同意也无法开启远控；恢复后发起的新确认请求仍可正常弹窗并开启远控；
   *   2) 未及 poll 时用户点击旧确认框同样被 peerVersion 拦截拒绝开启，且恢复后新打开的确认框在迟到
   *      poll 看到版本变化时被保留、可正常完成开启。
   * - Bug／规则依据：PR #15378 review 6189955917。
   * - 现有覆盖缺口：此前外部逐设备轮询仅对 dispatch 跟踪表内设备触发清理，漏掉仅有待确认请求的设备，
   *   且 RemoteControlConsent 仅复核当前 eligible 而未校验准入时的撤权版本。
   * - 最小失败输入：远控关闭、无链路无 invoke 下收到确认请求 -> 跨实例撤权再恢复 -> poll / 点击旧确认框
   *   -> 验证远控仍关 -> 发新确认请求验证可完成开启。
   */
  it('expires pre-revocation consent dialogs for untracked peers across external revoke->restore while preserving post-restore requests', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'consent-ext-revoke-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);

      const peer = 'peer-consent-only';
      const send = vi.fn();
      const pendingPrompts: Array<{ signal: AbortSignal; decide: (accepted: boolean) => void }> = [];
      const prompt = vi.fn((_peer: string, _purpose: string, signal: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          pendingPrompts.push({ signal, decide: resolve });
        }),
      );
      const enable = vi.fn(async (assertCurrent: () => void) => {
        assertCurrent();
        await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);
      });

      const consent = new RemoteControlConsent({
        scope: () => 'owner-a',
        app: () => 'cindy',
        authVersion: (deviceId) => {
          const settings = storeHolder.readDeviceLinkSettings();
          return {
            control: settings.remoteControlRevocationVersion ?? 0,
            device: effectiveControllerRevocationVersion(settings, deviceId),
          };
        },
        eligible: (deviceId) =>
          !storeHolder.readDeviceLinkSettings().revokedControllers.includes(deviceId),
        enabled: () => storeHolder.readDeviceLinkSettings().remoteControlEnabled,
        send,
        prompt,
        enable,
      });

      const fakeClient = {
        closeLink: vi.fn(),
        sendPresence: vi.fn(),
      };
      // Deliberately NO tracked dispatch links or invokes (`getTrackedControllerIds` is empty).
      const poller = createExternalSettingsPoller({
        isOwner: () => true,
        getClient: () => fakeClient as never,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        syncRemoteControlAccessGeneration: vi.fn(),
        syncDeviceAccessGeneration: vi.fn(),
        bumpDeviceAccessGeneration: vi.fn(),
        noteControllerAccessAllowed: vi.fn(),
        getTrackedControllerIds: () => [],
        isControllerLinkBeforeRevocation: () => false,
        dropAllControllers: vi.fn(),
        dropControllersBeforeRevocation: vi.fn(() => []),
        forgetControllerInvokeState: vi.fn(),
        handleControllerOffline: vi.fn(),
        purgeRevokedController: vi.fn(),
        onControllerGone: (deviceId) => consent.peerRevoked(deviceId),
        reconcileConsentAuth: () => consent.reconcileAuth(),
      });

      poller.refreshBaseline();

      // 1) Poll sees external revoke->restore (deviceVer 0 -> 1) while old dialog is open:
      //    old dialog aborts immediately, clicking Approve cannot enable remote control,
      //    and a fresh post-restore request succeeds.
      const req1 = consent.receive(peer, {
        version: 1,
        kind: 'request',
        id: '11111111-1111-1111-1111-111111111111',
        purpose: 'Old pre-revocation request',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(1));
      expect(pendingPrompts[0]!.signal.aborted).toBe(false);

      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, peer]);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((item) => item !== peer),
      );
      poller.poll();

      expect(pendingPrompts[0]!.signal.aborted).toBe(true);
      pendingPrompts[0]!.decide(true);
      await req1;
      expect(enable).not.toHaveBeenCalled();
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(false);

      const req2 = consent.receive(peer, {
        version: 1,
        kind: 'request',
        id: '22222222-2222-2222-2222-222222222222',
        purpose: 'Post-restore request',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(2));
      expect(pendingPrompts[1]!.signal.aborted).toBe(false);
      pendingPrompts[1]!.decide(true);
      await req2;
      expect(enable).toHaveBeenCalledTimes(1);
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
      expect(send).toHaveBeenLastCalledWith(
        peer,
        expect.objectContaining({
          id: '22222222-2222-2222-2222-222222222222',
          result: 'enabled',
        }),
      );

      // 2) User clicks Approve BEFORE local poll runs after another revoke->restore (deviceVer 0 -> 1):
      //    old dialog is still blocked by peerVersion check; then a fresh post-restore dialog opened
      //    before the delayed poll survives poller.poll() and completes.
      const peer2 = 'peer-consent-before-poll';
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);
      poller.refreshBaseline();

      const req3 = consent.receive(peer2, {
        version: 1,
        kind: 'request',
        id: '33333333-3333-3333-3333-333333333333',
        purpose: 'Second stale request before poll',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(3));

      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, peer2]);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((item) => item !== peer2),
      );

      // Click Approve BEFORE poller.poll() runs -> still rejected!
      pendingPrompts[2]!.decide(true);
      await req3;
      expect(enable).toHaveBeenCalledTimes(1);
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(false);
      expect(send).toHaveBeenLastCalledWith(
        peer2,
        expect.objectContaining({
          id: '33333333-3333-3333-3333-333333333333',
          result: 'expired',
        }),
      );

      // Fresh post-restore request arrives BEFORE delayed poller.poll(), then poll runs -> dialog survives!
      const req4 = consent.receive(peer2, {
        version: 1,
        kind: 'request',
        id: '44444444-4444-4444-4444-444444444444',
        purpose: 'Fresh post-restore request before delayed poll',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(4));
      poller.poll();
      expect(pendingPrompts[3]!.signal.aborted).toBe(false);

      pendingPrompts[3]!.decide(true);
      await req4;
      expect(enable).toHaveBeenCalledTimes(2);
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
      expect(send).toHaveBeenLastCalledWith(
        peer2,
        expect.objectContaining({
          id: '44444444-4444-4444-4444-444444444444',
          result: 'enabled',
        }),
      );
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Global remoteControlRevocationVersion + remote link-close('revoked') + evicted-floor outgoing retry
   * consent matrix regression (tier: unit).
   * - 生产入口与可观察结果：经真实 createDeviceLinkSettingsStore + createExternalSettingsPoller
   *   + RemoteControlConsent（无任何 dispatch 控制链路或 invoke）：
   *   1) 全局远控关闭（另一实例开启后再关闭，仅递增 remoteControlRevocationVersion、逐设备版本不变）：
   *      未建链设备的旧确认框无论在轮询前（含持锁写入回调内）还是轮询后同意都无法开启远控；关闭后发起的新确认可正常完成；
   *   2) 对端在线状态下发来 link-close('revoked')（触发 peerRevoked）后恢复并重新建链：
   *      旧出站请求立即结清为 unavailable、旧冷却被清除，迟到的旧 enabled 结果不会完成原请求，恢复后的新出站与入站请求均可完成；
   *   3) 无 dispatch 跟踪且 controllerRevocationVersions 有界淘汰（仅 controllerRevocationVersionFloor 推进）时：
   *      受理新出站 request()、收到迟到旧 result、以及外部 poll 均立即结清过期出站请求，不再被 busy 阻塞长达 47 秒。
   * - Bug／规则依据：PR #15378 review 6190307359 #1、#2、#3。
   * - 现有覆盖缺口：此前仅校验逐设备版本且未覆盖全局撤权版本、对端在线撤权恢复迟到结果与仅靠版本下限淘汰的出站请求。
   * - 最小失败输入：上述三条独立撤权/淘汰路径各构造最小状态并断言旧请求失效、新请求不阻塞且可完成。
   */
  it('fences consent across global disable, remote link-close revoked while online, and floor-only evicted outgoing retries', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'consent-matrix-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        maxControllerRevocationVersions: 2,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        maxControllerRevocationVersions: 2,
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);

      const revokedByRemote = new Set<string>();
      const send = vi.fn();
      const pendingPrompts: Array<{ signal: AbortSignal; decide: (accepted: boolean) => void }> = [];
      const prompt = vi.fn((_peer: string, _purpose: string, signal: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          pendingPrompts.push({ signal, decide: resolve });
        }),
      );
      let holdEnableLock = false;
      let releaseEnableLock!: () => void;
      let enableLockEntered: (() => void) | null = null;
      const enable = vi.fn(async (assertCurrent: () => void) => {
        if (holdEnableLock) {
          enableLockEntered?.();
          await new Promise<void>((resolve) => {
            releaseEnableLock = resolve;
          });
        }
        await storeHolder.updateDeviceLinkSetting('remoteControlEnabled', () => {
          assertCurrent();
          return true;
        });
      });

      const consent = new RemoteControlConsent({
        scope: () => 'owner-a',
        app: () => 'cindy',
        authVersion: (deviceId) => {
          const settings = storeHolder.readDeviceLinkSettings();
          return {
            control: settings.remoteControlRevocationVersion ?? 0,
            device: effectiveControllerRevocationVersion(settings, deviceId),
          };
        },
        eligible: (deviceId) =>
          !revokedByRemote.has(deviceId) &&
          !storeHolder.readDeviceLinkSettings().revokedControllers.includes(deviceId),
        enabled: () => storeHolder.readDeviceLinkSettings().remoteControlEnabled,
        send,
        prompt,
        enable,
      });

      const fakeClient = {
        closeLink: vi.fn(),
        sendPresence: vi.fn(),
      };
      const poller = createExternalSettingsPoller({
        isOwner: () => true,
        getClient: () => fakeClient as never,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        syncRemoteControlAccessGeneration: vi.fn(),
        syncDeviceAccessGeneration: vi.fn(),
        bumpDeviceAccessGeneration: vi.fn(),
        noteControllerAccessAllowed: vi.fn(),
        getTrackedControllerIds: () => [],
        isControllerLinkBeforeRevocation: () => false,
        dropAllControllers: vi.fn(),
        dropControllersBeforeRevocation: vi.fn(() => []),
        forgetControllerInvokeState: vi.fn(),
        handleControllerOffline: vi.fn(),
        purgeRevokedController: vi.fn(),
        onControllerGone: (deviceId) => consent.peerRevoked(deviceId),
        reconcileConsentAuth: () => consent.reconcileAuth(),
      });

      // --- Case 1: Global disable (off -> on -> off) bumps remoteControlRevocationVersion ONLY ---
      poller.refreshBaseline();
      const peerGlobal = 'peer-global-only';

      // 1a) External on->off lands while enable()'s write-lock recheck is pending (before poll):
      const reqLock = consent.receive(peerGlobal, {
        version: 1,
        kind: 'request',
        id: 'aaaa1111-1111-1111-1111-111111111111',
        purpose: 'Before global disable (lock race)',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(1));
      holdEnableLock = true;
      const enteredLock = new Promise<void>((resolve) => {
        enableLockEntered = resolve;
      });
      pendingPrompts[0]!.decide(true);
      await enteredLock;

      // Another instance enables and explicitly disables remote control -> remoteControlRevocationVersion 0 -> 1.
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', true);
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', false);
      expect(storeHolder.readDeviceLinkSettings().remoteControlRevocationVersion).toBe(1);
      expect(
        effectiveControllerRevocationVersion(storeHolder.readDeviceLinkSettings(), peerGlobal),
      ).toBe(0);

      holdEnableLock = false;
      releaseEnableLock();
      await reqLock;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(false);
      expect(send).toHaveBeenLastCalledWith(
        peerGlobal,
        expect.objectContaining({ id: 'aaaa1111-1111-1111-1111-111111111111', result: 'expired' }),
      );

      // 1b) Fresh dialog opened under control=1, then external on->off (control 1 -> 2) + poller.poll():
      //     poll aborts old dialog, late click cannot enable; new request under control=2 succeeds.
      poller.refreshBaseline();
      const reqPoll = consent.receive(peerGlobal, {
        version: 1,
        kind: 'request',
        id: 'aaaa2222-2222-2222-2222-222222222222',
        purpose: 'Before second global disable',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(2));
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', true);
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', false);
      poller.poll();
      expect(pendingPrompts[1]!.signal.aborted).toBe(true);
      pendingPrompts[1]!.decide(true);
      await reqPoll;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(false);

      const reqAfterGlobal = consent.receive(peerGlobal, {
        version: 1,
        kind: 'request',
        id: 'aaaa3333-3333-3333-3333-333333333333',
        purpose: 'After global disable',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(3));
      expect(pendingPrompts[2]!.signal.aborted).toBe(false);
      pendingPrompts[2]!.decide(true);
      await reqAfterGlobal;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
      expect(send).toHaveBeenLastCalledWith(
        peerGlobal,
        expect.objectContaining({ id: 'aaaa3333-3333-3333-3333-333333333333', result: 'enabled' }),
      );

      // --- Case 2: Remote link-close('revoked') while peer stays online -> restore & re-link ---
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);
      const peerRemote = 'peer-remote-revoked';
      // Seed a prompt cooldown via a declined incoming request first.
      const declinedIncoming = consent.receive(peerRemote, {
        version: 1,
        kind: 'request',
        id: 'bbbb0000-0000-0000-0000-000000000000',
        purpose: 'Seed cooldown before remote revoke',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(4));
      pendingPrompts[3]!.decide(false);
      await declinedIncoming;

      send.mockClear();
      const outgoingBeforeRevoke = consent.request(peerRemote, 'Need remote control');
      const oldSent = send.mock.calls[0]![1] as { id: string };

      // Peer stays online, sends link-close('revoked') -> index.ts marks revokedByRemote & calls peerRevoked().
      revokedByRemote.add(peerRemote);
      consent.peerRevoked(peerRemote);
      await expect(outgoingBeforeRevoke).resolves.toBe('unavailable');

      // Peer restores authorization & re-links -> revokedByRemote cleared (local device version unchanged!).
      revokedByRemote.delete(peerRemote);

      // Late pre-revocation result must NOT revive or settle anything.
      await consent.receive(peerRemote, {
        version: 1,
        kind: 'result',
        id: oldSent.id,
        result: 'enabled',
      });

      // Fresh outgoing request after restore succeeds cleanly (not 'busy').
      send.mockClear();
      const outgoingAfterRestore = consent.request(peerRemote, 'Retry after remote restore');
      const freshSent = send.mock.calls[0]![1] as { id: string };
      expect(freshSent.id).not.toBe(oldSent.id);
      await consent.receive(peerRemote, {
        version: 1,
        kind: 'result',
        id: freshSent.id,
        result: 'enabled',
      });
      await expect(outgoingAfterRestore).resolves.toBe('enabled');

      // Fresh incoming request after peerRevoked is NOT blocked by old cooldown.
      const incomingAfterRemoteRevoke = consent.receive(peerRemote, {
        version: 1,
        kind: 'request',
        id: 'bbbb1111-1111-1111-1111-111111111111',
        purpose: 'Fresh incoming after remote revoke',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(5));
      pendingPrompts[4]!.decide(true);
      await incomingAfterRemoteRevoke;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);

      // --- Case 3: Untracked peer evicted from controllerRevocationVersions (floor-only detection) ---
      const peerFloor = 'peer-floor-only';
      const revokeAndRestoreAndEvict = async (tag: string) => {
        for (const target of [peerFloor, `evict-${tag}-1`, `evict-${tag}-2`, `evict-${tag}-3`]) {
          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [
            ...ids,
            target,
          ]);
          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
            ids.filter((item) => item !== target),
          );
        }
        const latest = storeHolder.readDeviceLinkSettings();
        expect(Object.prototype.hasOwnProperty.call(latest.controllerRevocationVersions ?? {}, peerFloor)).toBe(false);
        expect(latest.controllerRevocationFloor ?? 0).toBeGreaterThan(0);
      };

      // 3a) New request() settles stale evicted outgoing request immediately instead of returning 'busy'.
      poller.refreshBaseline();
      send.mockClear();
      const staleReqA = consent.request(peerFloor, 'Before floor eviction A');
      const staleIdA = (send.mock.calls[0]![1] as { id: string }).id;
      await revokeAndRestoreAndEvict('a');

      send.mockClear();
      const retryReqA = consent.request(peerFloor, 'Retry immediately before poll');
      await expect(staleReqA).resolves.toBe('unavailable');
      const retryIdA = (send.mock.calls[0]![1] as { id: string }).id;
      expect(retryIdA).not.toBe(staleIdA);
      await consent.receive(peerFloor, {
        version: 1,
        kind: 'result',
        id: retryIdA,
        result: 'enabled',
      });
      await expect(retryReqA).resolves.toBe('enabled');

      // 3b) Receiving a late pre-revocation result settles the stale evicted outgoing request as 'unavailable'.
      send.mockClear();
      const staleReqB = consent.request(peerFloor, 'Before floor eviction B');
      const staleIdB = (send.mock.calls[0]![1] as { id: string }).id;
      await revokeAndRestoreAndEvict('b');
      await consent.receive(peerFloor, {
        version: 1,
        kind: 'result',
        id: staleIdB,
        result: 'enabled',
      });
      await expect(staleReqB).resolves.toBe('unavailable');

      // 3c) Poll observing only controllerRevocationVersionFloor bump (peer absent from dispatch & map)
      //     still settles the stale outgoing request immediately.
      poller.refreshBaseline();
      const staleReqC = consent.request(peerFloor, 'Before floor-only poll');
      await revokeAndRestoreAndEvict('c');
      poller.poll();
      await expect(staleReqC).resolves.toBe('unavailable');
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Delayed global-toggle poll preserving valid outgoing consent + two-peer stale dialog eviction
   * regression (tier: unit).
   * - 生产入口与可观察结果：经真实 createDeviceLinkSettingsStore + createExternalSettingsPoller
   *   + RemoteControlConsent：
   *   1) 另一实例关闭再开启「允许被控」后，迟到全局撤权轮询通过 dropControllersBeforeRevocation 实际返回
   *      持有旧入站链路的对端设备，只退役旧入站链路而不误取消本机发往同一对端的有效出站确认请求，对端回包
   *      enabled 后出站请求正常完成；
   *   2) 双设备场景：设备 A 的确认框打开期间另一实例撤销 A（含持续撤销与撤销后恢复两种形态），在下一次
   *      轮询之前设备 B 发起确认请求，receive() 先核对共享弹窗槽位所属设备 A 的有效性与版本，立即中止
   *      A 的过期弹窗并打开 B 的确认框（不返回 busy），用户同意 B 后正常开启远控。
   * - Bug／规则依据：PR #15378 review 6190601495 #1 & #2。
   * - 现有覆盖缺口：此前全局开关轮询分支仍对 dropped 调用 onControllerGone -> peerRevoked 误杀出站请求，
   *   且 receive() 仅传 onlyPeer=B 做版本核对导致 A 的过期弹窗阻塞 B 返回 busy。
   * - 最小失败输入：1) 全局 off->on 后发新出站请求再跑返回 [peer] 的迟到 poll；2) A 弹窗打开后外部撤权 A，
   *   poll 前 B 发确认请求。
   */
  it('preserves valid outgoing consent across delayed global toggle poll and lets peer B open consent before poll when peer A dialog is revoked', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'consent-global-two-peer-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const send = vi.fn();
      const pendingPrompts: Array<{
        peer: string;
        signal: AbortSignal;
        decide: (accepted: boolean) => void;
      }> = [];
      const prompt = vi.fn((peer: string, _purpose: string, signal: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          pendingPrompts.push({ peer, signal, decide: resolve });
        }),
      );
      const enable = vi.fn(async (assertCurrent: () => void) => {
        await storeHolder.updateDeviceLinkSetting('remoteControlEnabled', () => {
          assertCurrent();
          return true;
        });
      });

      const consent = new RemoteControlConsent({
        scope: () => 'owner-a',
        app: () => 'cindy',
        authVersion: (deviceId) => {
          const settings = storeHolder.readDeviceLinkSettings();
          return {
            control: settings.remoteControlRevocationVersion ?? 0,
            device: effectiveControllerRevocationVersion(settings, deviceId),
          };
        },
        eligible: (deviceId) =>
          !storeHolder.readDeviceLinkSettings().revokedControllers.includes(deviceId),
        enabled: () => storeHolder.readDeviceLinkSettings().remoteControlEnabled,
        send,
        prompt,
        enable,
      });

      const peerDual = 'peer-dual-direction';
      const handleControllerOffline = vi.fn();
      const dropControllersBeforeRevocation = vi.fn(() => [peerDual]);
      const fakeClient = {
        closeLink: vi.fn(),
        sendPresence: vi.fn(),
      };
      const poller = createExternalSettingsPoller({
        isOwner: () => true,
        getClient: () => fakeClient as never,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        syncRemoteControlAccessGeneration: vi.fn(),
        syncDeviceAccessGeneration: vi.fn(),
        bumpDeviceAccessGeneration: vi.fn(),
        noteControllerAccessAllowed: vi.fn(),
        getTrackedControllerIds: () => [peerDual],
        isControllerLinkBeforeRevocation: () => true,
        dropAllControllers: vi.fn(),
        dropControllersBeforeRevocation,
        forgetControllerInvokeState: vi.fn(),
        handleControllerOffline,
        purgeRevokedController: vi.fn(),
        onControllerGone: (deviceId) => consent.peerRevoked(deviceId),
        reconcileConsentAuth: () => consent.reconcileAuth(),
      });

      // 1) Delayed global off->on poll drops peerDual's stale inbound link,
      //    while preserving this host's valid outgoing consent request to peerDual.
      poller.refreshBaseline();
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', false);
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', true);

      send.mockClear();
      const outgoing = consent.request(peerDual, 'Need remote control on peerDual');
      const sentReq = send.mock.calls[0]![1] as { id: string };

      // Delayed poll actually drops peerDual's pre-revocation inbound link.
      poller.poll();
      expect(dropControllersBeforeRevocation).toHaveBeenCalledTimes(1);
      expect(handleControllerOffline).toHaveBeenCalledWith(peerDual);

      // Outgoing request to peerDual MUST remain live and complete when peerDual replies enabled.
      await consent.receive(peerDual, {
        version: 1,
        kind: 'result',
        id: sentReq.id,
        result: 'enabled',
      });
      await expect(outgoing).resolves.toBe('enabled');

      // 2a) Two-peer test (still-revoked A): peer A dialog open -> external revoke A ->
      //     before poll runs, peer B sends consent request -> A's dialog aborts and B opens cleanly.
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);
      const peerA = 'peer-stale-a';
      const peerB = 'peer-fresh-b';
      const reqA = consent.receive(peerA, {
        version: 1,
        kind: 'request',
        id: 'cccc1111-1111-1111-1111-111111111111',
        purpose: 'Peer A before revoke',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(1));
      expect(pendingPrompts[0]!.peer).toBe(peerA);

      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, peerA]);

      send.mockClear();
      const reqB = consent.receive(peerB, {
        version: 1,
        kind: 'request',
        id: 'cccc2222-2222-2222-2222-222222222222',
        purpose: 'Peer B before poll',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(2));
      expect(pendingPrompts[0]!.signal.aborted).toBe(true);
      expect(pendingPrompts[1]!.peer).toBe(peerB);
      expect(pendingPrompts[1]!.signal.aborted).toBe(false);
      expect(send).not.toHaveBeenCalledWith(peerB, expect.objectContaining({ result: 'busy' }));

      pendingPrompts[0]!.decide(true);
      await reqA;
      pendingPrompts[1]!.decide(true);
      await reqB;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
      expect(send).toHaveBeenLastCalledWith(
        peerB,
        expect.objectContaining({ id: 'cccc2222-2222-2222-2222-222222222222', result: 'enabled' }),
      );

      // 2b) Two-peer test (revoked-and-restored A2): A2 is eligible again before poll,
      //     so only version staleness marks A2's dialog dead; B2 must still evict A2 and open.
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);
      const peerA2 = 'peer-stale-a2';
      const peerB2 = 'peer-fresh-b2';
      const reqA2 = consent.receive(peerA2, {
        version: 1,
        kind: 'request',
        id: 'cccc3333-3333-3333-3333-333333333333',
        purpose: 'Peer A2 before revoke+restore',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(3));

      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, peerA2]);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((item) => item !== peerA2),
      );

      send.mockClear();
      const reqB2 = consent.receive(peerB2, {
        version: 1,
        kind: 'request',
        id: 'cccc4444-4444-4444-4444-444444444444',
        purpose: 'Peer B2 before poll',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(4));
      expect(pendingPrompts[2]!.signal.aborted).toBe(true);
      expect(pendingPrompts[3]!.peer).toBe(peerB2);
      expect(pendingPrompts[3]!.signal.aborted).toBe(false);
      expect(send).not.toHaveBeenCalledWith(peerB2, expect.objectContaining({ result: 'busy' }));

      pendingPrompts[2]!.decide(true);
      await reqA2;
      pendingPrompts[3]!.decide(true);
      await reqB2;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
      expect(send).toHaveBeenLastCalledWith(
        peerB2,
        expect.objectContaining({ id: 'cccc4444-4444-4444-4444-444444444444', result: 'enabled' }),
      );
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });
});
