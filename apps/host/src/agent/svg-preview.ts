import { fork } from 'node:child_process';
import { createSvgPreviewRenderer, svgPreviewEnv } from '../../../desktop/src/main/cindy-media/svgPreview.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

export function createHostSvgPreviewRenderer(entry: string = hostRuntimeLayout().svgPreview) {
  return createSvgPreviewRenderer(() => {
    const child = fork(entry, [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      execArgv: entry.endsWith('.cjs') ? [] : process.execArgv,
      env: { ...svgPreviewEnv(), CINDY_SVG_PREVIEW: '1' },
    });
    return Object.assign(child, { postMessage: (absPath: string) => child.send(absPath) });
  });
}
