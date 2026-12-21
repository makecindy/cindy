import path from 'node:path';

const MAX_DOWNLOAD_NAME_BYTES = 255;

function utf8Prefix(text: string, budget: number): string {
  if (Buffer.byteLength(text) <= budget) return text;
  let end = 0;
  for (const character of text) {
    budget -= Buffer.byteLength(character);
    if (budget < 0) break;
    end += character.length;
  }
  return text.slice(0, end);
}

export function downloadCandidateName(name: string, n: number): string {
  const overlong = Buffer.byteLength(name) > MAX_DOWNLOAD_NAME_BYTES;
  if (n === 0 && !overlong) return name;
  const suffix = n === 0 ? '' : ` (${n})`;
  const budget = MAX_DOWNLOAD_NAME_BYTES - Buffer.byteLength(suffix);
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const prefix = utf8Prefix(stem, budget - Buffer.byteLength(ext));
  if (!prefix && overlong) return `download${suffix}`;
  return prefix ? `${prefix}${suffix}${ext}` : `${utf8Prefix(name, budget)}${suffix}`;
}
