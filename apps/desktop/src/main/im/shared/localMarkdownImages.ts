import { imText } from './imText';
import fs from 'node:fs/promises';
import path from 'node:path';

import { readImRuntimePorts } from './runtimePorts.js';
import { sniffMediaMime } from '../../cindy-media/sniffMediaMime';
import {
  isUnsafeLocalTaskImagePath,
  localTaskImagePath,
  taskImageReferences,
  rewriteTaskImageReferences,
} from '../../cindy-media/taskImageMarkdown';
import { resolveRealpathWithPercentFallback } from '../../percentEncodedPathCore.js';

type TaskImageReferenceLike = ReturnType<typeof taskImageReferences>[number];

const DEFAULT_MAX_IMAGES = 4;
const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;

interface LocalMarkdownImageDeps {
  realpath(value: string): Promise<string>;
  stat(value: string): Promise<{ isFile(): boolean; size: number }>;
  readFile(value: string): Promise<Uint8Array>;
  materialize(sessionId: string, text: string, options?: { skipUrls?: ReadonlySet<string> }): Promise<string>;
  resolveMediaUrl(url: string): { absPath: string };
}

const defaultDeps: LocalMarkdownImageDeps = {
  realpath: (value) => fs.realpath(value),
  stat: (value) => fs.stat(value),
  readFile: (value) => fs.readFile(value),
  materialize: (sessionId, text, options) => readImRuntimePorts().materializeTaskImageText(sessionId, text, options),
  resolveMediaUrl: (url) => ({ absPath: readImRuntimePorts().resolveImageUrl(url) }),
};

function isManagedImageTarget(value: string): boolean {
  return value.startsWith('cindy-media://') || value.startsWith('xdt-image://');
}

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export interface MaterializedLocalMarkdownImages {
  absPaths: string[];
  text: string;
  unsentImages?: number;
  unsentAbsPaths?: string[];
}

export async function materializeLocalMarkdownImages(
  params: {
    text: string;
    workingDir: string;
    sessionId: string;
    maxImages?: number;
    maxImageBytes?: number;
    existingAbsPaths?: string[];
    separateUnsentCount?: boolean;
    skipAbsPath?: (absPath: string, sourceUrl: string) => boolean;
  },
  deps: LocalMarkdownImageDeps = defaultDeps,
): Promise<MaterializedLocalMarkdownImages> {
  const skippedBeforeMaterialize = new Set<string>();
  if (params.skipAbsPath) {
    for (const match of taskImageReferences(params.text)) {
      const rawTarget = match.url;
      const local = localTaskImagePath(rawTarget);
      if (local) {
        let skipped = params.skipAbsPath(local, rawTarget);
        if (!skipped && !isUnsafeLocalTaskImagePath(local)) {
          const resolved = await resolveRealpathWithPercentFallback(local, {
            validateFallback: (candidate) => !isUnsafeLocalTaskImagePath(candidate),
            realpathFn: deps.realpath,
          });
          if (resolved.ok) {
            skipped =
              params.skipAbsPath(resolved.absPath, rawTarget) ||
              params.skipAbsPath(resolved.realPath, rawTarget);
          }
        }
        if (skipped) skippedBeforeMaterialize.add(rawTarget);
        continue;
      }
      if (isManagedImageTarget(rawTarget)) {
        if (params.skipAbsPath(rawTarget, rawTarget)) {
          skippedBeforeMaterialize.add(rawTarget);
          continue;
        }
        try {
          const { absPath } = deps.resolveMediaUrl(rawTarget);
          if (params.skipAbsPath(absPath, rawTarget)) {
            skippedBeforeMaterialize.add(rawTarget);
            continue;
          }
          const sourceReal = await deps.realpath(absPath);
          if (params.skipAbsPath(sourceReal, rawTarget)) {
            skippedBeforeMaterialize.add(rawTarget);
          }
        } catch {
        }
      }
    }
  }
  const sourceText = skippedBeforeMaterialize.size > 0
    ? await deps.materialize(params.sessionId, params.text, { skipUrls: skippedBeforeMaterialize })
    : await deps.materialize(params.sessionId, params.text);
  const matches = taskImageReferences(sourceText);
  if (matches.length === 0) {
    return { absPaths: [], text: sourceText, ...(params.separateUnsentCount ? { unsentImages: 0 } : {}) };
  }

  const maxImages = Math.max(0, params.maxImages ?? DEFAULT_MAX_IMAGES);
  const maxImageBytes = params.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const materializedByRealPath = new Map<string, string>();
  const existingImageKeys = new Map<string, string>();
  for (const existingPath of params.existingAbsPaths ?? []) {
    let existingKey = existingPath;
    try {
      existingKey = await deps.realpath(existingPath);
    } catch {
    }
    materializedByRealPath.set(pathKey(existingKey), existingPath);
    existingImageKeys.set(pathKey(existingPath), pathKey(existingKey));
  }
  const replacements = new Map<string, string>();
  const failedImages = new Map<string, string>();
  const imageKey = (absPath: string) => existingImageKeys.get(pathKey(absPath)) ?? pathKey(absPath);
  const absPaths: string[] = [];

  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const rawTarget = match.url;
    const managed = isManagedImageTarget(rawTarget);
    const local = localTaskImagePath(rawTarget);
    if (!managed && !local) continue;
    replacements.set(rawTarget, rawTarget);
    if (skippedBeforeMaterialize.has(rawTarget)) continue;
    failedImages.set(rawTarget, local ? imageKey(local) : rawTarget);
    if (local) continue;

    if (params.skipAbsPath?.(rawTarget, rawTarget)) {
      failedImages.delete(rawTarget);
      continue;
    }
    try {
      const { absPath } = deps.resolveMediaUrl(rawTarget);
      if (params.skipAbsPath?.(absPath, rawTarget)) {
        failedImages.delete(rawTarget);
        continue;
      }
      failedImages.set(rawTarget, imageKey(absPath));
      const sourceReal = await deps.realpath(absPath);
      if (params.skipAbsPath?.(sourceReal, rawTarget)) {
        failedImages.delete(rawTarget);
        continue;
      }
      const dedupeKey = pathKey(sourceReal);
      failedImages.set(rawTarget, dedupeKey);
      const existing = materializedByRealPath.get(dedupeKey);
      if (existing) {
        failedImages.delete(rawTarget);
        continue;
      }
      if (materializedByRealPath.size >= maxImages) continue;

      const stat = await deps.stat(sourceReal);
      if (!stat.isFile() || stat.size <= 0 || stat.size > maxImageBytes) continue;
      const buffer = await deps.readFile(sourceReal);
      if (buffer.byteLength !== stat.size || buffer.byteLength > maxImageBytes) continue;
      const mimeType = sniffMediaMime(buffer);
      if (!mimeType?.startsWith('image/')) continue;

      materializedByRealPath.set(dedupeKey, sourceReal);
      absPaths.push(sourceReal);
      failedImages.delete(rawTarget);
    } catch {
    }
  }

  const body = rewriteTaskImageReferences(sourceText, replacements, 'alt');
  const failedKeys = new Set(failedImages.values());
  const unsentImages = failedKeys.size;
  if (params.separateUnsentCount) {
    const unsentAbsPaths = [...(params.existingAbsPaths ?? []), ...absPaths]
      .filter((absPath) => failedKeys.has(imageKey(absPath)));
    return { absPaths, text: body, unsentImages, ...(unsentAbsPaths.length > 0 ? { unsentAbsPaths } : {}) };
  }
  const notice = unsentImages > 0 ? imagesNotSentNotice(unsentImages) : '';
  return { absPaths, text: notice ? `${body.trimEnd()}\n\n${notice}` : body };
}

function imagesNotSentNotice(count: number): string {
  return imText('imBot.text.shared.images.notSent', { count });
}

export async function materializeLocalMarkdownImageRefs(
  params: { text: string; sessionId: string },
  deps: Pick<LocalMarkdownImageDeps, 'materialize'> = defaultDeps,
): Promise<string> {
  const sourceText = await deps.materialize(params.sessionId, params.text);
  const failed = new Map<string, string>();
  const titled: TaskImageReferenceLike[] = [];
  for (const ref of taskImageReferences(sourceText)) {
    if (localTaskImagePath(ref.url)) failed.set(ref.url, ref.url);
    else if (ref.title && !ref.identifier && isManagedImageTarget(ref.url)) titled.push(ref);
  }
  let source = sourceText;
  for (const ref of titled.reverse()) {
    source = `${source.slice(0, ref.start)}![${ref.alt.replace(/[\\\[\]]/g, '\\$&')}](${ref.url})${source.slice(ref.end)}`;
  }
  if (failed.size === 0) return source;
  const body = rewriteTaskImageReferences(source, failed, 'alt');
  return `${body.trimEnd()}\n\n${imagesNotSentNotice(failed.size)}`;
}
