import { FILE_PEER_LOCAL, type FilePeerHostApi, type FilePeerCommand } from '../shared/filePeer';
import { contextBridge, ipcRenderer, sharedTexture } from 'electron';
import { MacDesktopTexture } from './macDesktopTexture';
import { RECORDING_AUDIO, type RecordingAudioApi } from '../shared/recordingAudio';
import { DIRECT_LINK_LOCAL, AGENT_NET_RTC_LOCAL, type DirectLinkHostApi } from '../shared/directLink';
import type { DirectRuntimeCommand } from '@cindy/device-link';
import type { AgentNetRtcBridgeCommand } from '@cindy/agent-net/portable';
import {
  DESKTOP_GPU_CAPTURE_CANVAS,
  DESKTOP_GPU_CAPTURE_FRAME,
  DESKTOP_LOCAL,
  type DesktopCaptureApi,
  type DesktopHostCommand,
} from '../shared/remoteDesktop';

let macTexture: MacDesktopTexture | undefined;
const api: DesktopCaptureApi = {
  registerHost: () => ipcRenderer.invoke(DESKTOP_LOCAL.REGISTER),
  stop: () => ipcRenderer.invoke(DESKTOP_LOCAL.CAPTURE_STOP),
  onCommand: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, command: DesktopHostCommand) =>
      listener(command);
    ipcRenderer.on(DESKTOP_LOCAL.COMMAND, wrapped);
    return () => {
      ipcRenderer.removeListener(DESKTOP_LOCAL.COMMAND, wrapped);
    };
  },
  reply: (id, result) => ipcRenderer.invoke(DESKTOP_LOCAL.REPLY, id, result),
  input: (lease, sequence, events, unordered) =>
    ipcRenderer.invoke(DESKTOP_LOCAL.INPUT, lease, sequence, events, unordered === true),
  request: (lease, request) => ipcRenderer.invoke(DESKTOP_LOCAL.CHANNEL_REQUEST, lease, request),
  viewHeartbeat: (lease) => ipcRenderer.invoke(DESKTOP_LOCAL.VIEW_HEARTBEAT, lease),
  diagnostic: (lease, entry) => ipcRenderer.invoke(DESKTOP_LOCAL.DIAGNOSTIC, lease, entry),
  nativeFrame: (lease, keyframe) => macTexture?.enabled
    ? ipcRenderer.invoke(DESKTOP_LOCAL.NATIVE_FRAME, lease, keyframe === true, true)
    : ipcRenderer.invoke(DESKTOP_LOCAL.NATIVE_FRAME, lease, keyframe === true),
  nativeAudio: (lease) => ipcRenderer.invoke(DESKTOP_LOCAL.NATIVE_AUDIO, lease),
  liveScreenFrames: (lease, keyframe) =>
    ipcRenderer.invoke(DESKTOP_LOCAL.LIVE_SCREEN_FRAMES, lease, keyframe),
  gpuCapture: (lease) => ipcRenderer.invoke(DESKTOP_LOCAL.GPU_CAPTURE, lease),
  stopGpuCapture: (lease, offerId) => ipcRenderer.invoke(DESKTOP_LOCAL.GPU_CAPTURE, lease, 'stop', offerId),
  gpuFallback: (lease) => ipcRenderer.invoke(DESKTOP_LOCAL.GPU_CAPTURE, lease, true),
};
function receiveGpuCaptureFrames(): void {
  let context: CanvasRenderingContext2D | null = null;
  let target: HTMLCanvasElement | null = null;
  sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture }) => {
    let frame: VideoFrame | null = null;
    try {
      const canvas = document.getElementById(DESKTOP_GPU_CAPTURE_CANVAS);
      if (!(canvas instanceof HTMLCanvasElement)) return;
      frame = importedSharedTexture.getVideoFrame();
      const resized = canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight;
      if (resized) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
      }
      if (canvas !== target || resized || !context) {
        target = canvas;
        context = canvas.getContext('2d', { alpha: false, desynchronized: true });
      }
      if (!context) return;
      context.drawImage(frame, 0, 0);
      canvas.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
    } finally {
      frame?.close();
      importedSharedTexture.release();
    }
  });
}
function onFinishTraffic(
  channel: string,
  finish: () => Promise<{ sent: number; received: number; agentNet?: { sent: number; received: number } }>,
): void {
  ipcRenderer.once(channel, event => {
    const port = event.ports[0];
    if (port) void finish().then((result) => port.postMessage(result)).finally(() => port.close());
  });
}
if (location.search === '?mode=recording') {
  const recording: RecordingAudioApi = {
    register: () => ipcRenderer.invoke(RECORDING_AUDIO.REGISTER),
    data: (bytes) => ipcRenderer.send(RECORDING_AUDIO.DATA, bytes),
    state: (error) => ipcRenderer.send(RECORDING_AUDIO.STATE, error),
  };
  contextBridge.exposeInMainWorld('recordingAudio', recording);
} else if (location.search === '?mode=direct') {
  const direct: DirectLinkHostApi = {
    onFinishTraffic: finish => onFinishTraffic(DIRECT_LINK_LOCAL.FINISH_TRAFFIC, finish),
    traffic: (sent, received) => { void ipcRenderer.invoke(DIRECT_LINK_LOCAL.TRAFFIC, sent, received).catch(() => {}); },
    agentNetTraffic: (sent, received) => { void ipcRenderer.invoke(AGENT_NET_RTC_LOCAL.TRAFFIC, sent, received).catch(() => {}); },
    register: () => ipcRenderer.invoke(DIRECT_LINK_LOCAL.REGISTER),
    event: (event) => { void ipcRenderer.invoke(DIRECT_LINK_LOCAL.EVENT, event).catch(() => {}); },
    onCommand: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, command: DirectRuntimeCommand) => listener(command);
      ipcRenderer.on(DIRECT_LINK_LOCAL.COMMAND, wrapped);
      return () => { ipcRenderer.removeListener(DIRECT_LINK_LOCAL.COMMAND, wrapped); };
    },
    agentNetRtcEvent: (event) => { void ipcRenderer.invoke(AGENT_NET_RTC_LOCAL.EVENT, event).catch(() => {}); },
    onAgentNetRtcCommand: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, command: AgentNetRtcBridgeCommand) => listener(command);
      ipcRenderer.on(AGENT_NET_RTC_LOCAL.COMMAND, wrapped);
      return () => { ipcRenderer.removeListener(AGENT_NET_RTC_LOCAL.COMMAND, wrapped); };
    },
  };
  contextBridge.exposeInMainWorld('directLinkHost', direct);
} else if (location.search === '?mode=files') {
  const files: FilePeerHostApi = {
    onFinishTraffic: finish => onFinishTraffic(FILE_PEER_LOCAL.FINISH_TRAFFIC, finish),
    traffic: (sent, received) => { void ipcRenderer.invoke(FILE_PEER_LOCAL.TRAFFIC, sent, received).catch(() => {}); },
    closed: (connection, reason) => ipcRenderer.invoke(FILE_PEER_LOCAL.CLOSED, connection, reason),
    register: () => ipcRenderer.invoke(FILE_PEER_LOCAL.REGISTER),
    onCommand: (listener) => {
      const wrapped = (_e: Electron.IpcRendererEvent, id: string, command: FilePeerCommand) =>
        listener(id, command);
      ipcRenderer.on(FILE_PEER_LOCAL.COMMAND, wrapped);
      return () => {
        ipcRenderer.removeListener(FILE_PEER_LOCAL.COMMAND, wrapped);
      };
    },
    reply: (id, ok, value) => ipcRenderer.invoke(FILE_PEER_LOCAL.REPLY, id, ok, value),
    read: (connection, ticket, offset, maxBytes) =>
      ipcRenderer.invoke(FILE_PEER_LOCAL.READ, connection, ticket, offset, maxBytes),
    write: (sink, offset, base64) =>
      ipcRenderer.invoke(FILE_PEER_LOCAL.WRITE, sink, offset, base64),
    invoke: (connection, payload, body) =>
      ipcRenderer.invoke(FILE_PEER_LOCAL.INVOKE, connection, payload, body),
  };
  contextBridge.exposeInMainWorld('filePeerHost', files);
} else {
  if (process.platform === 'win32') receiveGpuCaptureFrames();
  if (process.platform === 'darwin' && typeof sharedTexture?.setSharedTextureReceiver === 'function') {
    const receiver = new MacDesktopTexture();
    sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture }, id: unknown) =>
      receiver.receive(importedSharedTexture, id));
    window.addEventListener('pagehide', () => receiver.clear(), { once: true });
    macTexture = receiver;
    api.drawNativeTexture = (id, canvasId) => receiver.draw(id, canvasId);
  }
  contextBridge.exposeInMainWorld('desktopCapture', api);
}
