const PCM16K_WORKLET_NAME = 'pcm16k-worklet';

type SharedAudioState = {
  context: AudioContext;
  workletReady: Promise<void>;
  workletUrl: string;
};

let sharedState: SharedAudioState | null = null;

export async function prewarmVoiceInputAudio(workletUrl: string): Promise<SharedAudioState> {
  if (sharedState && sharedState.workletUrl === workletUrl) {
    await sharedState.workletReady;
    return sharedState;
  }

  if (sharedState && sharedState.workletUrl !== workletUrl) {
    sharedState = null;
  }

  const context = new AudioContext();

  const workletReady = context.audioWorklet
    .addModule(workletUrl)
    .catch((error) => {
      sharedState = null;
      throw error;
    });

  sharedState = { context, workletReady, workletUrl };
  await workletReady;
  return sharedState;
}

export function getSharedVoiceInputAudio(): SharedAudioState | null {
  return sharedState;
}

export { PCM16K_WORKLET_NAME };
