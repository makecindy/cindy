import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CARD_MAIL_ATTACHMENT_MAX_BYTES,
  pickCardMailAttachmentFile,
} from '../cardMailAttachmentPickerCore.js';
import {
  installCardMailAttachmentPickerWindow,
  invokeCardActionWithMailPicker,
  type CardActionHostEnvelope,
} from '../cardMailAttachmentWindowCore.js';

function makeTempDir() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'card-mail-picker-')));
}

function makeFakeWindow() {
  const frame = {
    detached: false,
    parent: null as unknown,
    isDestroyed: () => false,
  };
  const webContents = {
    mainFrame: frame,
    isDestroyed: () => false,
  };
  const win = {
    webContents,
    isDestroyed: () => false,
  } as unknown as BrowserWindow;
  const event = {
    sender: webContents,
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
  return { frame, webContents, win, event };
}

describe('cardMailAttachmentPickerCore and cardMailAttachmentWindowCore', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    installCardMailAttachmentPickerWindow(undefined);
    for (const dir of cleanupDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates regular files, inline image extensions, symlinks, oversize files and frame detachment', async () => {
    const dir = makeTempDir();
    cleanupDirs.push(dir);
    const notePath = path.join(dir, 'report.pdf');
    const imagePath = path.join(dir, 'photo.png');
    const symlinkPath = path.join(dir, 'link.pdf');
    fs.writeFileSync(notePath, 'hello attachment');
    fs.writeFileSync(imagePath, 'png-bytes');
    fs.symlinkSync(notePath, symlinkPath);

    const { win, frame } = makeFakeWindow();
    const cancelled = await pickCardMailAttachmentFile('doc-1', win, false, () => {}, {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    });
    expect(cancelled).toBeNull();

    const picked = await pickCardMailAttachmentFile('doc-1', win, false, () => {}, {
      showOpenDialog: async (original, options) => {
        expect(original).toBe(win);
        expect(options).toEqual({ properties: ['openFile'] });
        return { canceled: false, filePaths: [notePath] };
      },
    });
    expect(picked).toMatchObject({ document: 'doc-1', file: notePath, size: String(Buffer.byteLength('hello attachment')) });

    const pickedInline = await pickCardMailAttachmentFile('doc-1', win, true, () => {}, {
      showOpenDialog: async (_original, options) => {
        expect(options.filters).toEqual([{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }]);
        return { canceled: false, filePaths: [imagePath] };
      },
    });
    expect(pickedInline?.file).toBe(imagePath);

    await expect(pickCardMailAttachmentFile('doc-1', win, true, () => {}, {
      showOpenDialog: async () => ({ canceled: false, filePaths: [notePath] }),
    })).rejects.toThrow(/image attachment/i);

    await expect(pickCardMailAttachmentFile('doc-1', win, false, () => {}, {
      showOpenDialog: async () => ({ canceled: false, filePaths: [symlinkPath] }),
    })).rejects.toThrow(/regular attachment/i);

    await expect(pickCardMailAttachmentFile('doc-1', win, false, () => {}, {
      showOpenDialog: async () => ({ canceled: false, filePaths: [notePath, imagePath] }),
    })).rejects.toThrow(/one local attachment/i);

    const bigPath = path.join(dir, 'big.bin');
    fs.writeFileSync(bigPath, '');
    fs.truncateSync(bigPath, CARD_MAIL_ATTACHMENT_MAX_BYTES + 1);
    await expect(pickCardMailAttachmentFile('doc-1', win, false, () => {}, {
      showOpenDialog: async () => ({ canceled: false, filePaths: [bigPath] }),
    })).rejects.toThrow(/size limit/i);

    await expect(pickCardMailAttachmentFile('doc-1', win, false, () => {}, {
      showOpenDialog: async () => {
        frame.detached = true;
        return { canceled: false, filePaths: [notePath] };
      },
    })).rejects.toThrow(/document changed/i);
  });

  it('rejects renderer envelope forgery and forwards ordinary card actions directly', async () => {
    const { event } = makeFakeWindow();
    const doc = { id: 'doc-1', signal: new AbortController().signal };
    const call = vi.fn(async (_envelope: CardActionHostEnvelope) => ({ ok: true }));

    await expect(invokeCardActionWithMailPicker(
      event,
      doc,
      [{ phase: 'commit-mail-pick', ticket: 'forged', selection: { file: '/etc/passwd' } }],
      call,
    )).rejects.toThrow(/Invalid card action/);
    expect(call).not.toHaveBeenCalled();

    const res = await invokeCardActionWithMailPicker(
      event,
      doc,
      ['call-1', 'approve', 'note', { subject: 'Hi' }, false, undefined],
      call,
    );
    expect(res).toEqual({ ok: true });
    expect(call).toHaveBeenCalledWith({
      phase: 'dispatch',
      callId: 'call-1',
      actionId: 'approve',
      prompt: 'note',
      formValues: { subject: 'Hi' },
    });
  });

  it('executes two-phase controlled picker for mail:attach/mail:image and revokes ticket on cancel or window loss', async () => {
    const dir = makeTempDir();
    cleanupDirs.push(dir);
    const file = path.join(dir, 'doc.txt');
    fs.writeFileSync(file, 'mail-data');

    const { win, event } = makeFakeWindow();
    let owner = 'owner-1';
    let dialogResult: Electron.OpenDialogReturnValue = { canceled: false, filePaths: [file] };
    let onDialog: (() => void) | undefined;

    installCardMailAttachmentPickerWindow({
      window: () => win,
      owner: () => owner,
      dialog: {
        showOpenDialog: async () => {
          onDialog?.();
          return dialogResult;
        },
      },
    });

    const envelopes: CardActionHostEnvelope[] = [];
    const call = vi.fn(async (envelope: CardActionHostEnvelope) => {
      envelopes.push(envelope);
      if (envelope.phase === 'begin-mail-pick') {
        return { ticket: 'ticket-1', inline: envelope.actionId.startsWith('mail:image:') };
      }
      return { ok: true };
    });

    const doc = { id: 'doc-main', signal: new AbortController().signal };
    const ok = await invokeCardActionWithMailPicker(
      event,
      doc,
      ['call-mail', 'mail:attach:k1', undefined, { to: 'a@example.test' }],
      call,
    );
    expect(ok).toEqual({ ok: true });
    expect(envelopes.map(e => e.phase)).toEqual(['begin-mail-pick', 'commit-mail-pick']);
    const commit = envelopes[1];
    expect(commit?.phase === 'commit-mail-pick' && commit.selection.file).toBe(file);

    envelopes.length = 0;
    dialogResult = { canceled: true, filePaths: [] };
    const cancelled = await invokeCardActionWithMailPicker(
      event,
      doc,
      ['call-mail', 'mail:attach:k1', undefined, { to: 'a@example.test' }],
      call,
    );
    expect(cancelled).toEqual({ ok: true });
    expect(envelopes.map(e => e.phase)).toEqual(['begin-mail-pick', 'cancel-mail-pick']);

    envelopes.length = 0;
    dialogResult = { canceled: false, filePaths: [file] };
    onDialog = () => { owner = 'owner-2'; };
    await expect(invokeCardActionWithMailPicker(
      event,
      doc,
      ['call-mail', 'mail:attach:k1', undefined, { to: 'a@example.test' }],
      call,
    )).rejects.toThrow(/Original mail attachment window required/);
    expect(envelopes.map(e => e.phase)).toEqual(['begin-mail-pick', 'cancel-mail-pick']);
  });
});
