import { expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { readMobileBotGroupMentionRecency, recordMobileBotGroupMentionedTargets } from '../session/botGroupMentionRecency';

vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: vi.fn(), setItem: vi.fn() } }));

// bot-group-chat.md §9 (unit): a failed first read must preserve other groups on disk.
// Regular picker tests have an available store and cannot detect a destructive first write.
it('retains old and new mentions across a transient initial read failure', async () => {
  const existing = { group: { previous: 10 }, other: { untouched: 20 } };
  vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(JSON.stringify(existing));
  recordMobileBotGroupMentionedTargets('account', 'group', ['first'], 30);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(readMobileBotGroupMentionRecency('account', 'group')).toEqual({ first: 30 });
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  recordMobileBotGroupMentionedTargets('account', 'group', ['second'], 40);
  await vi.waitFor(() => expect(AsyncStorage.setItem).toHaveBeenCalledOnce());
  expect(JSON.parse(vi.mocked(AsyncStorage.setItem).mock.calls[0]![1])).toEqual({ group: { previous: 10, first: 30, second: 40 }, other: existing.other });
});
