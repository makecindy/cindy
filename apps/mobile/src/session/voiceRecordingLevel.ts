type VoiceRecordingLevelListener = (level: number) => void;

const listeners = new Set<VoiceRecordingLevelListener>();

export function publishVoiceRecordingLevel(level: number): void {
  listeners.forEach((listener) => listener(level));
}

export function subscribeVoiceRecordingLevel(listener: VoiceRecordingLevelListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
