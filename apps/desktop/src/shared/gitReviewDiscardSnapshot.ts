import type { FileDiff, ReviewFileDiscardSnapshot, ReviewFileTarget } from './gitReviewWire.js';

const SHA256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const INITIAL_HASH_STATE = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256Hex(input: string): string {
  const message = new TextEncoder().encode(input);
  const bitLength = message.length * 8;
  const padded = new Uint8Array(Math.ceil((message.length + 9) / 64) * 64);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(padded.length - 4, bitLength >>> 0);
  const hash = Uint32Array.from(INITIAL_HASH_STATE);
  const schedule = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) schedule[index] = view.getUint32(offset + index * 4);
    for (let index = 16; index < 64; index += 1) {
      const previous = schedule[index - 15];
      const prior = schedule[index - 2];
      const low = rotateRight(previous, 7) ^ rotateRight(previous, 18) ^ (previous >>> 3);
      const high = rotateRight(prior, 17) ^ rotateRight(prior, 19) ^ (prior >>> 10);
      schedule[index] = (schedule[index - 16] + low + schedule[index - 7] + high) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let round = 0; round < 64; round += 1) {
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const choose = (e & f) ^ (~e & g);
      const first =
        (h + (rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)) + choose + SHA256_ROUND_CONSTANTS[round] + schedule[round]) >>>
        0;
      const second = ((rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)) + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + first) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (first + second) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }
  return Array.from(hash, (word) => word.toString(16).padStart(8, '0')).join('');
}

export function buildReviewFileDiscardSnapshot(diff: FileDiff): ReviewFileDiscardSnapshot {
  return {
    status: diff.status,
    kind: diff.kind,
    size: diff.size,
    oldOid: diff.index.oldOid,
    newOid: diff.index.newOid,
    rawPatchSha256: diff.rawPatch ? sha256Hex(diff.rawPatch) : null,
    modeOld: diff.mode.old,
    modeNew: diff.mode.new,
  };
}

export function discardTargetFromDiff(diff: FileDiff): ReviewFileTarget {
  return {
    path: diff.path,
    oldPath: diff.oldPath,
    source: diff.source === 'staged' ? 'staged' : 'unstaged',
    expected: buildReviewFileDiscardSnapshot(diff),
  };
}

export function isStaleReviewStageError(message: string | null | undefined): boolean {
  return typeof message === 'string' && /diff is stale/i.test(message);
}
