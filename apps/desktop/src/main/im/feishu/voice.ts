import { FeishuVoiceError } from '@cindy/im';
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';

const recognize = `
import io, sys
from pathlib import Path
try:
    import av, numpy as np
    from faster_whisper import WhisperModel
except Exception:
    sys.exit(20)

if not (Path(sys.argv[1]) / "tokenizer.json").is_file():
    sys.exit(21)
try:
    with av.open(io.BytesIO(sys.stdin.buffer.read()), format="ogg") as audio:
        if len(audio.streams) != 1 or audio.streams[0].codec_context.name != "opus":
            sys.exit(22)
        samples = []
        count = 0
        converter = av.AudioResampler(format="s16", layout="mono", rate=16000)
        for frame in audio.decode(audio=0):
            count += frame.samples
            if count > 60 * frame.sample_rate:
                sys.exit(22)
            samples.extend(m.to_ndarray().ravel() for m in converter.resample(frame))
        samples.extend(m.to_ndarray().ravel() for m in converter.resample(None))
        pcm = np.concatenate(samples).astype(np.float32) / 32768
except Exception:
    sys.exit(22)
try:
    model = WhisperModel(sys.argv[1], device="cpu", compute_type="int8", local_files_only=True)
except Exception:
    sys.exit(21)
segments, _ = model.transcribe(pcm, vad_filter=True, beam_size=1, condition_on_previous_text=False)
print("".join(s.text for s in segments))
`;

export function createFeishuVoiceTranscriber(env: NodeJS.ProcessEnv) {
  const python = env.CINDY_FEISHU_VOICE_PYTHON;
  const model = env.CINDY_FEISHU_VOICE_MODEL;
  if (env.CINDY_FEISHU_VOICE_ENABLED !== '1' || !python || !model ||
      !isAbsolute(python) || !isAbsolute(model)) return undefined;

  return async (audio: Buffer, signal?: AbortSignal): Promise<string> => {
    signal?.throwIfAborted();
    if (audio.toString('latin1', 0, 4) !== 'OggS' || audio.toString('latin1', 28, 36) !== 'OpusHead') {
      throw new FeishuVoiceError('invalid_audio');
    }
    return new Promise((resolve, reject) => {
      const child = execFile(python, ['-I', '-B', '-X', 'utf8', '-c', recognize, model], {
        signal, timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 32_768, windowsHide: true,
        env: { HF_HUB_OFFLINE: '1', SystemRoot: env.SystemRoot },
      }, (error, stdout) => {
        if (error) {
          const code = error.code;
          if (signal?.aborted) reject(signal.reason);
          else if (error.killed) reject(new FeishuVoiceError('recognition_timeout'));
          else if (code === 20 || code === 'ENOENT' || code === 'EACCES') reject(new FeishuVoiceError('python_unavailable'));
          else if (code === 21) reject(new FeishuVoiceError('model_unavailable'));
          else if (code === 22) reject(new FeishuVoiceError('invalid_audio'));
          else reject(new FeishuVoiceError('recognition_failed'));
        } else if (!stdout.trim()) reject(new FeishuVoiceError('empty_transcript'));
        else resolve(stdout.trim());
      });
      child.stdin!.on('error', () => child.kill('SIGKILL')).end(audio);
    });
  };
}
