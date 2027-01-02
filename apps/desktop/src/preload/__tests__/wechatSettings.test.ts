import { expect, it, vi } from 'vitest';
import { getWechatSettings } from '../wechatSettings';

const v2 = 'wechatBot:get-channel-settings:v2';
const notice = 'wechatBot:set-long-task-processing-notice';
const unsupported = new Error('[UNSUPPORTED_CAPABILITY] Unsupported by Host');
const older = { version: 1, workingDir: '/project', workingDirAvailable: true, syncDesktopReplies: true };

it('reads the extended settings without writing, or keeps the v2 settings on older Hosts', async () => {
  const current = { ...older, longTaskProcessingNotice: false };
  const invoke = vi.fn().mockResolvedValueOnce(current);
  await expect(getWechatSettings(invoke, true)).resolves.toEqual(current);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(notice);
  invoke.mockClear().mockRejectedValueOnce(unsupported).mockResolvedValueOnce(older);
  await expect(getWechatSettings(invoke, true)).resolves.toEqual(older);
  expect(invoke.mock.calls).toEqual([[notice], [v2]]);
});

it('falls back to the original reader only for unsupported channels and keeps native reads on v2', async () => {
  const legacy = { version: 1, workingDir: null, workingDirAvailable: true };
  const invoke = vi.fn().mockRejectedValueOnce(unsupported).mockRejectedValueOnce(unsupported).mockResolvedValueOnce(legacy);
  await expect(getWechatSettings(invoke, true)).resolves.toEqual(legacy);
  expect(invoke.mock.calls).toEqual([[notice], [v2], ['wechatBot:get-channel-settings']]);
  invoke.mockClear().mockRejectedValueOnce(new Error('[OWNER_CHANGED] changed'));
  await expect(getWechatSettings(invoke, true)).rejects.toThrow('OWNER_CHANGED');
  expect(invoke).toHaveBeenCalledOnce();
  invoke.mockClear().mockResolvedValueOnce(older);
  await expect(getWechatSettings(invoke, false)).resolves.toEqual(older);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(v2);
});

it('keeps directory and sync readable when the Host temporarily refuses writes', async () => {
  const invoke = vi.fn().mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] Held')).mockResolvedValueOnce(older);
  await expect(getWechatSettings(invoke, true)).resolves.toEqual(older);
  expect(invoke.mock.calls).toEqual([[notice], [v2]]);
});
