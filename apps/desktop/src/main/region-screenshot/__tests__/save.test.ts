import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { saveRegionRecording } from '../save';

const mock = vi.hoisted(() => ({ saveDialog: vi.fn(), messageBox: vi.fn() }));

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  dialog: { showSaveDialog: mock.saveDialog, showMessageBox: mock.messageBox },
}));
vi.mock('../../i18n.desktop', () => ({ t: (key: string) => key }));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

it('does not overwrite an existing MP4 when the selected path lacks the extension', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-recording-save-'));
  try {
    const selectedPath = path.join(directory, 'clip');
    const existingPath = `${selectedPath}.mp4`;
    const originalBytes = Buffer.from('original recording');
    await fs.writeFile(existingPath, originalBytes);
    mock.saveDialog.mockResolvedValueOnce({ canceled: false, filePath: selectedPath });

    expect(await saveRegionRecording(Buffer.from('new recording'), 'mp4')).toBe(false);
    expect(await fs.readFile(existingPath)).toEqual(originalBytes);
    expect(mock.messageBox).toHaveBeenCalledWith(expect.objectContaining({ message: 'projectSettings.pathOccupied' }));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it.each(['clip', 'clip.MP4'])('saves to a new or explicitly selected MP4 path (%s)', async (name) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-recording-save-'));
  try {
    const selectedPath = path.join(directory, name);
    const expectedPath = path.join(directory, name === 'clip' ? 'clip.mp4' : 'clip.MP4');
    if (name === 'clip.MP4') await fs.writeFile(expectedPath, 'original recording');
    mock.saveDialog.mockResolvedValueOnce({ canceled: false, filePath: selectedPath });
    const newBytes = Buffer.from('new recording');

    expect(await saveRegionRecording(newBytes, 'mp4')).toBe(true);
    expect(await fs.readFile(expectedPath)).toEqual(newBytes);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
