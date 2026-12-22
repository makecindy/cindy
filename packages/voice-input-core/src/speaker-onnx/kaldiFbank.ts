const SAMPLE_RATE = 16_000;
const FRAME_LENGTH = 400;
const FRAME_SHIFT = 160;
const FFT_SIZE = 512;
const NUM_FFT_BINS = FFT_SIZE / 2;
const PREEMPH = 0.97;
const LOW_FREQ = 20;
const HIGH_FREQ = SAMPLE_RATE / 2 - 400;
const FLT_EPSILON = 1.1920928955078125e-7;

export const KALDI_FBANK_DIM = 80;

export type FbankFeatures = {
  data: Float32Array;
  numFrames: number;
};

type MelBin = { offset: number; weights: Float32Array };

let povey: Float64Array | null = null;
let melBins: MelBin[] | null = null;
let twiddles: { cos: Float64Array; sin: Float64Array; bitReverse: Uint16Array } | null = null;

function poveyWindow(): Float64Array {
  if (povey) return povey;
  const window = new Float64Array(FRAME_LENGTH);
  const a = (2 * Math.PI) / (FRAME_LENGTH - 1);
  for (let i = 0; i < FRAME_LENGTH; i += 1) window[i] = Math.pow(0.5 - 0.5 * Math.cos(a * i), 0.85);
  povey = window;
  return window;
}

function melScale(freq: number): number {
  return 1127 * Math.log(1 + freq / 700);
}

function melBanks(): MelBin[] {
  if (melBins) return melBins;
  const fftBinWidth = SAMPLE_RATE / FFT_SIZE;
  const melLow = melScale(LOW_FREQ);
  const melHigh = melScale(HIGH_FREQ);
  const delta = (melHigh - melLow) / (KALDI_FBANK_DIM + 1);
  const frequencies = new Float64Array(NUM_FFT_BINS);
  for (let i = 0; i < frequencies.length; i += 1) frequencies[i] = melScale(fftBinWidth * i);
  const bins: MelBin[] = [];
  for (let bin = 0; bin < KALDI_FBANK_DIM; bin += 1) {
    const left = melLow + bin * delta;
    const center = left + delta;
    const right = center + delta;
    let first = -1;
    let last = -1;
    const weights = new Float32Array(NUM_FFT_BINS);
    for (let i = 0; i < NUM_FFT_BINS; i += 1) {
      const mel = frequencies[i];
      if (mel > left && mel < right) {
        weights[i] = mel <= center ? (mel - left) / (center - left) : (right - mel) / (right - center);
        if (first < 0) first = i;
        last = i;
      }
    }
    bins.push(first < 0 ? { offset: 0, weights: new Float32Array(0) } : { offset: first, weights: weights.slice(first, last + 1) });
  }
  melBins = bins;
  return bins;
}

function fftTables() {
  if (twiddles) return twiddles;
  const cos = new Float64Array(FFT_SIZE / 2);
  const sin = new Float64Array(FFT_SIZE / 2);
  for (let i = 0; i < FFT_SIZE / 2; i += 1) {
    cos[i] = Math.cos((2 * Math.PI * i) / FFT_SIZE);
    sin[i] = -Math.sin((2 * Math.PI * i) / FFT_SIZE);
  }
  const bits = Math.log2(FFT_SIZE);
  const bitReverse = new Uint16Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i += 1) {
    let reversed = 0;
    for (let b = 0; b < bits; b += 1) reversed |= ((i >> b) & 1) << (bits - 1 - b);
    bitReverse[i] = reversed;
  }
  twiddles = { cos, sin, bitReverse };
  return twiddles;
}

function powerSpectrum(frame: Float64Array, re: Float64Array, im: Float64Array, power: Float64Array): void {
  const { cos, sin, bitReverse } = fftTables();
  for (let i = 0; i < FFT_SIZE; i += 1) re[bitReverse[i]] = frame[i];
  im.fill(0);
  for (let size = 2; size <= FFT_SIZE; size *= 2) {
    const half = size / 2;
    const step = FFT_SIZE / size;
    for (let k = 0; k < half; k += 1) {
      const wr = cos[k * step];
      const wi = sin[k * step];
      for (let a = k; a < FFT_SIZE; a += size) {
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  for (let i = 0; i <= NUM_FFT_BINS; i += 1) power[i] = re[i] * re[i] + im[i] * im[i];
}

export function fbankFrameCount(numSamples: number): number {
  return Math.floor((numSamples + FRAME_SHIFT / 2) / FRAME_SHIFT);
}

export function computeKaldiFbank(samples: Float32Array): FbankFeatures {
  const numSamples = samples.length;
  const numFrames = numSamples === 0 ? 0 : fbankFrameCount(numSamples);
  const data = new Float32Array(numFrames * KALDI_FBANK_DIM);
  if (numFrames === 0) return { data, numFrames };

  const window = poveyWindow();
  const bins = melBanks();
  const frame = new Float64Array(FFT_SIZE);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const power = new Float64Array(NUM_FFT_BINS + 1);

  for (let f = 0; f < numFrames; f += 1) {
    const begin = FRAME_SHIFT * f + FRAME_SHIFT / 2 - FRAME_LENGTH / 2;
    let mean = 0;
    if (begin >= 0 && begin + FRAME_LENGTH <= numSamples) {
      for (let s = 0; s < FRAME_LENGTH; s += 1) {
        const value = samples[begin + s];
        frame[s] = value;
        mean += value;
      }
    } else {
      for (let s = 0; s < FRAME_LENGTH; s += 1) {
        let index = begin + s;
        while (index < 0 || index >= numSamples) {
          index = index < 0 ? -index - 1 : 2 * numSamples - 1 - index;
        }
        const value = samples[index];
        frame[s] = value;
        mean += value;
      }
    }
    mean /= FRAME_LENGTH;
    let previous = frame[0] - mean;
    frame[0] = (previous - PREEMPH * previous) * window[0];
    for (let s = 1; s < FRAME_LENGTH; s += 1) {
      const current = frame[s] - mean;
      frame[s] = (current - PREEMPH * previous) * window[s];
      previous = current;
    }

    powerSpectrum(frame, re, im, power);

    const row = f * KALDI_FBANK_DIM;
    for (let b = 0; b < KALDI_FBANK_DIM; b += 1) {
      const { offset, weights } = bins[b];
      let energy = 0;
      for (let i = 0; i < weights.length; i += 1) energy += weights[i] * power[offset + i];
      data[row + b] = Math.log(Math.max(energy, FLT_EPSILON));
    }
  }
  return { data, numFrames };
}

export function subtractFbankMean(features: FbankFeatures): void {
  const { data, numFrames } = features;
  if (numFrames === 0) return;
  for (let b = 0; b < KALDI_FBANK_DIM; b += 1) {
    let sum = 0;
    for (let f = 0; f < numFrames; f += 1) sum += data[f * KALDI_FBANK_DIM + b];
    const mean = sum / numFrames;
    for (let f = 0; f < numFrames; f += 1) data[f * KALDI_FBANK_DIM + b] -= mean;
  }
}
