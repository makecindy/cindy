import type { AttachedFile } from './fileTypes';
import { createLogger } from './logger';

const INLINE_IMAGE_BUDGET = 8 * 1024 * 1024;
const log = createLogger('ComposerDraftImages');

function decodeInlineImage(payload: string): Uint8Array {
  const decoder = Uint8Array as Uint8ArrayConstructor & { fromBase64?: (value: string) => Uint8Array };
  if (decoder.fromBase64) return decoder.fromBase64(payload);
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < bytes.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function isInlineImage(file: AttachedFile): file is AttachedFile & { base64: string } {
  return file.category === 'image' && !file.url && Boolean(file.base64);
}

export function createDraftImageBudget(ports: {
  sessionId: (key: string) => string | undefined;
  attachments: (key: string) => readonly AttachedFile[];
  replace: (key: string, file: AttachedFile, url: string) => void;
}) {
  const sizes = new Map<string, number>();
  let total = 0;
  let scheduled = false;
  let changed = false;

  function update(key: string, attachments: readonly AttachedFile[], accessed = true) {
    total -= sizes.get(key) ?? 0;
    if (accessed) sizes.delete(key);
    const size = attachments.reduce((sum, file) => sum + (isInlineImage(file) ? file.base64.length : 0), 0);
    if (size) sizes.set(key, size);
    else sizes.delete(key);
    total += size;
  }

  function touch(key: string) {
    const size = sizes.get(key);
    if (!size) return;
    sizes.delete(key);
    sizes.set(key, size);
  }

  async function drain() {
    const failed = new WeakSet<AttachedFile>();
    try {
      do {
        changed = false;
        const candidates = [...sizes.keys()].filter((key) => ports.sessionId(key) !== undefined);
        let bytes = candidates.reduce((sum, key) => sum + sizes.get(key)!, 0);
        for (const key of candidates) {
          if (bytes <= INLINE_IMAGE_BUDGET || changed) break;
          const sessionId = ports.sessionId(key);
          if (sessionId === undefined) continue;
          for (const file of ports.attachments(key)) {
            if (bytes <= INLINE_IMAGE_BUDGET || changed || ports.sessionId(key) !== sessionId) break;
            if (!isInlineImage(file) || failed.has(file)) continue;
            let url: string;
            try {
              const buffer = decodeInlineImage(file.base64);
              const cached = await window.electronAPI.cacheImageFromBuffer({
                sessionId, buffer, mimeType: file.mimeType, suggestedName: file.originalName ?? file.name,
              });
              if (!cached?.url) throw new Error('No cached image reference');
              url = cached.url;
            } catch {
              failed.add(file);
              log.warn('Could not cache inactive draft image; retaining inline payload');
              continue;
            }
            if (ports.sessionId(key) !== sessionId || !ports.attachments(key).includes(file)) break;
            ports.replace(key, file, url);
            bytes -= file.base64.length;
          }
        }
      } while (changed && total > INLINE_IMAGE_BUDGET);
    } finally {
      scheduled = false;
    }
  }

  function request() {
    if (total <= INLINE_IMAGE_BUDGET) return;
    changed = true;
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => { void drain(); });
  }

  return { update, touch, request };
}
