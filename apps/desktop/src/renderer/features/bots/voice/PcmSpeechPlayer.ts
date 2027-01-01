import { MAX_ENCODED_SPEECH_BYTES, type EncodedSpeechAudio } from '@/../shared/voiceConversation';

export class Pcm16Decoder {
  private carry: number | undefined;
  decode(buffer: ArrayBuffer): Float32Array<ArrayBuffer> {
    const incoming = new Uint8Array(buffer);
    const bytes = new Uint8Array(incoming.length + (this.carry === undefined ? 0 : 1));
    if (this.carry !== undefined) bytes[0] = this.carry;
    bytes.set(incoming, this.carry === undefined ? 0 : 1);
    this.carry = bytes.length % 2 ? bytes[bytes.length - 1] : undefined;
    const view = new DataView(bytes.buffer);
    const samples = new Float32Array(Math.floor(bytes.length / 2));
    for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
    return samples;
  }
  finish(): void {
    if (this.carry !== undefined) throw new Error('Incomplete PCM sample');
  }
}

class StreamingPcmResampler {
  private phase = 0;
  private previous = 0;

  constructor(private readonly inputRate: number, private readonly outputRate: number) {}

  convert(input: Float32Array, final: boolean): Float32Array<ArrayBuffer> {
    const end = (final ? input.length : input.length - 1) * this.outputRate;
    const count = Math.max(0, Math.ceil((end - this.phase) / this.inputRate));
    const output = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const index = Math.floor(this.phase / this.outputRate);
      const fraction = (this.phase - index * this.outputRate) / this.outputRate;
      const left = index < 0 ? this.previous : input[index];
      const right = input[index + 1] ?? left;
      output[i] = left + (right - left) * fraction;
      this.phase += this.inputRate;
    }
    this.phase -= input.length * this.outputRate;
    if (input.length) this.previous = input[input.length - 1];
    return output;
  }
}

export interface SpeechPlayer {
  playedMilliseconds?(): number;
  play(
    read: () => Promise<{ pcm: ArrayBuffer; done: boolean }>,
    audio: number | EncodedSpeechAudio,
    onStarted?: () => void,
  ): Promise<void>;
  pause(): void;
  resume(): void;
  cancel(): void;
  close(): void;
}

export class PcmSpeechPlayer implements SpeechPlayer {
  private readonly context: AudioContext;
  private generation = 0;
  private sources = new Set<AudioBufferSourceNode>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private paused = false;
  private contextTransition: Promise<void>;
  private resumeWaiters = new Set<() => void>();
  private playedSegments: { at: number; duration: number }[] = [];

  playedMilliseconds(): number {
    return Math.floor(this.playedSegments.reduce((sum, s) => sum + Math.max(0, Math.min(s.duration, this.context.currentTime - s.at)), 0) * 1000);
  }

  constructor(private readonly onLevel: (level: number) => void) {
    this.context = new AudioContext();
    this.contextTransition = this.context.resume();
    void this.contextTransition.catch(() => undefined);
  }

  async play(
    read: () => Promise<{ pcm: ArrayBuffer; done: boolean }>,
    audio: number | EncodedSpeechAudio,
    onStarted?: () => void,
  ): Promise<void> {
    this.cancel();
    const generation = this.generation;
    const decoder = new Pcm16Decoder();
    let sampleRate: number;
    let decoded: Float32Array<ArrayBuffer> | undefined;
    if (typeof audio === 'number') {
      if (!Number.isInteger(audio) || audio < 3_000 || audio > 384_000) throw new Error('Invalid speech audio');
      sampleRate = audio;
    } else {
      if (audio.format !== 'mp3' || !audio.data.byteLength || audio.data.byteLength > MAX_ENCODED_SPEECH_BYTES)
        throw new Error('Invalid speech audio');
      await this.waitUntilRunning(generation);
      const buffer = await this.context.decodeAudioData(audio.data.slice(0));
      await this.waitUntilRunning(generation);
      if (!Number.isFinite(buffer.duration) || buffer.duration <= 0 || buffer.duration > 600
        || buffer.numberOfChannels < 1 || buffer.numberOfChannels > 2)
        throw new Error('Invalid speech audio');
      sampleRate = buffer.sampleRate;
      decoded = buffer.getChannelData(0);
      if (buffer.numberOfChannels === 2) {
        const right = buffer.getChannelData(1);
        const mono = new Float32Array(buffer.length);
        for (let i = 0; i < mono.length; i++) mono[i] = (decoded[i] + right[i]) / 2;
        decoded = mono;
      }
    }
    const outputRate = decoded ? sampleRate : this.context.sampleRate;
    const resampler = sampleRate !== outputRate
      ? new StreamingPcmResampler(sampleRate, outputRate)
      : undefined;
    const partLength = Math.round(sampleRate / 10);
    let nextAt = this.context.currentTime;
    let started = false;
    this.updateContext();
    for (;;) {
      await this.waitUntilRunning(generation);
      const chunk = decoded ? null : await read();
      await this.waitUntilRunning(generation);
      const samples = decoded ?? decoder.decode(chunk!.pcm);
      const flushTail = resampler && chunk?.done && samples.length === 0;
      for (let offset = 0; offset < samples.length || (offset === 0 && flushTail); offset += partLength) {
        const input = samples.subarray(offset, offset + partLength);
        const final = !!chunk?.done && offset + input.length === samples.length;
        const part = resampler ? resampler.convert(input, final) : input;
        if (!part.length) continue;
        while (nextAt - this.context.currentTime > 0.3) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          await this.waitUntilRunning(generation);
        }
        const buffer = this.context.createBuffer(1, part.length, outputRate);
        buffer.copyToChannel(part, 0);
        const source = this.context.createBufferSource();
        source.buffer = buffer;
        source.connect(this.context.destination);
        this.sources.add(source);
        source.onended = () => {
          this.sources.delete(source);
          source.disconnect();
        };
        const now = this.context.currentTime;
        if (!started || nextAt < now) nextAt = now + 0.015;
        const level = Math.min(
          1,
          Math.sqrt(part.reduce((sum, value) => sum + value * value, 0) / part.length) * 5,
        );
        const startFrame = Math.round(nextAt * outputRate);
        const startAt = startFrame / outputRate;
        const timer = setTimeout(
          () => {
            this.timers.delete(timer);
            if (generation === this.generation && !this.paused) this.onLevel(level);
          },
          Math.max(0, startAt - this.context.currentTime) * 1000,
        );
        this.timers.add(timer);
        source.start(startAt);
        this.playedSegments.push({ at: startAt, duration: part.length / outputRate });
        if (!started) {
          started = true;
          onStarted?.();
        }
        nextAt = (startFrame + part.length) / outputRate;
      }
      if (decoded || chunk?.done) break;
    }
    decoder.finish();
    while (nextAt > this.context.currentTime) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await this.waitUntilRunning(generation);
    }
    this.onLevel(0);
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.onLevel(0);
    this.updateContext();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.updateContext();
    this.wakePlayback();
  }

  private updateContext(): void {
    this.contextTransition = this.contextTransition
      .catch(() => undefined)
      .then(async () => {
        if (this.context.state === 'closed') return;
        if (this.paused) await this.context.suspend();
        else await this.context.resume();
      });
    void this.contextTransition.catch(() => undefined);
  }

  private async waitUntilRunning(generation: number): Promise<void> {
    for (;;) {
      if (generation !== this.generation || this.context.state === 'closed')
        throw new Error('Playback interrupted');
      if (this.paused) {
        await new Promise<void>((resolve) => this.resumeWaiters.add(resolve));
        continue;
      }
      await this.contextTransition;
      if (generation !== this.generation) throw new Error('Playback interrupted');
      if (this.paused) continue;
      if (this.context.state !== 'running') throw new Error('Playback interrupted');
      return;
    }
  }

  private wakePlayback(): void {
    for (const resolve of this.resumeWaiters) resolve();
    this.resumeWaiters.clear();
  }

  cancel(): void {
    this.playedSegments = [];
    ++this.generation;
    this.wakePlayback();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
      }
      source.disconnect();
    }
    this.sources.clear();
    this.onLevel(0);
  }

  close(): void {
    this.cancel();
    void this.context.close().catch(() => undefined);
  }
}
