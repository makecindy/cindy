import { createRequire } from 'node:module';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MODEL_IMAGE_PREVIEW_BUDGET,
  compressImageBuffer,
  detectSupportedImageMime,
  imageCompressionCacheKey,
  rememberCompressedImage,
} from './image-compressor.js';

type SharpModule = (typeof import('sharp'))['default'];
let sharpInstance: SharpModule | null = null;
let sharpLoadAttempted = false;
function loadSharp(): SharpModule | null {
  if (sharpLoadAttempted) return sharpInstance;
  sharpLoadAttempted = true;
  try {
    const req = createRequire(import.meta.url);
    sharpInstance = req('sharp') as SharpModule;
  } catch {
    sharpInstance = null;
  }
  return sharpInstance;
}

export interface ImageResizerLogger {
  warn(msg: string, meta?: Record<string, unknown>): void;
  debug?(msg: string, meta?: Record<string, unknown>): void;
}

export interface ImageResizerConfig {
  maxEdgePx?: number;
  skipUnderBytes?: number;
  cacheDir?: string;
  cacheLimitBytes?: number;
  concurrency?: number;
  timeoutMs?: number;
  logger?: ImageResizerLogger;
}

const DEFAULTS = {
  maxEdgePx: MODEL_IMAGE_PREVIEW_BUDGET.maxEdgePx,
  skipUnderBytes: 0,
  cacheLimitBytes: 200 * 1024 * 1024,
  concurrency: 2,
  timeoutMs: 5000,
};

function mimeFromPath(absPath: string): string {
  const lower = absPath.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

const VALIDATION_MAX_INPUT_PIXELS = 100_000_000;

interface QueueTask {
  run: () => Promise<void>;
}

export class ImageResizer {
  private readonly cfg: Required<Omit<ImageResizerConfig, 'logger'>> & { logger: ImageResizerLogger | undefined };
  private readonly cacheDirReady: Promise<boolean>;
  private readonly inflight = new Map<string, Promise<string>>();
  private active = 0;
  private readonly waiting: QueueTask[] = [];
  private sweepScheduled = false;

  constructor(cfg: ImageResizerConfig = {}) {
    this.cfg = {
      maxEdgePx: cfg.maxEdgePx ?? DEFAULTS.maxEdgePx,
      skipUnderBytes: cfg.skipUnderBytes ?? DEFAULTS.skipUnderBytes,
      cacheDir:
        cfg.cacheDir ?? path.join(os.tmpdir(), 'maker-core-image-resize'),
      cacheLimitBytes: cfg.cacheLimitBytes ?? DEFAULTS.cacheLimitBytes,
      concurrency: cfg.concurrency ?? DEFAULTS.concurrency,
      timeoutMs: cfg.timeoutMs ?? DEFAULTS.timeoutMs,
      logger: cfg.logger,
    };
    this.cacheDirReady = this.preparePrivateCacheDir()
      .then(() => true)
      .catch((e) => {
        this.cfg.logger?.warn('image-resizer: private cache setup failed', {
          dir: this.cfg.cacheDir,
          error: String(e),
        });
        return false;
      });
  }

  get cacheDir(): string {
    return this.cfg.cacheDir;
  }

  async process(absPath: string): Promise<string> {
    if (!(await this.cacheDirReady)) return absPath;
    if (!absPath || typeof absPath !== 'string') return absPath;
    if (path.dirname(absPath) === this.cfg.cacheDir) return absPath;

    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(absPath);
    } catch {
      return absPath;
    }
    if (!stat.isFile()) return absPath;
    if (stat.size <= this.cfg.skipUnderBytes) return absPath;

    const sharp = loadSharp();
    if (!sharp) {
      this.cfg.logger?.warn('image-resizer: sharp not available, skipping resize', {
        absPath,
      });
      return absPath;
    }

    const inflightKey = JSON.stringify([absPath, stat.mtimeMs, stat.size]);
    const existing = this.inflight.get(inflightKey);
    if (existing) return existing;

    const task = this.runResize(absPath, inflightKey);
    this.inflight.set(inflightKey, task);
    return task;
  }

  private async readAndResize(absPath: string): Promise<string> {
    let source: Buffer;
    try {
      source = await fs.readFile(absPath);
    } catch {
      return absPath;
    }
    if (source.length <= MODEL_IMAGE_PREVIEW_BUDGET.maxBytes) {
      const meta = await loadSharp()!(source).metadata().catch(() => undefined);
      if (!meta || Math.max(meta.width ?? 0, meta.height ?? 0) <= this.cfg.maxEdgePx) return absPath;
    }
    const mimeType = detectSupportedImageMime(source) ?? mimeFromPath(absPath);
    const key = imageCompressionCacheKey(source, {
      mimeType,
      budget: { ...MODEL_IMAGE_PREVIEW_BUDGET, maxEdgePx: this.cfg.maxEdgePx },
    });

    for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
      const cachedPath = path.join(this.cfg.cacheDir, `${key}${ext}`);
      try {
        const cached = await fs.lstat(cachedPath);
        if (!cached.isFile() || cached.isSymbolicLink()) throw new Error('unsafe cache entry');
        rememberCompressedImage(await fs.readFile(cachedPath));
        await fs.chmod(cachedPath, 0o600);
        this.touchAtime(cachedPath).catch(() => undefined);
        return cachedPath;
      } catch {
      }
    }

    return this.doResize(absPath, source, key);
  }

  async validate(absPath: string): Promise<boolean> {
    if (!absPath || typeof absPath !== 'string') return false;
    return (await this.validateInput(absPath, { absPath })) === true;
  }

  async validateBuffer(data: Buffer): Promise<boolean | null> {
    if (!Buffer.isBuffer(data) || data.length === 0) return false;
    return this.validateInput(data, { bytes: data.length });
  }

  private async validateInput(
    input: string | Buffer,
    logMeta: Record<string, unknown>,
  ): Promise<boolean | null> {
    const sharp = loadSharp();
    if (!sharp) return null;

    return this.acquireSlot(async () => {
      const work = sharp(input, {
        failOn: 'error',
        limitInputPixels: VALIDATION_MAX_INPUT_PIXELS,
        sequentialRead: true,
      })
        .rotate()
        .resize({
          width: this.cfg.maxEdgePx,
          height: this.cfg.maxEdgePx,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .toBuffer()
        .then(() => true)
        .catch((error) => {
          this.cfg.logger?.warn('image-resizer: image validation failed', {
            ...logMeta,
            error: String(error),
          });
          return false;
        });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), this.cfg.timeoutMs);
          timer.unref?.();
        });
        const result = await Promise.race([work, timeout]);
        if (result === 'timeout') {
          this.cfg.logger?.warn('image-resizer: image validation timeout', {
            ...logMeta,
            timeoutMs: this.cfg.timeoutMs,
          });
          return null;
        }
        return result;
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
  }

  private async runResize(
    absPath: string,
    inflightKey: string,
  ): Promise<string> {
    const work = this.acquireSlot(() => this.readAndResize(absPath)).finally(() => {
      this.inflight.delete(inflightKey);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), this.cfg.timeoutMs);
        timer.unref?.();
      });
      const result = await Promise.race([work, timeout]);
      if (result === 'timeout') {
        this.cfg.logger?.warn('image-resizer: resize timeout, returning original', { timeoutMs: this.cfg.timeoutMs });
        return absPath;
      }
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async doResize(
    absPath: string,
    source: Buffer,
    key: string,
  ): Promise<string> {
    try {
      const result = await compressImageBuffer({
        bytes: source,
        mimeType: detectSupportedImageMime(source) ?? mimeFromPath(absPath),
        budget: { ...MODEL_IMAGE_PREVIEW_BUDGET, maxEdgePx: this.cfg.maxEdgePx },
      });
      if (!result.changed) return absPath;
      const ext = result.mimeType === 'image/jpeg' ? '.jpg' : result.mimeType === 'image/webp' ? '.webp' : '.png';
      const cachedPath = path.join(this.cfg.cacheDir, `${key}${ext}`);

      const tmpPath = `${cachedPath}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmpPath, result.bytes, { flag: 'wx', mode: 0o600 });
      await fs.rename(tmpPath, cachedPath).catch(async (error) => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        await fs.unlink(tmpPath).catch(() => undefined);
      });
      await fs.chmod(cachedPath, 0o600);
      this.cfg.logger?.debug?.('image-resizer: cached', {
        absPath,
        cachedPath,
        outBytes: result.bytes.length,
      });
      this.scheduleLruSweep();
      return cachedPath;
    } catch (e) {
      this.cfg.logger?.warn('image-resizer: resize failed, returning original', {
        absPath,
        error: String(e),
      });
      return absPath;
    }
  }

  private acquireSlot<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const task: QueueTask = {
        run: async () => {
          try {
            resolve(await fn());
          } catch (e) {
            reject(e);
          } finally {
            this.active--;
            this.pump();
          }
        },
      };
      this.waiting.push(task);
      this.pump();
    });
  }

  private pump(): void {
    while (this.active < this.cfg.concurrency && this.waiting.length > 0) {
      const next = this.waiting.shift();
      if (!next) return;
      this.active++;
      void next.run();
    }
  }

  private async preparePrivateCacheDir(): Promise<void> {
    await fs.mkdir(this.cfg.cacheDir, { recursive: true, mode: 0o700 });
    const cacheDirStat = await fs.lstat(this.cfg.cacheDir);
    if (!cacheDirStat.isDirectory() || cacheDirStat.isSymbolicLink()) {
      throw new Error('cache path is not a private directory');
    }
    await fs.chmod(this.cfg.cacheDir, 0o700);
    const entries = await fs.readdir(this.cfg.cacheDir);
    await Promise.all(
      entries.map(async (name) => {
        const entryPath = path.join(this.cfg.cacheDir, name);
        const entry = await fs.lstat(entryPath).catch(() => null);
        if (entry?.isFile() && !entry.isSymbolicLink()) {
          await fs.chmod(entryPath, 0o600);
        }
      }),
    );
  }

  private async touchAtime(p: string): Promise<void> {
    const now = new Date();
    try {
      await fs.utimes(p, now, now);
    } catch {
    }
  }

  private scheduleLruSweep(): void {
    if (this.sweepScheduled) return;
    this.sweepScheduled = true;
    setImmediate(() => {
      this.sweepLru().finally(() => {
        this.sweepScheduled = false;
      });
    });
  }

  private async sweepLru(): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.cfg.cacheDir);
    } catch {
      return;
    }
    type Item = { p: string; size: number; atimeMs: number };
    const items: Item[] = [];
    for (const name of entries) {
      if (!/\.(?:png|jpe?g|webp)$/.test(name)) continue;
      const p = path.join(this.cfg.cacheDir, name);
      try {
        const st = await fs.stat(p);
        if (!st.isFile()) continue;
        items.push({ p, size: st.size, atimeMs: st.atimeMs });
      } catch {
      }
    }
    let total = items.reduce((s, it) => s + it.size, 0);
    if (total <= this.cfg.cacheLimitBytes) return;
    items.sort((a, b) => a.atimeMs - b.atimeMs);
    for (const it of items) {
      if (total <= this.cfg.cacheLimitBytes) break;
      try {
        await fs.unlink(it.p);
        total -= it.size;
        this.cfg.logger?.debug?.('image-resizer: lru evicted', { p: it.p, size: it.size });
      } catch {
      }
    }
  }
}

let defaultInstance: ImageResizer | null = null;

export function getDefaultImageResizer(): ImageResizer {
  if (!defaultInstance) defaultInstance = new ImageResizer();
  return defaultInstance;
}

export function configureDefaultImageResizer(cfg: ImageResizerConfig): void {
  defaultInstance = new ImageResizer(cfg);
}

export function __resetDefaultImageResizerForTesting(): void {
  defaultInstance = null;
}
