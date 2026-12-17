import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyAttachedClientElectronPaths,
  getActiveAttachedClientData,
  prepareAttachedClientDataDir,
  resetAttachedClientDataForTest,
} from '../../attachedClientDataCore.js';
import {
  toLibraryValidationMessage,
  validateLibraryCandidateLocation,
} from '../libraryBinding.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const loadPickLocation = createGhostProductionCallbacks<{
  pickLocation: (
    event: { sender: EventEmitter & { isDestroyed(): boolean } },
    id: unknown,
  ) => Promise<
    | { ok: true; candidate: string; warnings: string[] }
    | { ok: false; cancelled: true }
    | { ok: false; cancelled: false; message: string }
  >;
}>({
  callbacks: {
    pickLocation: ['ipcMain.handle', 'ghosts:library-pick-location'],
  },
});

const tempDirs: string[] = [];

function makeTempRoot(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetAttachedClientDataForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface DialogResult {
  canceled: boolean;
  filePaths: string[];
}

function createPickHarness(options: {
  initialUserData: string;
  showOpenDialog: () => Promise<DialogResult>;
  freeBytes?: number;
}) {
  const appPaths = new Map<string, string>([['userData', options.initialUserData]]);
  const app = {
    getPath: (name: string) => appPaths.get(name) ?? '',
    setPath: (name: string, value: string) => {
      appPaths.set(name, value);
    },
  };
  let trusted = true;
  let destroyed = false;
  let hold = false;
  let ownerKey = 'cloud:owner-a:1';
  const invalidationListeners = new Set<() => void>();
  const sender = Object.assign(new EventEmitter(), {
    isDestroyed: () => destroyed,
  });
  const dialogSpy = vi.fn(async () => options.showOpenDialog());
  const event = { sender };
  const { pickLocation } = loadPickLocation({
    app,
    BrowserWindow: { fromWebContents: () => ({ id: 1 }) },
    dialog: { showOpenDialog: dialogSpy },
    assertTrustedAppRendererEvent: (candidateEvent: unknown) => {
      if (!trusted || candidateEvent !== event) {
        throw Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' });
      }
    },
    isGhostInstanceId: (value: unknown) => typeof value === 'string' && /^[a-z0-9-]+$/.test(value),
    throwIpcError: (code: string, message: string) => {
      throw Object.assign(new Error(`${code}: ${message}`), { code });
    },
    validateLibraryCandidateLocation,
    toLibraryValidationMessage,
    t: (key: string) => key,
    ownerScopedUserDataPath: (...parts: string[]) => path.join(options.initialUserData, 'owners', 'owner-a', ...parts),
    statfsFreeBytes: async () => options.freeBytes ?? 10 * 1024 * 1024 * 1024,
    activeOwnerScopeKey: () => ownerKey,
    isAppSessionBoundaryPending: () => hold,
    captureGhostMutationOwner: () => {
      if (hold) throw Object.assign(new Error('PRECONDITION_FAILED: session hold'), { code: 'PRECONDITION_FAILED' });
      return { mode: 'cloud', dataOwnerId: 'owner-a', generation: 1 };
    },
    onAppSessionInvalidated: (listener: () => void) => {
      invalidationListeners.add(listener);
      return () => { invalidationListeners.delete(listener); };
    },
  });
  return {
    app,
    event,
    sender,
    dialogSpy,
    pickLocation,
    setTrusted: (next: boolean) => { trusted = next; },
    setDestroyed: (next: boolean) => { destroyed = next; },
    setHold: (next: boolean) => { hold = next; },
    setOwnerKey: (next: string) => { ownerKey = next; },
    invalidateSession: () => { for (const fn of invalidationListeners) fn(); },
  };
}

function setupAttachedFixture(root: string) {
  const appDataDir = path.join(root, 'appData');
  const businessDir = path.join(appDataDir, 'Cindy');
  const externalDir = path.join(root, 'standalone-external');
  fs.mkdirSync(businessDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(externalDir, { recursive: true, mode: 0o700 });
  const layout = prepareAttachedClientDataDir({
    appDataDir,
    profileDir: businessDir,
    region: 'global',
    platform: process.platform === 'linux' ? 'darwin' : process.platform,
    sameDirectoryCutover: true,
  })!;
  expect(layout).not.toBeNull();
  return { appDataDir, businessDir, externalDir, layout };
}

describe('ghosts:library-pick-location attached managed roots and lifecycle guards', () => {
  it('blocks selecting the managed business root, subdirs, symlinks, and case variants under attached G3 mode without writing', async () => {
    const root = makeTempRoot('cindy-pick-attached-biz-');
    const { businessDir, layout } = setupAttachedFixture(root);
    const linkToBusiness = path.join(root, 'link-to-biz');
    fs.symlinkSync(businessDir, linkToBusiness, process.platform === 'win32' ? 'junction' : 'dir');

    const candidates = [
      businessDir,
      path.join(businessDir, 'sneaky-lib'),
      path.join(linkToBusiness, 'nested-via-link'),
    ];
    if (process.platform === 'darwin' || process.platform === 'win32') {
      candidates.push(path.join(path.dirname(businessDir), path.basename(businessDir).toUpperCase(), 'case-sneaky'));
    }

    for (const candidate of candidates) {
      const h = createPickHarness({
        initialUserData: businessDir,
        showOpenDialog: async () => ({ canceled: false, filePaths: [candidate] }),
      });
      applyAttachedClientElectronPaths(h.app, layout);
      const res = await h.pickLocation(h.event, 'mivo-canvas');
      expect(res).toEqual({
        ok: false,
        cancelled: false,
        message: '所选目录位于 Cindy 管理的数据区内;请选择其它位置',
      });
    }
    expect(fs.readdirSync(businessDir)).toEqual([]);
  });

  it('blocks selecting the isolated client root, subdirs, and symlinks under attached G3 mode without writing', async () => {
    const root = makeTempRoot('cindy-pick-attached-iso-');
    const { businessDir, layout } = setupAttachedFixture(root);
    const linkToIsolated = path.join(root, 'link-to-iso');
    fs.symlinkSync(layout.root, linkToIsolated, process.platform === 'win32' ? 'junction' : 'dir');
    const beforeRootEntries = fs.readdirSync(layout.root).sort();
    const beforeSessionEntries = fs.readdirSync(layout.sessionDataDir).sort();

    for (const candidate of [
      layout.root,
      path.join(layout.root, 'sneaky-client-lib'),
      path.join(layout.sessionDataDir, 'nested-session-lib'),
      path.join(linkToIsolated, 'nested-via-iso-link'),
    ]) {
      const h = createPickHarness({
        initialUserData: businessDir,
        showOpenDialog: async () => ({ canceled: false, filePaths: [candidate] }),
      });
      applyAttachedClientElectronPaths(h.app, layout);
      const res = await h.pickLocation(h.event, 'mivo-canvas');
      expect(res).toEqual({
        ok: false,
        cancelled: false,
        message: '所选目录位于 Cindy 管理的数据区内;请选择其它位置',
      });
    }
    expect(fs.readdirSync(layout.root).sort()).toEqual(beforeRootEntries);
    expect(fs.readdirSync(layout.sessionDataDir).sort()).toEqual(beforeSessionEntries);
  });

  it('allows a known legal standalone directory under attached G3 mode and preserves warnings and disk-space failures', async () => {
    const root = makeTempRoot('cindy-pick-attached-ok-');
    const { businessDir, externalDir, layout } = setupAttachedFixture(root);

    const okHarness = createPickHarness({
      initialUserData: businessDir,
      showOpenDialog: async () => ({ canceled: false, filePaths: [externalDir] }),
    });
    applyAttachedClientElectronPaths(okHarness.app, layout);
    const okRes = await okHarness.pickLocation(okHarness.event, 'mivo-canvas');
    expect(okRes).toEqual({ ok: true, candidate: externalDir, warnings: [] });
    expect(fs.readdirSync(externalDir)).toEqual([]);
    expect(fs.readdirSync(businessDir)).toEqual([]);

    const cloudDir = path.join(root, 'Dropbox', 'libs');
    const cloudHarness = createPickHarness({
      initialUserData: businessDir,
      showOpenDialog: async () => ({ canceled: false, filePaths: [cloudDir] }),
    });
    applyAttachedClientElectronPaths(cloudHarness.app, layout);
    const cloudRes = await cloudHarness.pickLocation(cloudHarness.event, 'mivo-canvas');
    expect(cloudRes.ok).toBe(true);
    if (cloudRes.ok) {
      expect(cloudRes.candidate).toBe(cloudDir);
      expect(cloudRes.warnings.length).toBe(1);
    }

    const fullHarness = createPickHarness({
      initialUserData: businessDir,
      showOpenDialog: async () => ({ canceled: false, filePaths: [externalDir] }),
      freeBytes: 1024,
    });
    applyAttachedClientElectronPaths(fullHarness.app, layout);
    const fullRes = await fullHarness.pickLocation(fullHarness.event, 'mivo-canvas');
    expect(fullRes).toEqual({
      ok: false,
      cancelled: false,
      message: '目标磁盘剩余空间不足(至少 256 MiB)',
    });
  });

  it('preserves normal desktop and Linux standalone target managed-root protection and legal standalone acceptance', async () => {
    const root = makeTempRoot('cindy-pick-normal-linux-');
    const normalUserData = path.join(root, 'Cindy');
    const linuxTarget = path.join(root, 'CindyHost', 'global');
    const externalDir = path.join(root, 'legal-external');
    fs.mkdirSync(normalUserData, { recursive: true, mode: 0o700 });
    fs.mkdirSync(linuxTarget, { recursive: true, mode: 0o700 });
    fs.mkdirSync(externalDir, { recursive: true, mode: 0o700 });

    const linuxLayout = prepareAttachedClientDataDir({
      appDataDir: root,
      profileDir: normalUserData,
      region: 'global',
      platform: 'linux',
      sameDirectoryCutover: true,
    });
    expect(linuxLayout).toBeNull();
    expect(getActiveAttachedClientData()).toBeNull();

    for (const [label, userDataDir] of [
      ['normal', normalUserData],
      ['linux-standalone', linuxTarget],
    ] as const) {
      const linkToRoot = path.join(root, `link-${label}`);
      fs.symlinkSync(userDataDir, linkToRoot, process.platform === 'win32' ? 'junction' : 'dir');
      for (const forbidden of [
        userDataDir,
        path.join(userDataDir, 'nested-inside'),
        path.join(linkToRoot, 'nested-via-link'),
      ]) {
        const blocked = createPickHarness({
          initialUserData: userDataDir,
          showOpenDialog: async () => ({ canceled: false, filePaths: [forbidden] }),
        });
        const res = await blocked.pickLocation(blocked.event, 'mivo-canvas');
        expect(res).toEqual({
          ok: false,
          cancelled: false,
          message: '所选目录位于 Cindy 管理的数据区内;请选择其它位置',
        });
      }
      expect(fs.readdirSync(userDataDir)).toEqual([]);

      const allowed = createPickHarness({
        initialUserData: userDataDir,
        showOpenDialog: async () => ({ canceled: false, filePaths: [externalDir] }),
      });
      const ok = await allowed.pickLocation(allowed.event, 'mivo-canvas');
      expect(ok).toEqual({ ok: true, candidate: externalDir, warnings: [] });
      expect(fs.readdirSync(externalDir)).toEqual([]);
    }
  });

  it('keeps standalone selection working when userData is a symlink or junction to the real profile', async () => {
    const root = makeTempRoot('cindy-pick-standalone-link-');
    const realProfile = path.join(root, 'real-profile');
    const linkedProfile = path.join(root, 'linked-profile');
    const externalDir = path.join(root, 'legal-external');
    fs.mkdirSync(realProfile, { recursive: true, mode: 0o700 });
    fs.mkdirSync(externalDir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(realProfile, linkedProfile, process.platform === 'win32' ? 'junction' : 'dir');
    expect(getActiveAttachedClientData()).toBeNull();

    const allowed = createPickHarness({
      initialUserData: linkedProfile,
      showOpenDialog: async () => ({ canceled: false, filePaths: [externalDir] }),
    });
    expect(await allowed.pickLocation(allowed.event, 'mivo-canvas')).toEqual({ ok: true, candidate: externalDir, warnings: [] });

    for (const forbidden of [realProfile, path.join(realProfile, 'nested'), path.join(linkedProfile, 'nested')]) {
      const blocked = createPickHarness({
        initialUserData: linkedProfile,
        showOpenDialog: async () => ({ canceled: false, filePaths: [forbidden] }),
      });
      expect(await blocked.pickLocation(blocked.event, 'mivo-canvas')).toEqual({
        ok: false,
        cancelled: false,
        message: '所选目录位于 Cindy 管理的数据区内;请选择其它位置',
      });
    }
    expect(fs.readdirSync(realProfile)).toEqual([]);
  });

  it('handles cancellation, invalid plugin id, and untrusted renderer without touching disk', async () => {
    const root = makeTempRoot('cindy-pick-cancel-');
    const { businessDir, externalDir, layout } = setupAttachedFixture(root);
    const probeTarget = path.join(externalDir, 'never-created');

    for (const dialogResult of [
      { canceled: true, filePaths: [] },
      { canceled: false, filePaths: [] },
    ]) {
      const h = createPickHarness({
        initialUserData: businessDir,
        showOpenDialog: async () => dialogResult,
      });
      applyAttachedClientElectronPaths(h.app, layout);
      await expect(h.pickLocation(h.event, 'mivo-canvas')).resolves.toEqual({ ok: false, cancelled: true });
    }

    const badId = createPickHarness({
      initialUserData: businessDir,
      showOpenDialog: async () => ({ canceled: false, filePaths: [probeTarget] }),
    });
    applyAttachedClientElectronPaths(badId.app, layout);
    await expect(badId.pickLocation(badId.event, '../escape')).rejects.toThrow('INVALID_PARAMS');
    expect(badId.dialogSpy).not.toHaveBeenCalled();

    const untrusted = createPickHarness({
      initialUserData: businessDir,
      showOpenDialog: async () => ({ canceled: false, filePaths: [probeTarget] }),
    });
    applyAttachedClientElectronPaths(untrusted.app, layout);
    untrusted.setTrusted(false);
    await expect(untrusted.pickLocation(untrusted.event, 'mivo-canvas')).rejects.toThrow('PERMISSION_DENIED');
    expect(untrusted.dialogSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(probeTarget)).toBe(false);
  });

  it.each([
    'business-replaced-before',
    'business-replaced-during',
    'isolated-replaced-during',
    'userData-drifted',
    'standalone-userData-replaced-during',
  ] as const)(
    'fails closed on directory change (%s) without creating probe files',
    async (scenario) => {
      const root = makeTempRoot(`cindy-pick-dir-${scenario}-`);
      const { businessDir, externalDir, layout } = setupAttachedFixture(root);
      const driftedDir = path.join(root, 'drifted-user-data');
      fs.mkdirSync(driftedDir, { recursive: true, mode: 0o700 });
      const target = path.join(externalDir, 'must-not-exist');
      const movedAway = path.join(root, 'moved-away');

      const replaceDir = (dir: string) => {
        fs.renameSync(dir, movedAway);
        fs.mkdirSync(dir, { mode: 0o700 });
      };

      if (scenario === 'business-replaced-before') {
        replaceDir(businessDir);
      }

      const h = createPickHarness({
        initialUserData: businessDir,
        showOpenDialog: async () => {
          if (scenario === 'business-replaced-during' || scenario === 'standalone-userData-replaced-during') {
            replaceDir(businessDir);
          }
          if (scenario === 'isolated-replaced-during') replaceDir(layout.root);
          if (scenario === 'userData-drifted') h.app.setPath('userData', driftedDir);
          return { canceled: false, filePaths: [target] };
        },
      });
      if (scenario !== 'standalone-userData-replaced-during') {
        applyAttachedClientElectronPaths(h.app, layout);
      }

      const expectedError = (scenario === 'isolated-replaced-during' || scenario === 'standalone-userData-replaced-during')
        ? /\[PRECONDITION_FAILED\] Library directory changed/
        : /HANDOVER_UNVERIFIED/;
      await expect(h.pickLocation(h.event, 'mivo-canvas')).rejects.toThrow(expectedError);
      if (scenario === 'business-replaced-before') {
        expect(h.dialogSpy).not.toHaveBeenCalled();
      } else {
        expect(h.dialogSpy).toHaveBeenCalledTimes(1);
      }
      expect(fs.existsSync(target)).toBe(false);
      expect(fs.readdirSync(externalDir)).toEqual([]);
    },
  );

  it('rejects candidate swapped to a symlink into business root between pre-check and probe open', async () => {
    const root = makeTempRoot('cindy-pick-toctou-');
    const { businessDir, externalDir, layout } = setupAttachedFixture(root);
    const candidate = path.join(externalDir, 'swap-me');

    const realMkdir = fs.promises.mkdir.bind(fs.promises);
    let swapped = false;
    vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (targetPath, opts) => {
      if (!swapped && String(targetPath) === candidate) {
        swapped = true;
        fs.symlinkSync(businessDir, candidate, process.platform === 'win32' ? 'junction' : 'dir');
        return undefined;
      }
      return realMkdir(targetPath, opts);
    });

    const h = createPickHarness({
      initialUserData: businessDir,
      showOpenDialog: async () => ({ canceled: false, filePaths: [candidate] }),
    });
    applyAttachedClientElectronPaths(h.app, layout);
    const res = await h.pickLocation(h.event, 'mivo-canvas');
    expect(swapped).toBe(true);
    expect(res).toEqual({
      ok: false,
      cancelled: false,
      message: '所选目录位于 Cindy 管理的数据区内;请选择其它位置',
    });
    expect(fs.readdirSync(businessDir)).toEqual([]);
  });

  it.each([
    'hold-before',
    'hold-during-dialog',
    'owner-switch-during-dialog',
    'session-invalidated-during-dialog',
    'window-destroyed-during-dialog',
    'window-navigated-during-dialog',
    'sender-untrusted-during-dialog',
    'hold-during-probe',
  ] as const)('fails closed on loss of authority (%s) without writing or returning a stale pick', async (scenario) => {
    const root = makeTempRoot(`cindy-pick-auth-${scenario}-`);
    const { businessDir, externalDir, layout } = setupAttachedFixture(root);
    const target = path.join(externalDir, 'auth-must-not-write');

    const h = createPickHarness({
      initialUserData: businessDir,
      showOpenDialog: async () => {
        if (scenario === 'hold-during-dialog') h.setHold(true);
        if (scenario === 'owner-switch-during-dialog') h.setOwnerKey('cloud:owner-b:2');
        if (scenario === 'session-invalidated-during-dialog') h.invalidateSession();
        if (scenario === 'window-destroyed-during-dialog') h.setDestroyed(true);
        if (scenario === 'window-navigated-during-dialog') {
          h.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
        }
        if (scenario === 'sender-untrusted-during-dialog') h.setTrusted(false);
        return { canceled: false, filePaths: [target] };
      },
    });
    applyAttachedClientElectronPaths(h.app, layout);
    if (scenario === 'hold-before') h.setHold(true);

    const openSpy = vi.spyOn(fs.promises, 'open');
    if (scenario === 'hold-during-probe') {
      const realMkdir = fs.promises.mkdir.bind(fs.promises);
      vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (targetPath, opts) => {
        const res = await realMkdir(targetPath, opts);
        if (String(targetPath) === target) h.setHold(true);
        return res;
      });
    }

    const expectedError = scenario === 'sender-untrusted-during-dialog'
      ? /PERMISSION_DENIED/
      : /PRECONDITION_FAILED/;
    await expect(h.pickLocation(h.event, 'mivo-canvas')).rejects.toThrow(expectedError);
    if (scenario === 'hold-before') {
      expect(h.dialogSpy).not.toHaveBeenCalled();
    } else {
      expect(h.dialogSpy).toHaveBeenCalledTimes(1);
    }
    expect(openSpy).not.toHaveBeenCalled();
    if (scenario !== 'hold-during-probe') {
      expect(fs.existsSync(target)).toBe(false);
    } else {
      expect(fs.readdirSync(target)).toEqual([]);
    }
    expect(fs.readdirSync(businessDir)).toEqual([]);
  });

  it.each([
    'hold-during-postMkdir-realpath',
    'owner-switch-during-postMkdir-realpath',
    'window-destroyed-during-postMkdir-realpath',
    'sender-untrusted-during-postMkdir-realpath',
    'layout-root-replaced-during-postMkdir-last-realpath',
  ] as const)(
    'rechecks authority after postMkdir managed-root realpath (%s) before opening probe',
    async (scenario) => {
      const root = makeTempRoot(`cindy-pick-postmkdir-${scenario}-`);
      const { businessDir, externalDir, layout } = setupAttachedFixture(root);
      const target = path.join(externalDir, 'postmkdir-must-not-probe');
      const movedAway = path.join(root, 'moved-layout-root');

      const h = createPickHarness({
        initialUserData: businessDir,
        showOpenDialog: async () => ({ canceled: false, filePaths: [target] }),
      });
      applyAttachedClientElectronPaths(h.app, layout);

      let mkdirDone = false;
      const realMkdir = fs.promises.mkdir.bind(fs.promises);
      vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (targetPath, opts) => {
        const res = await realMkdir(targetPath, opts);
        if (String(targetPath) === target) mkdirDone = true;
        return res;
      });

      let postMkdirRealpathCount = 0;
      let triggered = false;
      const realRealpath = fs.promises.realpath.bind(fs.promises);
      vi.spyOn(fs.promises, 'realpath').mockImplementation((async (p: fs.PathLike, opts?: unknown) => {
        const res = await realRealpath(p, opts as never);
        if (mkdirDone && !triggered) {
          postMkdirRealpathCount += 1;
          if (postMkdirRealpathCount === 3) {
            triggered = true;
            if (scenario === 'hold-during-postMkdir-realpath') h.setHold(true);
            if (scenario === 'owner-switch-during-postMkdir-realpath') h.setOwnerKey('cloud:owner-b:2');
            if (scenario === 'window-destroyed-during-postMkdir-realpath') h.setDestroyed(true);
            if (scenario === 'sender-untrusted-during-postMkdir-realpath') h.setTrusted(false);
            if (scenario === 'layout-root-replaced-during-postMkdir-last-realpath') {
              fs.renameSync(layout.root, movedAway);
              fs.mkdirSync(layout.root, { mode: 0o700 });
            }
          }
        }
        return res;
      }) as typeof fs.promises.realpath);

      const openSpy = vi.spyOn(fs.promises, 'open');
      const expectedError = scenario === 'sender-untrusted-during-postMkdir-realpath'
        ? /PERMISSION_DENIED/
        : scenario === 'layout-root-replaced-during-postMkdir-last-realpath'
          ? /\[PRECONDITION_FAILED\] Library directory changed/
          : /PRECONDITION_FAILED/;

      await expect(h.pickLocation(h.event, 'mivo-canvas')).rejects.toThrow(expectedError);
      expect(triggered).toBe(true);
      expect(openSpy).not.toHaveBeenCalled();
      expect(fs.readdirSync(target)).toEqual([]);
      expect(fs.readdirSync(businessDir)).toEqual([]);
    },
  );

  it('cleans up a legitimately opened probe and still rejects if authority is lost during open', async () => {
    const root = makeTempRoot('cindy-pick-cleanup-after-open-');
    const { businessDir, externalDir, layout } = setupAttachedFixture(root);
    const target = path.join(externalDir, 'cleanup-on-late-hold');

    const h = createPickHarness({
      initialUserData: businessDir,
      showOpenDialog: async () => ({ canceled: false, filePaths: [target] }),
    });
    applyAttachedClientElectronPaths(h.app, layout);

    const realOpen = fs.promises.open.bind(fs.promises);
    let openedProbe: string | null = null;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (filePath, ...rest) => {
      const fh = await realOpen(filePath, ...rest);
      const p = String(filePath);
      if (path.basename(p).startsWith('.cindy-probe-')) {
        openedProbe = p;
        h.setHold(true);
      }
      return fh;
    });

    await expect(h.pickLocation(h.event, 'mivo-canvas')).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(openedProbe).not.toBeNull();
    expect(fs.existsSync(openedProbe!)).toBe(false);
    expect(fs.readdirSync(target)).toEqual([]);
    expect(fs.readdirSync(businessDir)).toEqual([]);
  });
});
