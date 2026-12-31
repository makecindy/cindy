// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { FileTransferObserver } from '@/lib/fileTransferProgress';
import type { GeneratedFileRef } from '@/lib/generatedFiles';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { DeliveryList } from '../DeliveryList';

type Outcome = 'saved' | 'canceled' | 'failed';
type Save = { path: string; observer: FileTransferObserver; settle(outcome: Outcome): void; canceled: boolean };
const running = vi.hoisted(() => ({ saves: [] as Save[] }));

vi.mock('@/lib/chatAttachmentSave', () => ({
  saveChatAttachmentWithToasts: (_ctx: unknown, file: { path: string }, _deps: unknown, observer: FileTransferObserver) =>
    new Promise<Outcome>(settle => {
      const save: Save = { path: file.path, observer, settle, canceled: false };
      running.saves.push(save);
      observer.onStart(() => { save.canceled = true; });
    }),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, values?: { name?: string }) => key.split('.').at(-1) + (values?.name ? ' ' + values.name : '') }),
}));

const files: GeneratedFileRef[] = ['a.mp4', 'b.mp4'].map(name => ({ name, path: '/exports/' + name, source: 'tool', delivered: true }));
const task = { sessionId: 'remote', workingDir: '/work', origin: { kind: 'device', deviceId: 'studio' } as const };
const show = () => render(
  <ChatSessionFileProvider value={task}>
    <DeliveryList files={files} renderFile={file => <span>{file.name}</span>} />
  </ChatSessionFileProvider>,
);
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const press = (name: string) => act(async () => { fireEvent.click(button(name)); });
const progress = (index: number, received: number, phase?: 'upload' | 'download') =>
  act(async () => { running.saves[index]!.observer.onProgress({ received, total: 100, phase }); });
const settle = (index: number, outcome: Outcome) => act(async () => { running.saves[index]!.settle(outcome); });

let account = 0;
beforeEach(() => {
  running.saves = [];
  setDataOwnerGeneration('owner-' + ++account);
});
afterEach(async () => {
  for (const save of running.saves) save.settle('saved');
  await act(async () => {});
  cleanup();
});

it('saves several files at once, each with its own progress and cancel', async () => {
  show();
  await press('saveAttachmentAs a.mp4');
  await press('saveAttachmentAs b.mp4');
  await progress(0, 40);
  expect(button('cancelTransfer · a.mp4').title).toBe('cancelTransfer · 40%');
  expect(button('cancelTransfer · b.mp4').title).toBe('cancelTransfer · 0%');
  await press('cancelTransfer · b.mp4');
  expect(running.saves.map(save => save.canceled)).toEqual([false, true]);
  expect(button('saveAttachmentAs b.mp4').disabled).toBe(true);
  await settle(1, 'failed');
  expect(button('saveAttachmentAs b.mp4').disabled).toBe(false);
  expect(button('cancelTransfer · a.mp4').disabled).toBe(false);
});

it('still shows the running save after leaving the task and coming back', async () => {
  const first = show();
  await press('saveAttachmentAs a.mp4');
  first.unmount();
  await progress(0, 70);
  show();
  expect(button('cancelTransfer · a.mp4').title).toBe('cancelTransfer · 70%');
  await settle(0, 'failed');
  expect(button('retry · saveAttachmentAs a.mp4')).toBeTruthy();
});

it('starts from where a cancelled save stopped, then follows what is really there', async () => {
  show();
  await press('saveAttachmentAs a.mp4');
  await progress(0, 40);
  await press('cancelTransfer · a.mp4');
  await settle(0, 'canceled');
  await press('saveAttachmentAs a.mp4');
  expect(button('cancelTransfer · a.mp4').title).toBe('cancelTransfer · 40%');
  await progress(1, 10);
  expect(button('cancelTransfer · a.mp4').title).toBe('cancelTransfer · 10%');
  await settle(1, 'saved');
  await press('saveAttachmentAs a.mp4');
  expect(button('cancelTransfer · a.mp4').title).toBe('cancelTransfer · 0%');
});

it('counts the upload from the other computer as the first half', async () => {
  show();
  await press('saveAttachmentAs a.mp4');
  await progress(0, 50, 'upload');
  expect(button('cancelTransfer · a.mp4').title).toBe('cancelTransfer · 25%');
  await progress(0, 50, 'download');
  expect(button('cancelTransfer · a.mp4').title).toBe('cancelTransfer · 75%');
});

it('forgets the previous account and ignores what still finishes for it', async () => {
  show();
  await press('saveAttachmentAs a.mp4');
  await act(async () => { setDataOwnerGeneration('next-owner'); });
  expect(button('saveAttachmentAs a.mp4').disabled).toBe(false);
  await settle(0, 'failed');
  expect(button('saveAttachmentAs a.mp4').disabled).toBe(false);
});
