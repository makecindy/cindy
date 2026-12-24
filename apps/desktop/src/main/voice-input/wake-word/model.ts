import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

import type { WakeWordModelSpec } from './protocol.js';

const MODEL_DIR = path.join('voice-models', 'wake-word');

export function wakeWordModelDir(): string {
  const base = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
  return path.join(base, MODEL_DIR);
}

export function resolveWakeWordModelSpec(): WakeWordModelSpec | null {
  const dir = wakeWordModelDir();
  const spec: WakeWordModelSpec = {
    encoder: path.join(dir, 'encoder.int8.onnx'),
    decoder: path.join(dir, 'decoder.onnx'),
    joiner: path.join(dir, 'joiner.int8.onnx'),
    tokens: path.join(dir, 'tokens.txt'),
    lexicon: path.join(dir, 'en.phone'),
  };
  const files = [spec.encoder, spec.decoder, spec.joiner, spec.tokens, spec.lexicon];
  return files.every((file) => fs.existsSync(file)) ? spec : null;
}
