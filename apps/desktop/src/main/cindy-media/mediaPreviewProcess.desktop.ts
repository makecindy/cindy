import { utilityProcess } from 'electron';
import path from 'node:path';
import { svgPreviewEnv } from './svgPreview.js';

const previewServices = {
  'svgPreviewProcess.js': 'cindy-svg-preview',
  'largeImageProcess.js': 'cindy-large-image',
};

export function startMediaPreview(entry: keyof typeof previewServices) {
  return utilityProcess.fork(path.join(__dirname, entry), [], {
    serviceName: previewServices[entry], stdio: 'ignore', env: svgPreviewEnv(),
  });
}
