import { contextBridge, ipcRenderer } from 'electron';
import type {
  PluginDecisionModelPickerResult,
  PluginModelPickerResult,
  PluginPageDecisionModelPickerOptions,
  PluginPageModelPickerOptions,
} from '../shared/pluginModelPicker';

export function exposePluginPageModelPicker(): void {
  if (!process.isMainFrame) return;
  const invokePicker = async <T>(payload: unknown): Promise<T> => {
    const cancel = () => ipcRenderer.send('ghost-page:cancel-model-picker');
    const hidden = () => {
      if (document.hidden) cancel();
    };
    window.addEventListener('resize', cancel);
    window.addEventListener('scroll', cancel, true);
    document.addEventListener('pointerdown', cancel, true);
    document.addEventListener('visibilitychange', hidden);
    try {
      return await ipcRenderer.invoke('ghost-page:pick-model', payload);
    } finally {
      window.removeEventListener('resize', cancel);
      window.removeEventListener('scroll', cancel, true);
      document.removeEventListener('pointerdown', cancel, true);
      document.removeEventListener('visibilitychange', hidden);
    }
  };
  contextBridge.exposeInMainWorld('cindyUI', {
    supportsClearOption: true,
    pickModel: (options: PluginPageModelPickerOptions): Promise<PluginModelPickerResult> =>
      invokePicker<PluginModelPickerResult>(options),
    pickDecisionModel: (
      options: PluginPageDecisionModelPickerOptions,
    ): Promise<PluginDecisionModelPickerResult> =>
      invokePicker<PluginDecisionModelPickerResult>(
        options && typeof options === 'object' && !Array.isArray(options)
          ? { ...options, kind: 'decisions' }
          : null,
      ),
  });
}
