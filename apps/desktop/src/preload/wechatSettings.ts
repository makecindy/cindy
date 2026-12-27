import { extractIpcError } from '../shared/ipcError';

type WechatSettingsChannel =
  | 'wechatBot:set-long-task-processing-notice'
  | 'wechatBot:get-channel-settings:v2'
  | 'wechatBot:get-channel-settings';

export async function getWechatSettings<T>(invoke: (channel: WechatSettingsChannel) => Promise<T>, hostClient: boolean): Promise<T> {
  // Host contracts match exactly. Older windows must still be able to read v2 and write reply sync.
  if (hostClient) {
    try {
      return await invoke('wechatBot:set-long-task-processing-notice');
    } catch (error) {
      // During a profile hold the Host refuses the write-capable channel. The read-only v2 still works.
      const code = extractIpcError(error)?.code;
      if (code !== 'UNSUPPORTED_CAPABILITY' && code !== 'PRECONDITION_FAILED') throw error;
    }
  }
  try {
    return await invoke('wechatBot:get-channel-settings:v2');
  } catch (error) {
    if (extractIpcError(error)?.code !== 'UNSUPPORTED_CAPABILITY') throw error;
    return invoke('wechatBot:get-channel-settings');
  }
}
