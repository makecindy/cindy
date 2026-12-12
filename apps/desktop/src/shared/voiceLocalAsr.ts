import type { DownloadProgress } from './downloadProgress';

export const VOICE_LOCAL_ASR_CHANNELS = {
  getStatus: 'voice-input:local-asr:get-status',
  downloadModel: 'voice-input:local-asr:download-model',
  cancelDownload: 'voice-input:local-asr:cancel-download',
  statusChanged: 'voice-input:local-asr:status-changed',
} as const;

export type VoiceLocalAsrModelAsset = {
  role: 'model' | 'tokens';
  fileName: string;
  sha256: string;
  bytes: number;
  extension: 'onnx' | 'txt';
};

export const VOICE_LOCAL_ASR_MODEL_ASSETS: readonly VoiceLocalAsrModelAsset[] = [
  {
    role: 'model',
    fileName: 'sensevoice-small-int8.onnx',
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
    bytes: 239_233_841,
    extension: 'onnx',
  },
  {
    role: 'tokens',
    fileName: 'sensevoice-small-tokens.txt',
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    bytes: 315_894,
    extension: 'txt',
  },
];

export const VOICE_LOCAL_ASR_MODEL_TOTAL_BYTES = VOICE_LOCAL_ASR_MODEL_ASSETS.reduce(
  (sum, asset) => sum + asset.bytes,
  0,
);

export function voiceLocalAsrModelCdnPath(asset: VoiceLocalAsrModelAsset): string {
  return `voice-models/${asset.sha256}.${asset.extension}`;
}

export function voiceLocalAsrModelLocalName(asset: VoiceLocalAsrModelAsset): string {
  return `${asset.sha256.slice(0, 16)}-${asset.fileName}`;
}

export type VoiceLocalAsrModelState = 'missing' | 'downloading' | 'ready' | 'failed';

export type VoiceLocalAsrStatus = {
  supported: boolean;
  modelState: VoiceLocalAsrModelState;
  downloadedBytes: number;
  totalBytes: number;
  download?: DownloadProgress;
  downloadError?: 'network' | 'disk' | 'checksum' | 'unavailable';
};
