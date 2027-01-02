import { sharedTexture, type WebContents } from 'electron';
import { createLogger } from '../logger';
import {
  openWindowsGpuCapture,
  type WindowsGpuCaptureFrame,
  type WindowsGpuCaptureSession,
} from './windowsHost';

const log = createLogger('remote-desktop:gpu-capture');
const FRAME_WAIT_MS = 100;

export const GPU_CAPTURE_FLAG = 'XDT_REMOTE_DESKTOP_GPU_CAPTURE';

export function gpuCaptureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return process.platform === 'win32' && env[GPU_CAPTURE_FLAG] !== '0' &&
    env.XDT_DISABLE_HARDWARE_ACCELERATION !== '1';
}

type GpuCaptureRun = {
  session: WindowsGpuCaptureSession;
  target: WebContents;
  stopped: boolean;
  paused: boolean;
  deliveredFirstFrame: boolean;
  resume?: () => void;
  pendingFrame?: WindowsGpuCaptureFrame;
};

export interface GpuCaptureDependencies {
  open(options: { x: number; y: number; maxEdge: number }): Promise<WindowsGpuCaptureSession>;
  deliver(target: WebContents, frame: WindowsGpuCaptureFrame, released: () => void): Promise<void>;
}

async function deliverSharedTexture(
  target: WebContents,
  frame: WindowsGpuCaptureFrame,
  released: () => void,
): Promise<void> {
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(BigInt(frame.handle));
  const imported = sharedTexture.importSharedTexture({
    textureInfo: {
      pixelFormat: 'nv12',
      codedSize: { width: frame.width, height: frame.height },
      timestamp: Math.round(frame.presentUs),
      handle: { ntHandle: handle },
    },
    allReferencesReleased: released,
  });
  try {
    await sharedTexture.sendSharedTexture({
      frame: target.mainFrame,
      importedSharedTexture: imported,
    });
  } finally {
    imported.release();
  }
}

export class WindowsGpuCapture {
  private run: GpuCaptureRun | null = null;
  private generation = 0;
  private paused = false;

  constructor(
    private readonly dependencies: GpuCaptureDependencies = {
      open: openWindowsGpuCapture,
      deliver: deliverSharedTexture,
    },
  ) {}

  get active(): boolean {
    return this.run !== null;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    const run = this.run;
    if (!run || run.stopped) return;
    run.paused = paused;
    if (!paused && run.resume) {
      const resume = run.resume;
      run.resume = undefined;
      resume();
    }
  }

  async start(
    target: WebContents,
    point: { x: number; y: number },
    maxEdge: number,
    failed: () => void,
  ): Promise<void> {
    this.stopCurrentRun();
    const generation = this.generation;
    const session = await this.dependencies.open({ x: point.x, y: point.y, maxEdge });
    if (generation !== this.generation) {
      session.close();
      throw new Error('DESKTOP_VIDEO_STOPPED');
    }
    const run: GpuCaptureRun = {
      session,
      target,
      stopped: false,
      paused: this.paused,
      deliveredFirstFrame: false,
    };
    this.run = run;
    void this.pump(run).catch((error: unknown) => {
      if (run.stopped) return;
      log.warn('gpu capture failed', error instanceof Error ? error.message : 'unknown');
      if (this.run === run) this.stop();
      failed();
    });
  }

  private stopCurrentRun(): void {
    this.generation++;
    const run = this.run;
    this.run = null;
    if (!run) return;
    run.stopped = true;
    run.paused = false;
    if (run.pendingFrame) {
      const pending = run.pendingFrame;
      run.pendingFrame = undefined;
      run.session.release(pending.slot);
    }
    if (run.resume) {
      const resume = run.resume;
      run.resume = undefined;
      resume();
    }
    run.session.close();
  }

  stop(): void {
    this.paused = false;
    this.stopCurrentRun();
  }

  private async pump(run: GpuCaptureRun): Promise<void> {
    while (!run.stopped) {
      if (run.paused && run.deliveredFirstFrame) {
        await new Promise<void>((resolve) => {
          run.resume = resolve;
        });
        continue;
      }
      if (run.target.isDestroyed()) throw new Error('DESKTOP_VIDEO_STOPPED');
      let frame: WindowsGpuCaptureFrame | null;
      if (run.pendingFrame) {
        frame = run.pendingFrame;
        run.pendingFrame = undefined;
      } else {
        frame = (await run.session.next(FRAME_WAIT_MS)) ?? null;
      }
      if (!frame) continue;
      if (run.stopped) {
        run.session.release(frame.slot);
        continue;
      }
      if (run.paused && run.deliveredFirstFrame) {
        run.pendingFrame = frame;
        continue;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        run.session.release(frame.slot);
      };
      try {
        await this.dependencies.deliver(run.target, frame, release);
        run.deliveredFirstFrame = true;
      } catch (error) {
        release();
        throw error;
      }
    }
  }
}
