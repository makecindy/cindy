import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';

const recognize = `
import io, sys, av, numpy as np
from pathlib import Path
from faster_whisper import WhisperModel

if not (Path(sys.argv[1]) / "tokenizer.json").is_file():
    sys.exit(1)
with av.open(io.BytesIO(sys.stdin.buffer.read()), format="ogg") as audio:
    if len(audio.streams) != 1 or audio.streams[0].codec_context.name != "opus":
        sys.exit(1)
    samples = []
    count = 0
    converter = av.AudioResampler(format="s16", layout="mono", rate=16000)
    for frame in audio.decode(audio=0):
        count += frame.samples
        if count > 60 * frame.sample_rate:
            sys.exit(1)
        samples.extend(m.to_ndarray().ravel() for m in converter.resample(frame))
    samples.extend(m.to_ndarray().ravel() for m in converter.resample(None))
    pcm = np.concatenate(samples).astype(np.float32) / 32768
model = WhisperModel(sys.argv[1], device="cpu", compute_type="int8", local_files_only=True)
segments, _ = model.transcribe(pcm, vad_filter=True, beam_size=1, condition_on_previous_text=False)
print("".join(s.text for s in segments))
`;

export function createFeishuVoiceTranscriber(env: NodeJS.ProcessEnv) {
  const python = env.CINDY_FEISHU_VOICE_PYTHON;
  const model = env.CINDY_FEISHU_VOICE_MODEL;
  if (env.CINDY_FEISHU_VOICE_ENABLED !== '1' || !python || !model ||
      !isAbsolute(python) || !isAbsolute(model)) return undefined;

  return async (audio: Buffer): Promise<string> => {
    if (audio.toString('latin1', 0, 4) !== 'OggS' || audio.toString('latin1', 28, 36) !== 'OpusHead') {
      throw new Error('invalid Ogg Opus');
    }
    return new Promise((resolve, reject) => {
      const child = execFile(python, ['-I', '-B', '-X', 'utf8', '-c', recognize, model], {
        timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 32_768, windowsHide: true,
        env: { HF_HUB_OFFLINE: '1', SystemRoot: env.SystemRoot },
      }, (error, stdout) => {
        const text = stdout.trim();
        if (error || !text) reject(new Error('voice transcription failed'));
        else resolve(text);
      });
      child.stdin!.on('error', reject).end(audio);
    });
  };
}
