export function stripTrailingPathSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === '/' || value[end - 1] === '\\')) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function stripWindowsDriveUriSlash(value: string): string {
  if (/^\/[A-Za-z]:$/.test(value)) return `${value.slice(1)}/`;
  return /^\/[A-Za-z]:[\\/]/.test(value) ? value.slice(1) : value;
}

export function posixDrivePathToWin32(value: string): string {
  const driveUri = /^\/([a-zA-Z]):(?:[\\/](.*))?$/.exec(value);
  if (driveUri) return `${driveUri[1].toUpperCase()}:\\${(driveUri[2] ?? '').replace(/\//g, '\\')}`;
  const msys = /^\/([a-zA-Z])\/(.*)$/.exec(value);
  if (msys) return `${msys[1].toUpperCase()}:\\${msys[2].replace(/\//g, '\\')}`;
  return value;
}

const FILE_EXTENSION = /(?:\.tar)?\.[A-Za-z0-9_-]{1,16}$/i;

export function truncateFileName(name: string, maxChars: number, maxBytes: number): string {
  const encoder = new TextEncoder();
  const byteLength = (value: string) => encoder.encode(value).length;
  if (name.length <= maxChars && byteLength(name) <= maxBytes) return name;
  const extension = FILE_EXTENSION.exec(name)?.[0] ?? '';
  const stem = name.slice(0, name.length - extension.length);
  const charBudget = maxChars - extension.length;
  const byteBudget = maxBytes - byteLength(extension);
  const take = (parts: Iterable<string>) => {
    let out = '';
    for (const part of parts) {
      if (out.length + part.length > charBudget || byteLength(out + part) > byteBudget) break;
      out += part;
    }
    return out.replace(/[.\s]+$/, '');
  };
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(stem);
  return `${take(Array.from(graphemes, item => item.segment)) || take(stem)}${extension}`;
}
