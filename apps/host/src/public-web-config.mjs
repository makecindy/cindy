import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function pinnedFile(filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || !fs.constants.O_NOFOLLOW) throw Error();
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > 16384n || (stat.mode & 0o077n) !== 0n || stat.uid !== BigInt(process.getuid())) throw Error();
    const bytes = fs.readFileSync(fd);
    const current = () => {
      const next = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
      return next && next.dev === stat.dev && next.ino === stat.ino && next.ctimeNs === stat.ctimeNs;
    };
    if (!current()) throw Error();
    return { bytes, current };
  } finally { fs.closeSync(fd); }
}

export function readPublicWebConfig(env, profileDir) {
  const { CINDY_HOST_PUBLIC_WEB_PASSWORD_FILE: recordPath, CINDY_HOST_PUBLIC_WEB_INGRESS_FILE: ingressPath } = env;
  if (recordPath === undefined && ingressPath === undefined) return null;
  const record = pinnedFile(recordPath);
  const { publicOrigin, profile, salt, hash, ownerHash } = JSON.parse(record.bytes.toString('utf8'));
  const origin = new URL(publicOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== publicOrigin || origin.hostname.includes('*')
    || ['localhost', '[::1]'].includes(origin.hostname) || origin.hostname.endsWith('.localhost') || origin.hostname.startsWith('127.')
    || typeof profile !== 'string' || !path.isAbsolute(profile) || path.resolve(profile) !== profileDir) throw Error();
  const hex = (value, length) => typeof value === 'string' && value.length === length && !/[^0-9a-f]/.test(value);
  if (!hex(salt, 32) || !hex(hash, 64) || !hex(ownerHash, 64)) throw Error();
  const ingress = pinnedFile(ingressPath);
  const secret = ingress.bytes.toString('utf8').replace(/\r?\n$/, '');
  if (!hex(secret, 64) || secret === hash || secret === ownerHash) throw Error();
  const expected = Buffer.from(secret, 'hex');
  return { origin, ownerHash, salt: Buffer.from(salt, 'hex'), hash: Buffer.from(hash, 'hex'),
    current: () => record.current() && ingress.current(),
    authenticates: value => hex(value, 64) && timingSafeEqual(expected, Buffer.from(value, 'hex')) };
}
