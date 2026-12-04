import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RemoteDesktopDisplayMode } from '@cindy/device-link';
import { openLinuxX11Socket } from './linuxDisplay';

type Bounds = { x: number; y: number; width: number; height: number };
export type X11BoundsSpace = 'absolute' | 'normalized';
export interface X11ModeTarget {
  bounds: Bounds;
  space: X11BoundsSpace;
}
export interface X11RandrOutput {
  name: string;
  primary: boolean;
  normal: boolean;
  bounds: Bounds;
}
export interface X11RestorableOutput {
  outputName: string;
  originalModeId: string;
  sameDisplay: () => Promise<boolean>;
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

  /** Match an unrotated (`normal`), non-mirrored RandR output strictly within the
   * caller's declared coordinate space (`absolute` RandR root coordinates vs
   * `normalized` coordinates relative to the top-left active output). Never falls
   * back across coordinate spaces, so offset multi-monitor setups cannot hit the
   * wrong output. */
  private matching(outputs: Output[], target: X11ModeTarget): Output | undefined {
    const normalOutputs = outputs.filter((output) => output.normal);
    if (!normalOutputs.length) return undefined;
    let matches: Output[];
    if (target.space === 'absolute') {
      matches = normalOutputs.filter((output) => sameBounds(output.bounds, target.bounds));
    } else {
      const x = Math.min(...outputs.map((output) => output.bounds.x));
      const y = Math.min(...outputs.map((output) => output.bounds.y));
      matches = normalOutputs.filter((output) =>
        sameBounds(
          { ...output.bounds, x: output.bounds.x - x, y: output.bounds.y - y },
          target.bounds,
        ),
      );
    }
    if (matches.length !== 1) return undefined;
    const output = matches[0];
    const modes = output.modes.filter((mode) => mode.width > 0 && mode.height > 0);
    return modes.length > 1 && modes.filter((mode) => mode.current).length === 1
      ? { ...output, modes }
      : undefined;
  }

  async read(target: X11ModeTarget): Promise<RemoteDesktopDisplayMode[]> {
    const display = await this.pin().catch(() => {
      throw unavailable();
    });
    return this.matching(await this.outputs(display), target)?.modes ?? [];
  }

  async available(targets: readonly X11ModeTarget[]): Promise<boolean> {
    if (!targets.length) return false;
    const display = await this.pin().catch(() => {
      throw unavailable();
    });
    const outputs = await this.outputs(display);
    return targets.some((target) => this.matching(outputs, target) !== undefined);
  }

  private async applyMode(
    display: { current(): Promise<boolean>; environment: NodeJS.ProcessEnv },
    output: Output,
    modeId: string,
    beforeChange: () => void,
    onBeforeWrite?: (resolved: X11RestorableOutput) => void,
  ): Promise<void> {
    const currentMode = output.modes.find((mode) => mode.current);
    const selected = output.modes.find((mode) => mode.id === modeId);
    if (!currentMode || !selected || !(await display.current()))
      throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    beforeChange();
    onBeforeWrite?.({
      outputName: output.name,
      originalModeId: currentMode.id,
      sameDisplay: display.current,
    });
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

  async set(
    target: X11ModeTarget,
    modeId: string,
    beforeChange: () => void,
    onBeforeWrite?: (resolved: X11RestorableOutput) => void,
  ): Promise<void> {
    const display = await this.pin().catch(() => {
      throw unavailable();
    });
    const output = this.matching(await this.outputs(display), target);
    if (!output) throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    await this.applyMode(display, output, modeId, beforeChange, onBeforeWrite);
  }

  /** Switch a previously resolved RandR output directly by connector name,
   * avoiding re-matching display bounds when a temporary switch made the
   * current multi-monitor topology ambiguous. */
  async setOutput(
    outputName: string,
    modeId: string,
    beforeChange: () => void,
  ): Promise<void> {
    const display = await this.pin().catch(() => {
      throw unavailable();
    });
    const rawOutput = (await this.outputs(display)).find(
      (candidate) => candidate.name === outputName && candidate.normal,
    );
    const modes = rawOutput?.modes.filter((mode) => mode.width > 0 && mode.height > 0) ?? [];
    const output =
      rawOutput && modes.length > 1 && modes.filter((mode) => mode.current).length === 1
        ? { ...rawOutput, modes }
        : undefined;
    if (!output) throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    await this.applyMode(display, output, modeId, beforeChange);
  }
}

export const linuxX11Modes = new LinuxX11Modes();
