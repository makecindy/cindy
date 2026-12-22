import path from 'node:path';

import type {
  HookCallback,
  PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import { getDefaultImageResizer, type Logger } from '@cindy/maker-core';

const IMAGE_EXTENSIONS = new Set<string>([
  '.png',
  '.jpg',
  '.jpeg',
  '.jfif',
  '.gif',
  '.bmp',
  '.webp',
  '.avif',
  '.ico',
  '.tiff',
  '.tif',
  '.heic',
  '.heif',
]);

function isImagePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function createReadImageHook(logger: Logger): HookCallback {
  const log = logger.child('hook/read-image');
  const resizer = getDefaultImageResizer();
  return async (input, toolUseId) => {
    if (input.hook_event_name !== 'PreToolUse') {
      return { continue: true };
    }
    const pre = input as PreToolUseHookInput;
    if (pre.tool_name !== 'Read') {
      return { continue: true };
    }
    const toolInput = pre.tool_input as Record<string, unknown> | null | undefined;
    const rawFilePath = toolInput?.file_path;
    if (typeof rawFilePath !== 'string' || rawFilePath.length === 0) {
      return { continue: true };
    }
    if (!isImagePath(rawFilePath)) {
      return { continue: true };
    }

    let shrunkPath: string;
    try {
      shrunkPath = await resizer.process(rawFilePath);
    } catch (e) {
      log.warn('image read shrink threw, passthrough', {
        filePath: rawFilePath,
        error: String(e),
      });
      return { continue: true };
    }

    if (shrunkPath === rawFilePath) {
      log.debug('image read passthrough', {
        filePath: rawFilePath,
        toolUseId,
      });
      return { continue: true };
    }

    log.debug('image read shrunk', {
      original: rawFilePath,
      shrunkTo: shrunkPath,
      toolUseId,
    });
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: {
          ...toolInput,
          file_path: shrunkPath,
        },
      },
    };
  };
}
