import { contextBridge, ipcRenderer } from 'electron';

import {
  REGION_SCREENSHOT_CHANNEL as C,
  type CrossDisplayDrag,
  type CrossDisplayPreview,
  type RegionRect,
  type RegionScreenshotHit,
  type RegionScreenshotBegin,
  type RegionScreenshotExport,
  type RegionScreenshotBitmap,
} from '../shared/regionScreenshot';
import { exposeScreenshotPageElectronApi, onPayload } from './screenshotPageBridge';
import { REGION_CAPTURE_CHANNEL as LIVE, type RegionCaptureMode, type RegionRecordingFormat } from '../shared/regionCapture';

exposeScreenshotPageElectronApi();

contextBridge.exposeInMainWorld('regionScreenshot', {
  startAudio: (token: string, options: import('../shared/recordingAudio').RecordingAudioOptions) => ipcRenderer.invoke(LIVE.AUDIO_START, token, options),
  readAudio: (token: string) => ipcRenderer.invoke(LIVE.AUDIO_READ, token),
  stopAudio: (token: string) => ipcRenderer.invoke(LIVE.AUDIO_STOP, token),
  setTranslationLanguage: (token: string, value: import('../shared/screenshotTranslation').ScreenshotTranslationPreference): Promise<boolean> => ipcRenderer.invoke(C.SET_TRANSLATION_LANGUAGE, token, value),
  recordingControls: (token: string, expanded: boolean, point?: { x: number; y: number }, dragging = false) => ipcRenderer.invoke(LIVE.CONTROLS, token, expanded, point, dragging),
  previewRecording: (token: string, bytes: Uint8Array, format: RegionRecordingFormat) => ipcRenderer.invoke(LIVE.PREVIEW, token, bytes, format),
  autoScroll: (token: string, enabled: boolean) => ipcRenderer.invoke(LIVE.AUTO_SCROLL, token, enabled),
  startLive: (token: string, mode: RegionCaptureMode, selection: RegionRect) => ipcRenderer.invoke(LIVE.START, token, mode, selection),
  restoreEditor: (token: string, image: RegionScreenshotBitmap) => ipcRenderer.invoke(LIVE.EDIT, token, image),
  holdCapture: (token: string) => ipcRenderer.invoke(LIVE.HOLD, token),
  liveFrame: (token: string, keys: boolean, previewHeight?: number) => ipcRenderer.invoke(LIVE.FRAME, token, keys, previewHeight),
  saveRecording: (token: string, bytes: Uint8Array, format: RegionRecordingFormat) => ipcRenderer.invoke(LIVE.SAVE, token, bytes, format),
  shellReady: (): void => ipcRenderer.send(C.SHELL_READY),
  onBegin: (callback: (payload: RegionScreenshotBegin) => void): (() => void) =>
    onPayload(C.BEGIN, callback),
  onEnd: (callback: () => void): (() => void) => onPayload(C.END, callback),
  onLocaleChanged: (callback: (payload: { token: string; locale: string }) => void) => onPayload(C.LOCALE_CHANGED, callback),
  onTranslationLanguageChanged: (callback: (payload: { token: string; preference: import('../shared/screenshotTranslation').ScreenshotTranslationPreference }) => void): (() => void) =>
    onPayload(C.TRANSLATION_LANGUAGE_CHANGED, callback),
  onClear: (callback: () => void): (() => void) => onPayload(C.CLEAR, callback),
  painted: (token: string): void => ipcRenderer.send(C.PAINTED, token),
  focused: (token: string): void => ipcRenderer.send(C.FOCUSED, token),
  onCrossPreview: (callback: (payload: CrossDisplayPreview) => void) => onPayload(C.CROSS_PREVIEW, callback),
  crossDisplay: (token: string, drag: CrossDisplayDrag | null, finish: boolean) =>
    ipcRenderer.invoke(C.CROSS_DISPLAY, token, drag, finish),
  selectionStarted: (token: string): void => ipcRenderer.send(C.SELECTION_START, token),
  copyText: (token: string, text: string): void => ipcRenderer.send(C.COPY_TEXT, token, text),
  cancel: (token: string): void => ipcRenderer.send(C.CANCEL, token),
  abandon: (): void => ipcRenderer.send(C.ABANDON),
  elementsAt: (token: string, windowId: number, x: number, y: number): Promise<RegionScreenshotHit | null> =>
    ipcRenderer.invoke(C.ELEMENTS_AT, token, windowId, x, y),
  exportImage: (token: string, payload: RegionScreenshotExport): Promise<boolean> =>
    ipcRenderer.invoke(C.EXPORT, token, payload),
});
