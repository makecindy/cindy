import { createHash } from 'node:crypto';
import fs from 'node:fs';

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function sha256File(filePath) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function normalizeExpectedSha256(expected) {
  if (typeof expected !== 'string') return null;
  const m = expected.trim().toLowerCase().match(/^(?:sha256:)?([0-9a-f]{64})$/);
  return m ? m[1] : null;
}

export function assertSha256({ actualHex, expected, label }) {
  const want = normalizeExpectedSha256(expected);
  if (!want) {
    throw new Error(`Refusing ${label}: no trusted sha256 available to verify against (got ${JSON.stringify(expected ?? null)})`);
  }
  const got = String(actualHex).trim().toLowerCase();
  if (got !== want) {
    throw new Error(`SHA256 mismatch for ${label}: expected ${want}, got ${got}`);
  }
  return want;
}

export function verifyFileSha256OrRemove(filePath, expected, label = filePath) {
  let actualHex;
  try {
    actualHex = sha256File(filePath);
  } catch (err) {
    try { fs.rmSync(filePath, { force: true }); } catch { }
    throw new Error(`Failed to hash ${label} at ${filePath}: ${err.message}`);
  }
  try {
    return assertSha256({ actualHex, expected, label });
  } catch (err) {
    try { fs.rmSync(filePath, { force: true }); } catch { }
    throw err;
  }
}
