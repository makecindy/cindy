import { contextBridge, ipcRenderer } from 'electron';
import {
  NATIVE_PLUGIN_MODEL_PICKER_ARG,
  NATIVE_PLUGIN_MODEL_PICKER_AVOIDANCE,
  NATIVE_PLUGIN_MODEL_PICKER_CONTROL,
  type PluginModelPickerAvoidance,
  type PluginDecisionModelPickerResult,
  type PluginModelPickerResult,
  type PluginPageDecisionModelPickerOptions,
  type PluginPageModelPickerOptions,
} from '../shared/pluginModelPicker';

export function exposePluginPageModelPicker(): void {
  if (!process.isMainFrame) return;
  const native = process.argv.includes(NATIVE_PLUGIN_MODEL_PICKER_ARG);
  const invokePicker = async <T>(payload: unknown): Promise<T | {
    ok: false; errorCode: 'CANCELLED'; message: string;
  }> => {
    if (native && document.hidden)
      return { ok: false, errorCode: 'CANCELLED', message: 'Model selection was cancelled' };
    const callId = native ? globalThis.crypto.getRandomValues(new Uint32Array(4)).join('-') : '';
    let avoidance: PluginModelPickerAvoidance | undefined;
    const cancel = () => {
      if (native) ipcRenderer.send(NATIVE_PLUGIN_MODEL_PICKER_CONTROL, callId, 'cancel');
      else ipcRenderer.send('ghost-page:cancel-model-picker');
    };
    const hidden = () => {
      if (!document.hidden) return;
      if (native) {
        const receipt = avoidance;
        avoidance = undefined;
        ipcRenderer.send(NATIVE_PLUGIN_MODEL_PICKER_CONTROL, callId, 'hidden', receipt);
      } else cancel();
    };
    const arm = (_event: Electron.IpcRendererEvent, receipt: PluginModelPickerAvoidance) => {
      if (receipt.callId !== callId || receipt.reason !== 'picker-avoidance') return;
      if (document.hidden) {
        cancel();
        return;
      }
      avoidance = receipt;
      ipcRenderer.send(NATIVE_PLUGIN_MODEL_PICKER_CONTROL, callId, 'armed', receipt);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancel();
    };
    if (native) {
      ipcRenderer.on(NATIVE_PLUGIN_MODEL_PICKER_AVOIDANCE, arm);
      window.addEventListener('keydown', escape, true);
    }
    window.addEventListener('resize', cancel);
    window.addEventListener('scroll', cancel, true);
    document.addEventListener('pointerdown', cancel, true);
    document.addEventListener('visibilitychange', hidden);
    try {
      return await ipcRenderer.invoke('ghost-page:pick-model', native ? { callId, options: payload } : payload);
    } finally {
      if (native) {
        ipcRenderer.removeListener(NATIVE_PLUGIN_MODEL_PICKER_AVOIDANCE, arm);
        window.removeEventListener('keydown', escape, true);
      }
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
