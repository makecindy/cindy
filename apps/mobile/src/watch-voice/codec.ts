/**
 * Deterministic audio codec and linear resampler for Apple Watch <-> iPhone
 * WatchConnectivity binary audio streaming.
 *
 * Self-contained IMA-ADPCM (4-bit DVI) reduces Bluetooth WCSession bandwidth by
 * ~4x (16 kHz mono PCM16: 32 KB/s -> ~8 KB/s) while keeping each packet
 * independently decodable so dropped frames or barge-in flushes never corrupt
 * subsequent frames. Matches `CindyWatchVoiceCodec.swift` bit-for-bit.
 */

const IMA_INDEX_TABLE = [
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8,
] as const;

const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
] as const;

function clampInt16(value: number): number {
  if (value > 32_767) return 32_767;
  if (value < -32_768) return -32_768;
  return value;
}

function clampStepIndex(index: number): number {
  if (index < 0) return 0;
  if (index > 88) return 88;
  return index;
}

export function pcm16BytesToSamples(pcmBytes: Uint8Array): Int16Array {
  const sampleCount = Math.floor(pcmBytes.byteLength / 2);
  const samples = new Int16Array(sampleCount);
  const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = view.getInt16(i * 2, true);
  }
  return samples;
}

export function samplesToPcm16Bytes(samples: Int16Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i]!, true);
  }
  return out;
}

/**
 * Encodes little-endian mono PCM16 bytes into a self-contained IMA-ADPCM packet:
 *   bytes 0..1: initial predictor (int16 LE) = sample[0]
 *   byte  2:    initial stepIndex (uint8, 0..88)
 *   byte  3:    trailingUnusedHighNibble (0 or 1)
 *   bytes 4..:  packed 4-bit nibbles (low nibble first, then high nibble)
 */
export function encodeImaAdpcmPacket(pcmBytes: Uint8Array, initialStepIndex = 0): Uint8Array {
  const samples = pcm16BytesToSamples(pcmBytes);
  const count = samples.length;
  if (count === 0) return new Uint8Array(0);

  let predictor = samples[0]!;
  let stepIndex = clampStepIndex(initialStepIndex);
  const remaining = count - 1;
  const nibbleBytes = Math.ceil(remaining / 2);
  const trailingUnused = remaining % 2 === 1 ? 1 : 0;

  const out = new Uint8Array(4 + nibbleBytes);
  const header = new DataView(out.buffer, out.byteOffset, 4);
  header.setInt16(0, predictor, true);
  out[2] = stepIndex;
  out[3] = trailingUnused;

  let outOffset = 4;
  let lowNibble = 0;
  let hasLow = false;

  for (let i = 1; i < count; i += 1) {
    const sample = samples[i]!;
    const step = IMA_STEP_TABLE[stepIndex]!;
    let diff = sample - predictor;
    let nibble = 0;
    if (diff < 0) {
      nibble = 8;
      diff = -diff;
    }

    let delta = step >> 3;
    if (diff >= step) {
      nibble |= 4;
      diff -= step;
      delta += step;
    }
    if (diff >= (step >> 1)) {
      nibble |= 2;
      diff -= step >> 1;
      delta += step >> 1;
    }
    if (diff >= (step >> 2)) {
      nibble |= 1;
      delta += step >> 2;
    }

    predictor = clampInt16((nibble & 8) !== 0 ? predictor - delta : predictor + delta);
    stepIndex = clampStepIndex(stepIndex + IMA_INDEX_TABLE[nibble]!);

    if (!hasLow) {
      lowNibble = nibble & 0x0f;
      hasLow = true;
    } else {
      out[outOffset++] = lowNibble | ((nibble & 0x0f) << 4);
      hasLow = false;
    }
  }
  if (hasLow) {
    out[outOffset++] = lowNibble;
  }
  return out;
}

/**
 * Decodes a self-contained IMA-ADPCM packet back to little-endian mono PCM16 bytes.
 * Returns null on malformed headers or out-of-range fields.
 */
export function decodeImaAdpcmPacket(packet: Uint8Array): Uint8Array | null {
  if (packet.byteLength === 0) return new Uint8Array(0);
  if (packet.byteLength < 4) return null;

  const header = new DataView(packet.buffer, packet.byteOffset, 4);
  let predictor = header.getInt16(0, true);
  let stepIndex = packet[2]!;
  const trailingUnused = packet[3]!;
  if (stepIndex > 88 || (trailingUnused !== 0 && trailingUnused !== 1)) {
    return null;
  }

  const nibbleBytes = packet.byteLength - 4;
  if (nibbleBytes === 0 && trailingUnused === 1) return null;
  const decodedNibbles = nibbleBytes * 2 - trailingUnused;
  const sampleCount = 1 + decodedNibbles;
  const samples = new Int16Array(sampleCount);
  samples[0] = predictor;

  let sampleIdx = 1;
  for (let byteIdx = 4; byteIdx < packet.byteLength; byteIdx += 1) {
    const packed = packet[byteIdx]!;
    const low = packed & 0x0f;
    const high = (packed >> 4) & 0x0f;

    const nibbles =
      byteIdx === packet.byteLength - 1 && trailingUnused === 1 ? [low] : [low, high];
    for (const nibble of nibbles) {
      const step = IMA_STEP_TABLE[stepIndex]!;
      let delta = step >> 3;
      if ((nibble & 4) !== 0) delta += step;
      if ((nibble & 2) !== 0) delta += step >> 1;
      if ((nibble & 1) !== 0) delta += step >> 2;
      predictor = clampInt16((nibble & 8) !== 0 ? predictor - delta : predictor + delta);
      stepIndex = clampStepIndex(stepIndex + IMA_INDEX_TABLE[nibble]!);
      samples[sampleIdx++] = predictor;
    }
  }

  return samplesToPcm16Bytes(samples);
}

/** Linear mono PCM16 resampler (e.g., 24 kHz downlink -> 16 kHz for Watch Bluetooth budget). */
export function resamplePcm16Linear(
  pcmBytes: Uint8Array,
  sourceRate: number,
  targetRate: number,
  sourceFrameOffset?: number,
): Uint8Array {
  if (sourceRate <= 0 || targetRate <= 0) {
    throw new RangeError(`Invalid sample rates: ${sourceRate} -> ${targetRate}`);
  }
  const input = pcm16BytesToSamples(pcmBytes);
  if (input.length === 0 || sourceRate === targetRate) {
    return samplesToPcm16Bytes(input);
  }
  // An ongoing downlink indexes the same output clock across provider chunks.
  const firstOutput = Math.ceil(((sourceFrameOffset ?? 0) * targetRate) / sourceRate);
  const outputLength = sourceFrameOffset === undefined
    ? Math.max(1, Math.round((input.length * targetRate) / sourceRate))
    : Math.ceil(((sourceFrameOffset + input.length) * targetRate) / sourceRate) - firstOutput;
  const output = new Int16Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const srcPos = ((firstOutput + i) * sourceRate) / targetRate - (sourceFrameOffset ?? 0);
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = input[Math.min(idx, input.length - 1)]!;
    const s1 = input[Math.min(idx + 1, input.length - 1)]!;
    output[i] = clampInt16(Math.round(s0 * (1 - frac) + s1 * frac));
  }
  return samplesToPcm16Bytes(output);
}

export function measurePcm16Energy(pcmBytes: Uint8Array): { rms: number; peak: number; level: number } {
  const sampleCount = Math.floor(pcmBytes.byteLength / 2);
  if (sampleCount === 0) return { rms: 0, peak: 0, level: 0 };
  const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 2);
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const s = view.getInt16(i * 2, true);
    const abs = s < 0 ? -s : s;
    if (abs > peak) peak = abs;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / sampleCount);
  const level = Math.min(1, (rms / 32_768) * 3.8);
  return { rms, peak, level };
}
