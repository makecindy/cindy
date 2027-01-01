export interface SvgPreviewProcess {
  postMessage(absPath: string): unknown;
  on(event: 'message' | 'error' | 'exit', listener: (value?: unknown) => void): unknown;
  kill(): unknown;
}

const GIVE_UP_MS = 30_000;
const INHERITED_ENV = ['PATH', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL'];

export function svgPreviewEnv(): Record<string, string> {
  return Object.fromEntries(INHERITED_ENV.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]]));
}

export function createSvgPreviewRenderer(start: () => SvgPreviewProcess): (absPath: string) => Promise<Buffer | null> {
  return absPath => new Promise((resolve) => {
    const child = start();
    const finish = (preview?: unknown) => {
      clearTimeout(timer);
      child.kill();
      resolve(preview instanceof Uint8Array ? Buffer.from(preview) : null);
    };
    const timer = setTimeout(finish, GIVE_UP_MS);
    child.on('message', finish);
    child.on('error', finish);
    child.on('exit', finish);
    child.postMessage(absPath);
  });
}
