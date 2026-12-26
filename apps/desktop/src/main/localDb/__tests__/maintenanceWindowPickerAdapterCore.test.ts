import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  createMaintenanceWindowPickerBridge,
  isMaintenanceDirectoryPickerChannel,
  maintenanceDirectoryPickerPurpose,
  type MaintenancePickerFrameLike,
  type MaintenancePickerSenderLike,
  type MaintenancePickerWindowLike,
} from '../maintenanceWindowPickerAdapterCore.js';

interface SimFrame extends MaintenancePickerFrameLike {
  parent: unknown;
  detached: boolean;
  url: string;
  destroyed: boolean;
}

interface SimSender extends MaintenancePickerSenderLike {
  mainFrame: SimFrame | null;
  destroyed: boolean;
}

interface SimWindow extends MaintenancePickerWindowLike<SimSender> {
  id: number;
  webContents: SimSender;
  destroyed: boolean;
}

function makeSimulatedWindow(id: number, url: string): {
  win: SimWindow;
  sender: SimSender;
  frame: SimFrame;
} {
  const frame: SimFrame = {
    parent: null,
    detached: false,
    url,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
  };
  const sender: SimSender = {
    mainFrame: frame,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
  };
  const win: SimWindow = {
    id,
    webContents: sender,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
  };
  return { win, sender, frame };
}

describe('maintenanceWindowPickerAdapterCore', () => {
  it('identifies only the workspace target and database backup picker channels, each with its own purpose', () => {
    expect(isMaintenanceDirectoryPickerChannel('local-db:bots:workspace-migration:choose-target')).toBe(true);
    expect(isMaintenanceDirectoryPickerChannel('local-db:maintenance:choose-backup-directory')).toBe(true);
    expect(isMaintenanceDirectoryPickerChannel('local-db:maintenance:schedule')).toBe(false);
    expect(isMaintenanceDirectoryPickerChannel('local-db:bots:workspace-migration:schedule')).toBe(false);
    expect(isMaintenanceDirectoryPickerChannel('constructor')).toBe(false);
    expect(maintenanceDirectoryPickerPurpose('local-db:bots:workspace-migration:choose-target')).toBe('workspace-migration');
    expect(maintenanceDirectoryPickerPurpose('local-db:maintenance:choose-backup-directory')).toBe('database-backup');
    expect(() => maintenanceDirectoryPickerPurpose('local-db:maintenance:schedule')).toThrow(/PERMISSION_DENIED|picker channel/);
  });

  it('serves a platform request only for the purpose of the window call in flight and never lends a buddy to a database backup', async () => {
    const main = makeSimulatedWindow(303, 'https://app.cindy.local/index.html');
    const owner = { ownerId: 'owner-a', ownerGeneration: 5 };
    const titles: string[] = [];
    const bridge = createMaintenanceWindowPickerBridge({
      readOwner: () => owner,
      isBoundaryPending: () => false,
      resolveMainWindow: () => main.win,
      isSecondaryWindow: () => false,
      isTrustedWindow: () => true,
      isMainShellUrl: (url) => url === 'https://app.cindy.local/index.html',
      windowFromSender: (s) => (s === main.sender ? main.win : null),
      async showOpenDialog(_win, options) {
        titles.push(options.title);
        return { canceled: false, filePaths: ['/tmp/chosen-backup'] };
      },
      resolveTitle: (purpose) => `Choose ${purpose}`,
    });
    const request = (purpose: string, documentId: string, extra: Record<string, unknown> = {}) => ({
      method: 'maintenance.chooseDirectory',
      nonce: randomUUID(),
      purpose,
      documentId,
      ...owner,
      ...extra,
    });
    const event = { sender: main.sender, senderFrame: main.frame };
    const signal = new AbortController().signal;

    const backupDoc = { id: 'doc-backup', signal: new AbortController().signal };
    const backup = await bridge.withDocumentWindow(event, backupDoc, async () => {
      await expect(bridge.handlePlatformRequest(request('workspace-migration', backupDoc.id, { botId: 'buddy-1' }), owner, signal))
        .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      await expect(bridge.handlePlatformRequest(request('database-backup', backupDoc.id, { botId: 'buddy-1' }), owner, signal))
        .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      return bridge.handlePlatformRequest(request('database-backup', backupDoc.id), owner, signal);
    }, 'database-backup');
    expect(backup).toMatchObject({ cancelled: false, directory: '/tmp/chosen-backup', windowRole: 'main' });

    const workspaceDoc = { id: 'doc-workspace', signal: new AbortController().signal };
    await bridge.withDocumentWindow(event, workspaceDoc, async () => {
      await expect(bridge.handlePlatformRequest(request('database-backup', workspaceDoc.id), owner, signal))
        .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    });
    await expect(bridge.handlePlatformRequest(request('database-backup', backupDoc.id), owner, signal))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(titles).toEqual(['Choose database-backup']);
  });

  it('binds main and secondary BrowserWindows with title selection, cancel handling, and cleanup', async () => {
    const main = makeSimulatedWindow(101, 'https://app.cindy.local/index.html');
    const secondary = makeSimulatedWindow(202, 'https://app.cindy.local/index.html?secondaryWindow=1');
    const senderMap = new Map<SimSender, SimWindow>([
      [main.sender, main.win],
      [secondary.sender, secondary.win],
    ]);
    const owner = { ownerId: 'owner-a', ownerGeneration: 3 };
    const dialogs: Array<{ windowId: number; title: string }> = [];
    const bridge = createMaintenanceWindowPickerBridge({
      readOwner: () => owner,
      isBoundaryPending: () => false,
      resolveMainWindow: () => main.win,
      isSecondaryWindow: (w) => w === secondary.win,
      isTrustedWindow: () => true,
      isMainShellUrl: (url) => url === 'https://app.cindy.local/index.html',
      windowFromSender: (s) => senderMap.get(s) ?? null,
      async showOpenDialog(win, options) {
        dialogs.push({ windowId: win.id, title: options.title });
        if (win.id === 101) {
          return { canceled: false, filePaths: ['/tmp/chosen-workspace'] };
        }
        return { canceled: true, filePaths: [] };
      },
      resolveTitle: (purpose) => `Choose ${purpose} target`,
    });

    const mainDoc = { id: 'doc-main', signal: new AbortController().signal };
    const mainNonce = randomUUID();
    const mainReply = await bridge.withDocumentWindow(
      { sender: main.sender, senderFrame: main.frame },
      mainDoc,
      () =>
        bridge.handlePlatformRequest(
          {
            method: 'maintenance.chooseDirectory',
            nonce: mainNonce,
            purpose: 'workspace-migration',
            documentId: mainDoc.id,
            ownerId: owner.ownerId,
            ownerGeneration: owner.ownerGeneration,
            botId: 'bot-main',
          },
          owner,
          new AbortController().signal,
        ),
    );
    expect(mainReply).toEqual({
      nonce: mainNonce,
      ownerId: 'owner-a',
      ownerGeneration: 3,
      documentId: 'doc-main',
      windowId: '101',
      windowRole: 'main',
      cancelled: false,
      directory: '/tmp/chosen-workspace',
    });

    await expect(
      bridge.handlePlatformRequest(
        {
          method: 'maintenance.chooseDirectory',
          nonce: randomUUID(),
          purpose: 'workspace-migration',
          documentId: mainDoc.id,
          ownerId: owner.ownerId,
          ownerGeneration: owner.ownerGeneration,
          botId: 'bot-main',
        },
        owner,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    const secDoc = { id: 'doc-sec', signal: new AbortController().signal };
    const secNonce = randomUUID();
    const secReply = await bridge.withDocumentWindow(
      { sender: secondary.sender, senderFrame: secondary.frame },
      secDoc,
      () =>
        bridge.handlePlatformRequest(
          {
            method: 'maintenance.chooseDirectory',
            nonce: secNonce,
            purpose: 'workspace-migration',
            documentId: secDoc.id,
            ownerId: owner.ownerId,
            ownerGeneration: owner.ownerGeneration,
            botId: 'bot-1',
          },
          owner,
          new AbortController().signal,
        ),
    );
    expect(secReply).toEqual({
      nonce: secNonce,
      ownerId: 'owner-a',
      ownerGeneration: 3,
      documentId: 'doc-sec',
      windowId: '202',
      windowRole: 'secondary',
      cancelled: true,
      directory: null,
    });
    expect(dialogs).toEqual([
      { windowId: 101, title: 'Choose workspace-migration target' },
      { windowId: 202, title: 'Choose workspace-migration target' },
    ]);
  });

  it('rejects mid-dialog owner generation drift, window replacement, navigation, and untrusted callers', async () => {
    const main = makeSimulatedWindow(301, 'https://app.cindy.local/index.html');
    const replacement = makeSimulatedWindow(302, 'https://app.cindy.local/index.html');
    const senderMap = new Map<SimSender, SimWindow>([[main.sender, main.win]]);
    let currentMain: SimWindow | null = main.win;
    let owner = { ownerId: 'owner-a', ownerGeneration: 5 };
    let boundary = false;
    let trusted = true;
    let onDialogOpened: (() => void) | undefined;
    const dialogSpy = vi.fn(async () => {
      onDialogOpened?.();
      return { canceled: false, filePaths: ['/tmp/stale-dir'] };
    });

    const bridge = createMaintenanceWindowPickerBridge({
      readOwner: () => owner,
      isBoundaryPending: () => boundary,
      resolveMainWindow: () => currentMain,
      isSecondaryWindow: () => false,
      isTrustedWindow: () => trusted,
      isMainShellUrl: (url) => url === 'https://app.cindy.local/index.html',
      windowFromSender: (s) => senderMap.get(s) ?? null,
      showOpenDialog: dialogSpy,
      resolveTitle: () => 'Choose Workspace Target',
    });

    const runWithMutation = async (mutate: () => void) => {
      onDialogOpened = mutate;
      const doc = { id: `doc-${randomUUID()}`, signal: new AbortController().signal };
      return bridge.withDocumentWindow({ sender: main.sender, senderFrame: main.frame }, doc, () =>
        bridge.handlePlatformRequest(
          {
            method: 'maintenance.chooseDirectory',
            nonce: randomUUID(),
            purpose: 'workspace-migration',
            documentId: doc.id,
            ownerId: owner.ownerId,
            ownerGeneration: owner.ownerGeneration,
            botId: 'bot-1',
          },
          owner,
          new AbortController().signal,
        ),
      );
    };

    await expect(
      runWithMutation(() => {
        currentMain = replacement.win;
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    currentMain = main.win;

    await expect(
      runWithMutation(() => {
        owner = { ownerId: 'owner-a', ownerGeneration: 6 };
      }),
    ).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    owner = { ownerId: 'owner-a', ownerGeneration: 5 };

    await expect(
      runWithMutation(() => {
        main.frame.url = 'https://evil.example/phish';
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    main.frame.url = 'https://app.cindy.local/index.html';

    await expect(
      runWithMutation(() => {
        boundary = true;
      }),
    ).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    boundary = false;

    const subFrame: SimFrame = {
      parent: main.frame,
      detached: false,
      url: 'https://app.cindy.local/index.html',
      destroyed: false,
      isDestroyed: () => false,
    };
    await expect(
      bridge.withDocumentWindow(
        { sender: main.sender, senderFrame: subFrame },
        { id: 'doc-sub', signal: new AbortController().signal },
        async () => 'never',
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    trusted = false;
    await expect(
      bridge.withDocumentWindow(
        { sender: main.sender, senderFrame: main.frame },
        { id: 'doc-untrusted', signal: new AbortController().signal },
        async () => 'never',
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});
