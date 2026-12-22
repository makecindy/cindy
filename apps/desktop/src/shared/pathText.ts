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
