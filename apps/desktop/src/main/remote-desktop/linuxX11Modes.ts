import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RemoteDesktopDisplayMode } from '@cindy/device-link';
import { openLinuxX11Socket } from './linuxDisplay';

type Bounds = { x: number; y: number; width: number; height: number };
export interface X11RandrOutput {
  name: string;
  primary: boolean;
  normal: boolean;
  bounds: Bounds;
}
type Output = X11RandrOutput & {
  modes: RemoteDesktopDisplayMode[];
};

const exec = promisify(execFile);
const unavailable = () => new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
const sameBounds = (first: Bounds, second: Bounds) =>
  first.x === second.x &&
  first.y === second.y &&
  first.width === second.width &&
  first.height === second.height;

function validBounds(bounds: Bounds): boolean {
  return (
    Number.isSafeInteger(bounds.x) &&
    Number.isSafeInteger(bounds.y) &&
    Number.isSafeInteger(bounds.width) &&
    Number.isSafeInteger(bounds.height) &&
    bounds.x >= 0 &&
    bounds.y >= 0 &&
    bounds.width > 0 &&
    bounds.height > 0 &&
    bounds.x <= 32767 &&
    bounds.y <= 32767 &&
    bounds.width <= 32767 &&
    bounds.height <= 32767
  );
}

function parseOutputs(report: string): Output[] {
  const outputs: Output[] = [];
  let output: Output | undefined;
  for (const line of report.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      output = undefined;
      const connected =
        /^([\w.-]+) connected (primary )?(\d+)x(\d+)([+-]\d+)([+-]\d+) \(0x[a-f\d]+\) (normal|left|right|inverted)(?: |$)/.exec(
          line,
        );
      if (!connected) continue;
      const [, name, primary, width, height, x, y, rotation] = connected;
      const bounds = { x: Number(x), y: Number(y), width: Number(width), height: Number(height) };
      if (!validBounds(bounds)) continue;
      output = {
        name,
        primary: Boolean(primary),
        normal: rotation === 'normal',
        bounds,
        modes: [],
      };
      outputs.push(output);
    } else if (output) {
      const mode = /^\s+\S+ \(0x([a-f\d]{1,8})\)\s+[\d.]+MHz(.*)$/.exec(line);
      if (mode) {
        output.modes.push({
          id: String(Number.parseInt(mode[1], 16)),
          width: 0,
          height: 0,
          current: mode[2].includes('*current'),
          native: mode[2].includes('+preferred'),
        });
      } else {
        const last = output.modes.at(-1);
        if (!last) continue;
        const width = /^\s+h: width\s+(\d+)/.exec(line);
        const height = /^\s+v: height\s+(\d+)/.exec(line);
        if (width) last.width = Number(width[1]);
        if (height) last.height = Number(height[1]);
      }
    }
  }
  return outputs;
}

/** X11 output identity comes from the active RandR geometry in the same display
 * as Electron's screen. Mirrored geometry is not safe to switch. */
export class LinuxX11Modes {
  constructor(
    private readonly pin: () => Promise<{
      current(): Promise<boolean>;
      environment: NodeJS.ProcessEnv;
    }> = openLinuxX11Socket,
    private readonly run = async (args: string[], env: NodeJS.ProcessEnv) =>
      (await exec('/usr/bin/xrandr', args, { env, timeout: 2500, maxBuffer: 256_000 })).stdout,
  ) {}

  private async outputs(display: {
    current(): Promise<boolean>;
    environment: NodeJS.ProcessEnv;
  }): Promise<Output[]> {
    try {
      const outputs = parseOutputs(await this.run(['--current', '--verbose'], display.environment));
      if (!(await display.current())) throw unavailable();
      return outputs;
    } catch {
      throw unavailable();
    }
  }

  /** Active connected RandR outputs in exact X11 root physical pixels. */
  async readOutputs(): Promise<X11RandrOutput[]> {
    const display = await this.pin().catch(() => {
      throw unavailable();
    });
    return (await this.outputs(display)).map(({ name, primary, normal, bounds }) => ({
      name,
      primary,
      normal,
      bounds,
    }));
  }

  /** `bounds` are X11 pixels, either direct RandR root coordinates or normalized
   * relative to the top-left output (uniform-scale Electron fallback). Mode
   * switching stays restricted to unrotated (`normal`), non-mirrored outputs. */
  private matching(outputs: Output[], bounds: Bounds): Output | undefined {
    const normalOutputs = outputs.filter((output) => output.normal);
    if (!normalOutputs.length) return undefined;
    const exact = normalOutputs.filter((output) => sameBounds(output.bounds, bounds));
    let matches = exact;
    if (matches.length === 0) {
      const x = Math.min(...outputs.map((output) => output.bounds.x));
      const y = Math.min(...outputs.map((output) => output.bounds.y));
      matches = normalOutputs.filter((output) =>
        sameBounds({ ...output.bounds, x: output.bounds.x - x, y: output.bounds.y - y }, bounds),
      );
    }
    if (matches.length !== 1) return undefined;
    const output = matches[0];
    const modes = output.modes.filter((mode) => mode.width > 0 && mode.height > 0);
    return modes.length > 1 && modes.filter((mode) => mode.current).length === 1
      ? { ...output, modes }
      : undefined;
  }

  async read(bounds: Bounds): Promise<RemoteDesktopDisplayMode[]> {
    const display = await this.pin().catch(() => {
      throw unavailable();
    });
    return this.matching(await this.outputs(display), bounds)?.modes ?? [];
  }

  async available(bounds: readonly Bounds[]): Promise<boolean> {
    if (!bounds.length) return false;
    const display = await this.pin().catch(() => {
      throw unavailable();
    });
    const outputs = await this.outputs(display);
    return bounds.some((target) => this.matching(outputs, target) !== undefined);
  }

  async set(bounds: Bounds, modeId: string, beforeChange: () => void): Promise<void> {
    const display = await this.pin().catch(() => {
      throw unavailable();
    });
    const output = this.matching(await this.outputs(display), bounds);
    const selected = output?.modes.find((mode) => mode.id === modeId);
    if (!output || !selected || !(await display.current()))
      throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    beforeChange();
    await this.run(
      ['--output', output.name, '--mode', '0x' + Number(selected.id).toString(16)],
      display.environment,
    ).catch(() => {
      throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    });
    if (!(await display.current())) throw unavailable();
    const actual = (await this.outputs(display))
      .find(({ name }) => name === output.name)
      ?.modes.find((mode) => mode.current);
    if (!(await display.current()) || actual?.id !== modeId)
      throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
  }
}

export const linuxX11Modes = new LinuxX11Modes();
