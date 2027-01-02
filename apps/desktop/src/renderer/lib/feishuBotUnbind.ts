import { setFeishuNotificationsEnabled } from '@/hooks/useFeishuNotificationSettings';

export async function unbindFeishuBot(isCurrent: () => boolean): Promise<boolean> {
  await window.electronAPI.feishuBot.clear();
  if (!isCurrent()) return false;
  setFeishuNotificationsEnabled(false);
  return true;
}
