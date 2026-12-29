import {
  AudioBufferSource,
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  WebMOutputFormat,
  canEncodeAudio,
  canEncodeVideo,
} from 'mediabunny';
import { createRecapMovie } from './recapMovie';
import { RECAP_FPS, sceneDuration, type YearRecap, type RecapScene } from './yearRecap';
import type { RecapTheme } from './recapThemes';
import { renderScore } from './recapScore';

export async function encodeRecap(options: {
  data: YearRecap;
  scenes: RecapScene[];
  source: string;
  portrait: boolean;
  theme: RecapTheme;
  music: boolean;
  signal: AbortSignal;
  progress: (percent: number) => void;
}) {
  const { data, scenes, source, portrait, theme, music, signal, progress } = options;
  signal.throwIfAborted();
  const canvas = document.createElement('canvas');
  const movie = await createRecapMovie(canvas, data, portrait, theme);
  try {
    movie.draw(scenes[0], 0, 0, source, scenes.length);
    const fps = RECAP_FPS;
    const duration = scenes.reduce((sum, scene) => sum + sceneDuration(scene), 0) / 1000;
    const videoOptions = {
      width: canvas.width,
      height: canvas.height,
      bitrate: theme === 'pulse' || theme === 'prism' || theme === 'lanterns' ? 5_000_000 : 3_600_000,
      frameRate: fps,
    };
    const audioOptions = { sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 };
    const mp4 =
      (await canEncodeVideo('avc', videoOptions)) && (!music || (await canEncodeAudio('aac', audioOptions)));
    const target = new BufferTarget();
    const output = new Output({
      target,
      format: mp4 ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(),
    });
    const video = new CanvasSource(canvas, {
      codec: mp4 ? 'avc' : 'vp9',
      bitrate: videoOptions.bitrate,
      keyFrameInterval: 2,
    });
    output.addVideoTrack(video, { frameRate: fps });
    const audio = music
      ? new AudioBufferSource({ codec: mp4 ? 'aac' : 'opus', bitrate: audioOptions.bitrate })
      : null;
    if (audio) output.addAudioTrack(audio);
    signal.throwIfAborted();
    const abort = () => {
      void output.cancel().catch(() => undefined);
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      await output.start();
      async function frames() {
        const count = Math.round(duration * fps);
        let index = 0,
          start = 0;
        for (let i = 0; i < count; i++) {
          signal.throwIfAborted();
          const ms = (i * 1000) / fps;
          if (ms >= start + sceneDuration(scenes[index])) {
            start += sceneDuration(scenes[index]);
            index++;
          }
          movie.draw(scenes[index], index, ms - start, source, scenes.length);
          await video.add(i / fps, 1 / fps);
          if (i % 12 === 0) {
            progress(Math.floor((i / count) * 99));
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
        }
        video.close();
      }
      async function score() {
        if (!audio) return;
        const samples = await renderScore(theme, duration);
        signal.throwIfAborted();
        await audio.add(samples);
        audio.close();
      }
      await Promise.all([frames(), score()]);
      signal.throwIfAborted();
      await output.finalize();
      signal.throwIfAborted();
      if (!target.buffer?.byteLength) throw new Error('Empty video');
      return {
        blob: new Blob([target.buffer], { type: mp4 ? 'video/mp4' : 'video/webm' }),
        name: 'Cindy-' + data.year + '-' + theme + (mp4 ? '.mp4' : '.webm'),
      };
    } catch (error) {
      abort();
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  } finally {
    movie.dispose?.();
    canvas.width = canvas.height = 1;
  }
}

export function downloadRecap({ blob, name }: { blob: Blob; name: string }) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  try {
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}
