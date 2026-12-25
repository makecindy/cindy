import { utilityProcess } from 'electron';
import path from 'node:path';
import { createSvgPreviewRenderer, svgPreviewEnv } from './svgPreview.js';

export const renderSvgPreview = createSvgPreviewRenderer(() =>
  utilityProcess.fork(path.join(__dirname, 'svgPreviewProcess.js'), [], {
    serviceName: 'cindy-svg-preview', stdio: 'ignore', env: svgPreviewEnv(),
  }));
