import { t } from 'i18next';
export function pcmWave(buffer: Pick<AudioBuffer, 'sampleRate' | 'getChannelData'>): ArrayBuffer {
  const input = buffer.getChannelData(0);
  const output = new ArrayBuffer(44 + input.length * 2);
  const view = new DataView(output);
  const tag = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  tag(0, 'RIFF');
  view.setUint32(4, output.byteLength - 8, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, input.length * 2, true);
  for (let i = 0; i < input.length; i++) {
    const sample = Math.max(-1, Math.min(1, input[i]!));
    view.setInt16(44 + i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return output;
}

export async function beginVoiceNote() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1 },
    video: false,
  });
  const release = () => stream.getTracks().forEach((track) => track.stop());
  try {
    const recorder = new MediaRecorder(stream);
    const chunks: BlobPart[] = [];
    let cancelled = false;
    let stopResolve: (() => void) | undefined;
    let failure = false;
    recorder.ondataavailable = (event) => {
      if (!cancelled && event.data.size) chunks.push(event.data);
    };
    recorder.onerror = () => {
      failure = true;
      release();
      stopResolve?.();
    };
    recorder.onstop = () => {
      release();
      stopResolve?.();
    };
    recorder.start(250);
    return {
      cancel() {
        cancelled = true;
        if (recorder.state !== 'inactive') recorder.stop();
        release();
        chunks.length = 0;
      },
      async finish() {
        if (recorder.state !== 'inactive')
          await new Promise<void>((resolve) => {
            stopResolve = resolve;
            recorder.stop();
          });
        release();
        if (failure || cancelled || !chunks.length) throw Error(t('desktopCat.micFailed'));
        const context = new AudioContext({ sampleRate: 24000 });
        try {
          const audio = await context.decodeAudioData(await new Blob(chunks).arrayBuffer());
          if (!audio.length || audio.duration > 125) throw Error(t('desktopCat.micFailed'));
          return pcmWave(audio);
        } finally {
          await context.close();
        }
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
