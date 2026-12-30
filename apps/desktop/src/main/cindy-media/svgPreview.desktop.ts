import { startMediaPreview } from './mediaPreviewProcess.desktop.js';
import { createSvgPreviewRenderer } from './svgPreview.js';
import { createSvgPreviewResponder } from './svgPreviewResponse.js';

export const renderSvgPreview = createSvgPreviewRenderer(() => startMediaPreview('svgPreviewProcess.js'));

export const svgPreviewResponder = createSvgPreviewResponder(renderSvgPreview);
