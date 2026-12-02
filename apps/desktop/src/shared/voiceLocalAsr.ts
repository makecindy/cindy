/**
 * Wire contract and model manifest for offline voice input.
 *
 * Cindy picks one on-device model and downloads it from the region CDN the
 * first time the user turns offline recognition on; users never choose or
 * fetch model files themselves. Recognition runs in a worker thread and audio
 * never leaves this computer.
 */

import type { DownloadProgress } from './downloadProgress';

export const VOICE_LOCAL_ASR_CHANNELS = {
  getStatus: 'voice-input:local-asr:get-status',
  downloadModel: 'voice-input:local-asr:download-model',
  cancelDownload: 'voice-input:local-asr:cancel-download',
  /** main → renderer push whenever the status below changes. */
  statusChanged: 'voice-input:local-asr:status-changed',
} as const;

export type VoiceLocalAsrModelAsset = {
  role: 'model' | 'tokens';
  /** Name kept on disk after the hash prefix, also used in logs. */
  fileName: string;
  sha256: string;
  bytes: number;
  /** Extension of the CDN object, which is addressed by content hash. */
  extension: 'onnx' | 'txt';
};

/**
 * SenseVoice-Small int8 (2024-07-17) as converted by the sherpa-onnx project:
 * Mandarin, Cantonese, English, Japanese and Korean, with punctuation and
 * inverse text normalization built in, so offline text stays readable without
 * cloud refinement. Weights: FunASR Model License v1.1, which requires keeping
 * the model name and crediting FunAudioLLM / FunASR.
 * Source: https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models
 * (sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17).
 *
 * Changing the model means new hashes, so new CDN objects; clients holding the
 * old files download the new ones and drop the old files afterwards.
 */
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

/** Object path below the region's `cdnBaseUrl`; shared with the speaker-filter models. */
export function voiceLocalAsrModelCdnPath(asset: VoiceLocalAsrModelAsset): string {
  return `voice-models/${asset.sha256}.${asset.extension}`;
}

/** Local file name: the hash keeps an updated model from reusing a stale file. */
export function voiceLocalAsrModelLocalName(asset: VoiceLocalAsrModelAsset): string {
  return `${asset.sha256.slice(0, 16)}-${asset.fileName}`;
}

export type VoiceLocalAsrModelState = 'missing' | 'downloading' | 'ready' | 'failed';

export type VoiceLocalAsrStatus = {
  /** False on platforms without a prebuilt sherpa-onnx-node addon. */
  supported: boolean;
  modelState: VoiceLocalAsrModelState;
  downloadedBytes: number;
  totalBytes: number;
  /** Standard progress for the shared DownloadMeter while `modelState` is downloading. */
  download?: DownloadProgress;
  /** Short failure kind for the last download, not a raw error message. */
  downloadError?: 'network' | 'disk' | 'checksum' | 'unavailable';
};
