import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyAttachedClientElectronPaths,
  prepareAttachedClientDataDir,
  resetAttachedClientDataForTest,
} from '../../attachedClientDataCore.js';
import { createFileCallerCapture } from '../../cindy-files/localFileActionsCore.js';
import {
  answerHostLibraryPickWindow,
  collectVerifiedLibraryManagedRoots,
  installHostLibraryPickWindow,
  invokeHostLibraryPickWindow,
} from '../hostLibraryPickWindowCore.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeFakeWindow() {
  const frame = { parent: null, detached: false, isDestroyed: () => false };
  const sender = Object.assign(new EventEmitter(), {
    id: 41,
    mainFrame: frame,
    isDestroyed: () => false,
  });
  const event = { sender, senderFrame: frame } as unknown as Parameters<typeof invokeHostLibraryPickWindow>[0];
  return { frame, sender, event };
}

describe('hostLibraryPickWindowCore', () => {
  const dirs: string[] = [];

  afterEach(() => {
    installHostLibraryPickWindow(undefined);
    resetAttachedClientDataForTest();
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('canonicalizes symlinked parent aliases, verifies physical identity, and consumes ticket once', async () => {
    const root = makeTempDir('cindy-lib-pick-');
    dirs.push(root);
    const managed = path.join(root, 'managed');
    const target = path.join(root, 'real-parent', 'chosen');
    const aliasParent = path.join(root, 'alias-parent');
    fs.mkdirSync(managed, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(path.join(root, 'real-parent'), aliasParent, 'dir');

    const { event } = makeFakeWindow();
    const docAbort = new AbortController();
    let owner: string | null = '1\0owner-a';
    installHostLibraryPickWindow({
      capture: createFileCallerCapture(() => owner, () => {}),
      managedRoots: () => [managed],
      async pickDirectory() {
        return path.join(aliasParent, 'chosen');
      },
    });

    let capturedTicket = '';
    const result = await invokeHostLibraryPickWindow(
      event,
      { id: 'doc-1', signal: docAbort.signal },
      ['_ns__acme__hello'],
      () => true,
      async (ghostId, ticket) => {
        capturedTicket = ticket;
        const reply = await answerHostLibraryPickWindow(
          { method: 'library.pick', ticket, document: 'doc-1', ghostId },
          new AbortController().signal,
        ) as { cancelled: boolean; candidate: string; physical: string; managedRoots: string[] };
        expect(reply.cancelled).toBe(false);
        expect(reply.candidate).toBe(target);
        expect(reply.managedRoots).toEqual([managed]);
        const stat = fs.lstatSync(target, { bigint: true });
        expect(reply.physical).toBe([stat.dev, stat.ino, stat.birthtimeNs].join('/'));
        await expect(
          answerHostLibraryPickWindow(
            { method: 'library.pick', ticket, document: 'doc-1', ghostId },
            new AbortController().signal,
          ),
        ).rejects.toThrow(/PRECONDITION_FAILED/);
        return { ok: true, candidate: reply.candidate, warnings: [] };
      },
    );

    expect(capturedTicket).toMatch(/^[0-9a-f-]{36}$/i);
    expect(result).toEqual({ ok: true, candidate: target, warnings: [] });
  });

  it('rejects symlink leaf directory, mismatched document, owner change, and forged host replies', async () => {
    const root = makeTempDir('cindy-lib-pick-guard-');
    dirs.push(root);
    const managed = path.join(root, 'managed');
    const realTarget = path.join(root, 'real');
    const symlinkLeaf = path.join(root, 'leaf-link');
    fs.mkdirSync(managed, { recursive: true });
    fs.mkdirSync(realTarget, { recursive: true });
    fs.symlinkSync(realTarget, symlinkLeaf, 'dir');

    const { event } = makeFakeWindow();
    const docAbort = new AbortController();
    let owner: string | null = '1\0owner-a';
    let onOwnerBoundary: (() => void) | undefined;
    let pickValue: string | null = symlinkLeaf;
    installHostLibraryPickWindow({
      capture: createFileCallerCapture(() => owner, listener => { onOwnerBoundary = listener; }),
      managedRoots: () => [managed],
      async pickDirectory() {
        return pickValue;
      },
    });

    await expect(
      invokeHostLibraryPickWindow(
        event,
        { id: 'doc-1', signal: docAbort.signal },
        ['_ns__acme__hello'],
        () => true,
        async (ghostId, ticket) => {
          await answerHostLibraryPickWindow(
            { method: 'library.pick', ticket, document: 'doc-1', ghostId },
            new AbortController().signal,
          );
          return { ok: true, candidate: realTarget };
        },
      ),
    ).rejects.toThrow(/PRECONDITION_FAILED/);

    pickValue = realTarget;
    await expect(
      invokeHostLibraryPickWindow(
        event,
        { id: 'doc-1', signal: docAbort.signal },
        ['_ns__acme__hello'],
        () => true,
        async (ghostId, ticket) => {
          await answerHostLibraryPickWindow(
            { method: 'library.pick', ticket, document: 'wrong-doc', ghostId },
            new AbortController().signal,
          );
          return { ok: true, candidate: realTarget };
        },
      ),
    ).rejects.toThrow(/PRECONDITION_FAILED/);

    await expect(
      invokeHostLibraryPickWindow(
        event,
        { id: 'doc-1', signal: docAbort.signal },
        ['_ns__acme__hello'],
        () => true,
        async () => ({ ok: true, candidate: realTarget }),
      ),
    ).rejects.toThrow(/PRECONDITION_FAILED/);

    await expect(
      invokeHostLibraryPickWindow(
        event,
        { id: 'doc-1', signal: docAbort.signal },
        ['_ns__acme__hello'],
        () => true,
        async (ghostId, ticket) => {
          owner = '2\0owner-b';
          onOwnerBoundary?.();
          await answerHostLibraryPickWindow(
            { method: 'library.pick', ticket, document: 'doc-1', ghostId },
            new AbortController().signal,
          );
          return { ok: true, candidate: realTarget };
        },
      ),
    ).rejects.toThrow(/Calling document changed|File action expired|PRECONDITION_FAILED/);
  });

  it('collects and re-verifies attached client managed roots and fails closed on replacement', () => {
    const root = makeTempDir('cindy-lib-roots-');
    dirs.push(root);
    const appData = path.join(root, 'appData');
    const profileDir = path.join(root, 'Cindy');
    fs.mkdirSync(appData, { recursive: true });
    fs.mkdirSync(profileDir, { recursive: true });
    if (process.platform === 'linux') {
      expect(collectVerifiedLibraryManagedRoots(profileDir, null)).toEqual([profileDir]);
      return;
    }
    const layout = prepareAttachedClientDataDir({
      appDataDir: appData,
      profileDir,
      region: 'global',
      platform: process.platform,
      sameDirectoryCutover: true,
    });
    expect(layout).not.toBeNull();
    let userData = profileDir;
    applyAttachedClientElectronPaths({
      setPath(name, value) {
        if (name === 'userData') userData = value;
      },
    }, layout!);

    const roots = collectVerifiedLibraryManagedRoots(userData);
    expect(roots).toContain(layout!.profileDir);
    expect(roots).toContain(layout!.root);
    expect(roots).toContain(userData);

    const moved = `${layout!.root}-moved`;
    fs.renameSync(layout!.root, moved);
    fs.symlinkSync(moved, layout!.root, 'dir');
    expect(() => collectVerifiedLibraryManagedRoots(userData)).toThrow(/PRECONDITION_FAILED/);
  });

  it('returns cancelled cleanly when user cancels native dialog', async () => {
    const root = makeTempDir('cindy-lib-cancel-');
    dirs.push(root);
    const managed = path.join(root, 'managed');
    fs.mkdirSync(managed, { recursive: true });
    const { event } = makeFakeWindow();
    installHostLibraryPickWindow({
      capture: createFileCallerCapture(() => '1\0owner-a', () => {}),
      managedRoots: () => [managed],
      async pickDirectory() {
        return null;
      },
    });
    const res = await invokeHostLibraryPickWindow(
      event,
      { id: 'doc-c', signal: new AbortController().signal },
      ['_ns__acme__hello'],
      () => true,
      async (ghostId, ticket) => {
        const reply = await answerHostLibraryPickWindow(
          { method: 'library.pick', ticket, document: 'doc-c', ghostId },
          new AbortController().signal,
        );
        expect(reply).toEqual({ cancelled: true });
        return { ok: false, cancelled: true };
      },
    );
    expect(res).toEqual({ ok: false, cancelled: true });
  });
});
