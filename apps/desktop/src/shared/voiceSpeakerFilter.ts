import { SPEAKER_ENROLLMENT_MAX_CLIP_SEC } from '@cindy/voice-input-core';
import type { DownloadProgress } from './downloadProgress';

export const VOICE_SPEAKER_FILTER_CHANNELS = {
  getStatus: 'voice-input:speaker:get-status',
  downloadModels: 'voice-input:speaker:download-models',
  cancelDownload: 'voice-input:speaker:cancel-download',
  enroll: 'voice-input:speaker:enroll',
  deleteProfile: 'voice-input:speaker:delete-profile',
  statusChanged: 'voice-input:speaker:status-changed',
} as const;

export type VoiceSpeakerModelState = 'missing' | 'downloading' | 'ready' | 'failed';

export type VoiceSpeakerFilterStatus = {
  supported: boolean;
  modelState: VoiceSpeakerModelState;
  downloadedBytes: number;
  totalBytes: number;
  download?: DownloadProgress;
  downloadError?: 'network' | 'disk' | 'checksum' | 'unavailable';
  enrolled: boolean;
  enrolledAt?: number;
};

export const VOICE_SPEAKER_ENROLLMENT_CLIP_COUNT = 3;
export const VOICE_SPEAKER_ENROLLMENT_MAX_CLIP_SEC = SPEAKER_ENROLLMENT_MAX_CLIP_SEC;
export const VOICE_SPEAKER_ENROLLMENT_TARGET_CLIP_SEC = SPEAKER_ENROLLMENT_MAX_CLIP_SEC;

export type VoiceSpeakerEnrollRequest = {
  clips: ArrayBuffer[];
};

export type VoiceSpeakerEnrollResult =
  | { ok: true; status: VoiceSpeakerFilterStatus }
  | {
      ok: false;
      reason: 'too_short' | 'no_embedding' | 'inconsistent' | 'models_missing' | 'storage_unavailable' | 'failed';
      clipIndex?: number;
    };
