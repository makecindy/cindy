import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const KDE_PORTAL_APP_ID = 'com.xd.cindy.remotedesktop';
const DESKTOP_ENTRY = `[Desktop Entry]
Type=Application
Name=Cindy Remote Desktop
Name[zh_CN]=Cindy 远程桌面
Exec=true
NoDisplay=true
`;

export function parseKdeOutputs(raw: string) {
  const { outputs } = JSON.parse(raw) as {
    outputs: {
      name: string;
      enabled: boolean;
      priority: number;
      scale: number;
      pos: { x: number; y: number };
      size: { width: number; height: number };
    }[];
  };
  const enabled = outputs.filter((o) => o.enabled);
  const left = Math.min(...enabled.map((o) => o.pos.x));
  const top = Math.min(...enabled.map((o) => o.pos.y));
  return enabled
    .sort((a, b) => a.priority - b.priority)
    .map((o) => ({
      name: o.name,
      x: o.pos.x - left,
      y: o.pos.y - top,
      width: Math.round(o.size.width / o.scale),
      height: Math.round(o.size.height / o.scale),
    }))
    .filter(
      (o, index, all) =>
        /^[A-Za-z0-9_.-]{1,80}$/.test(o.name) &&
        [o.x, o.y].every(Number.isSafeInteger) &&
        o.width > 0 &&
        o.height > 0 &&
        all.findIndex((other) => other.x === o.x && other.y === o.y) === index,
    );
}

export async function readKdeOutputs(env: NodeJS.ProcessEnv) {
  const { stdout } = await execFileAsync('kscreen-doctor', ['-j'], {
    env,
    timeout: 3_000,
    maxBuffer: 256 * 1024,
  });
  return parseKdeOutputs(stdout);
}

async function installDesktopEntry(env: NodeJS.ProcessEnv): Promise<void> {
  const dir = path.join(env.XDG_DATA_HOME || path.join(env.HOME || os.homedir(), '.local/share'), 'applications');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${KDE_PORTAL_APP_ID}.desktop`), DESKTOP_ENTRY, { flag: 'wx' }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    },
  );
}

export class KdePortalAccess {
  private supported = false;
  private asking = false;

  constructor(private readonly env: NodeJS.ProcessEnv) {}

  async ready(binary: string | null): Promise<boolean> {
    if (this.supported || !binary) return this.supported;
    try {
      await installDesktopEntry(this.env);
      await execFileAsync(binary, ['--check-portal', KDE_PORTAL_APP_ID], { env: this.env, timeout: 3_000 });
      this.supported = true;
    } catch {
      return false;
    }
    return true;
  }

  async approved(
    binary: string,
    portalArgs: string[],
    onAnswer: (approved: boolean) => void,
  ): Promise<boolean> {
    const saved = await fs.stat(portalArgs[1]).catch(() => null);
    if (saved?.size) return true;
    if (this.asking) return false;
    this.asking = true;
    void execFileAsync(binary, ['--approve-portal', ...portalArgs], { env: this.env })
      .then(
        () => true,
        () => false,
      )
      .then((approved) => {
        this.asking = false;
        onAnswer(approved);
      });
    return false;
  }
}
