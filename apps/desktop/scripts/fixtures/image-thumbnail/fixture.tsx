import { useEffect, useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { ChatImageView } from '../../../src/renderer/components/chat/ChatImageView';
import { ChatSessionFileProvider } from '../../../src/renderer/components/chat/ChatSessionFileContext';
import { FileLightbox } from '../../../src/renderer/components/chat/FileLightbox';
import { FileBodyView } from '../../../src/renderer/features/cc-agent/workdir-browse/FileBodyView';
import type { FileContent } from '../../../src/renderer/features/cc-agent/workdir-browse/hooks/useFileContent';
import { MediaPreviewTabBody } from '../../../src/renderer/features/right-sidebar/plugins/media-preview/MediaPreviewTabBody';
import type { TabKindHostContext } from '../../../src/renderer/features/right-sidebar/types';
import { isRemoteMediaUrl, parseRemoteMediaPreview, rewriteToRemoteMedia } from '../../../src/shared/remoteMediaUrl';

const WIDTH = 2400;
const HEIGHT = 1500;
const source = rewriteToRemoteMedia('xdt-file://local/?path=%2Fsample%2Fplan.png', 'studio');
const LOCAL_COPY = '/cache/plan.png';
const TOTAL = 12 * 1024 * 1024;
const isPictureUrl = (url: string) => isRemoteMediaUrl(url) || url.includes(encodeURIComponent(LOCAL_COPY));

type Progress = { requestId?: string; received: number; total: number; phase: 'download' };
const progressListeners = new Set<(event: Progress) => void>();

function drawPlan(width: number): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = (width * HEIGHT) / WIDTH;
  const c = canvas.getContext('2d')!;
  c.scale(width / WIDTH, width / WIDTH);
  const gradient = c.createLinearGradient(0, 0, WIDTH, HEIGHT);
  gradient.addColorStop(0, '#d8e3ef');
  gradient.addColorStop(1, '#f2e7d8');
  c.fillStyle = gradient;
  c.fillRect(0, 0, WIDTH, HEIGHT);
  c.fillStyle = '#2c2c2a';
  c.font = 'bold 96px sans-serif';
  c.fillText('SAMPLE PLAN', 140, 230);
  c.font = '30px sans-serif';
  for (let row = 0; row < 18; row++) {
    c.fillText(`Line ${row + 1} · synthetic detail text for comparing sharpness`, 140, 340 + row * 60);
  }
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(URL.createObjectURL(blob!)), 'image/png');
  });
}

const fullImageRequested = new Promise<void>((resolve) => {
  window.addEventListener('fixture:send-full-image', () => resolve(), { once: true });
});
const setAttribute = Element.prototype.setAttribute;
const sent = new WeakMap<HTMLImageElement, string>();

function sendImage(image: HTMLImageElement, url: string) {
  if (sent.get(image) === url) return;
  sent.set(image, url);
  const preview = parseRemoteMediaPreview(url);
  void (preview ? drawPlan(preview.maxWidth) : fullImageRequested.then(() => drawPlan(WIDTH)))
    .then((drawn) => setAttribute.call(image, 'src', drawn));
}

Element.prototype.setAttribute = function (name, value) {
  if (this instanceof HTMLImageElement && name === 'src' && isPictureUrl(value)) sendImage(this, value);
  else setAttribute.call(this, name, value);
};
const srcProperty = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!;
Object.defineProperty(HTMLImageElement.prototype, 'src', {
  ...srcProperty,
  set(this: HTMLImageElement, value: string) {
    if (isPictureUrl(value)) sendImage(this, value);
    else srcProperty.set!.call(this, value);
  },
});

function FileBrowserPane() {
  const [content, setContent] = useState<FileContent>({
    kind: 'fetching', requestId: 'fixture', received: TOTAL / 3, total: TOTAL, phase: 'download',
  });
  useEffect(() => {
    void fullImageRequested.then(() => setContent({
      kind: 'cached', cachePath: LOCAL_COPY, stat: { relPath: 'plan.png', type: 'file', size: TOTAL, mtimeMs: 0 },
    }));
  }, []);
  return <FileBodyView visible workdir="/sample" relPath="plan.png" deviceId="studio" content={content} />;
}

mountPage({
  route: '/',
  host: () => ({
    fileBrowser: {
      chatFetch: async ({ requestId }: { requestId: string }) => {
        for (const listener of progressListeners) listener({ requestId, received: TOTAL / 3, total: TOTAL, phase: 'download' });
        await fullImageRequested;
        return { ok: true, cachePath: LOCAL_COPY, stale: false };
      },
      chatCancel: async () => {},
      onTransferProgress: (listener: (event: Progress) => void) => {
        progressListeners.add(listener);
        return () => progressListeners.delete(listener);
      },
      onEvent: subscription('file-browser'),
    },
  }),
  render: (ctx) => (
    <div className="flex h-screen bg-[var(--surface)] text-sm text-[var(--text-primary)]">
      {ctx.case === 'files' ? (
        <aside className="ml-auto w-1/2 border-l border-[var(--border-default)]">
          <FileBrowserPane />
        </aside>
      ) : ctx.case === 'download' ? (
        <ChatSessionFileProvider
          value={{ sessionId: 'fixture-session', workingDir: '/sample', origin: { kind: 'device', deviceId: 'studio' } }}
        >
          <main className="p-8">设计图放在这里，可以点开看细节。</main>
          <FileLightbox filePath="/sample/plan.png" forceModal onClose={() => {}} />
        </ChatSessionFileProvider>
      ) : ctx.case === 'sidebar' ? (
        <aside className="ml-auto flex w-1/2 border-l border-[var(--border-default)]">
          <MediaPreviewTabBody
            state={{ kind: 'image', src: source, name: 'plan.png' }}
            ctx={{} as TabKindHostContext}
          />
        </aside>
      ) : (
        <main className="flex flex-col gap-6 p-8">
          <div>设计图放在这里，可以点开看细节。</div>
          <ChatImageView variant="tool-output" filename="plan.png" src={source} />
        </main>
      )}
    </div>
  ),
});
