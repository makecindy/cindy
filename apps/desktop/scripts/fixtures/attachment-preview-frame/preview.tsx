import { useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { FileLightbox } from '../../../src/renderer/components/chat/FileLightbox';
import { TextLightbox } from '../../../src/renderer/components/chat/TextLightbox';
import { ImageLightbox } from '../../../src/renderer/components/chat/ImageLightbox';
import { FileChangedBadge } from '../../../src/renderer/components/chat/FilePreviewLightboxHost';
import { ChatSessionFileProvider } from '../../../src/renderer/components/chat/ChatSessionFileContext';
import { LOCAL_FILE_ORIGIN } from '../../../src/renderer/lib/sessionFileOrigin';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';

const ARCHIVE = '/fixture/2026-11-03-发票归档.zip';
const ARCHIVE_CACHE = '/fixture/cache-473d6dd49fb70e80510e-internal-name.zip';
const MARKDOWN = '/fixture/2026-11-03-发票核对说明.md';
const CACHED_ARCHIVE = '/fixture/cached/2026-11-03-发票归档.zip';
const CINDY_PACKAGE = '/fixture/example-theme.cindy';
let refreshStarted = false;

function pauseRefresh(phase: 'file' | 'diff') {
  document.body.dataset.reading = phase;
  return new Promise<void>((resolve) => document.body.addEventListener('fixture-read-ready', () => resolve(), { once: true }));
}

async function fileDiff({ sessionId, source, path }: { sessionId: string; source: string; path: string }) {
  const scope = { sessionId, repoRoot: '/fixture' };
  if (source === 'staged') return { scope, diff: null };
  if (refreshStarted) await pauseRefresh('diff');
  const content = refreshStarted ? '已核对三张发票' : '已核对两张发票';
  const line = { index: 0, type: 'add', raw: '+' + content, content, oldLineNumber: null, newLineNumber: 1 };
  return {
    scope,
    diff: {
      id: source + path, path, source, status: 'modified', kind: 'text', additions: 1, deletions: 0,
      rawPatch: '@@ -0,0 +1 @@\n+' + content,
      hunks: [{ index: 0, header: '@@ -0,0 +1 @@', oldStart: 0, oldLines: 0, newStart: 1,
        newLines: 1, section: '', selectableLines: [0], lines: [line] }],
    },
  };
}

const markdown = [
  '# 发票核对说明',
  '本文件为界面检查用的示例文档，不含真实数据。',
  '## 核对步骤',
  '1. 按卡号尾号分组，确认每张发票都有对应的消费记录。\n2. 金额不一致的条目单独列出。\n3. 核对完成后把清单发给财务。',
  '| 卡片 | 发票数 | 状态 |\n| --- | --- | --- |\n| 尾号 1024 | 3 | 已核对 |\n| 尾号 2048 | 2 | 待补充 |\n| 尾号 4096 | 3 | 已核对 |',
  ...Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 段：用于检查长文档在预览窗里的滚动与留白。`),
].join('\n\n');

function sampleImage() {
  const canvas = document.createElement('canvas');
  canvas.width = 1600;
  canvas.height = 1000;
  const c = canvas.getContext('2d')!;
  const gradient = c.createLinearGradient(0, 0, 1600, 1000);
  gradient.addColorStop(0, '#d8e3ef');
  gradient.addColorStop(1, '#f2e7d8');
  c.fillStyle = gradient;
  c.fillRect(0, 0, 1600, 1000);
  c.fillStyle = '#2c2c2a';
  c.font = 'bold 72px sans-serif';
  c.fillText('SAMPLE IMAGE', 96, 160);
  c.font = '44px sans-serif';
  c.fillText('1600 × 1000 · synthetic', 96, 236);
  return canvas.toDataURL('image/png');
}

function Conversation() {
  const bubble = 'rounded-2xl bg-[var(--surface-chip)] px-4 py-3 text-14 leading-relaxed';
  return (
    <main className="flex h-screen flex-col gap-4 overflow-hidden bg-[var(--surface)] px-10 pt-14 text-[var(--text-primary)]">
      <div className="text-13 text-[var(--text-secondary)]">信用卡发票整理</div>
      <div className={`${bubble} self-end`}>把这八张信用卡的发票整理一下，做个核对清单。</div>
      <div className="max-w-[640px] text-14 leading-relaxed">
        已整理完成：八张发票按卡片分组，金额不一致的两条单独标出，核对清单和原始发票一起打包。
      </div>
      <div className="w-fit rounded-xl border border-[var(--border-default)] px-4 py-3 text-13">
        2026-11-03-发票归档.zip · 59.7 KB
      </div>
      <div className="max-w-[640px] text-14 leading-relaxed text-[var(--text-secondary)]">
        需要的话，我可以再按月份拆分成单独的表格。
      </div>
    </main>
  );
}

function Fixture({ kind }: { kind: 'sheet' | 'markdown' | 'image' | 'changed' | 'stale' | 'cindy-package' }) {
  const [open, setOpen] = useState(true);
  const [refreshToken, setRefreshToken] = useState(0);
  const [changed, setChanged] = useState(true);
  const [image] = useState(sampleImage);
  const remote = kind === 'stale';
  return (
    <ChatSessionFileProvider
      value={{
        sessionId: 'fixture-session',
        localConfirmed: kind === 'changed',
        workingDir: '/fixture',
        origin: remote ? { kind: 'device', deviceId: 'device-1' } : LOCAL_FILE_ORIGIN,
      }}
    >
      <Conversation />
      <ToastContainer />
      {open && kind === 'sheet' && <FileLightbox filePath={ARCHIVE_CACHE} fileName={ARCHIVE.split('/').pop()} onClose={() => setOpen(false)} />}
      {open && kind === 'cindy-package' && <FileLightbox filePath={CINDY_PACKAGE} onClose={() => setOpen(false)} />}
      {open && kind === 'markdown' && (
        <TextLightbox filePath={MARKDOWN} onClose={() => setOpen(false)} />
      )}
      {open && kind === 'changed' && (
        <TextLightbox
          filePath={MARKDOWN}
          onClose={() => setOpen(false)}
          refreshToken={refreshToken}
          onRefreshed={(fresh) => { if (fresh) setChanged(false); }}
          changedBadge={changed && <FileChangedBadge onClick={() => {
            refreshStarted = true;
            setRefreshToken((value) => value + 1);
          }} />}
        />
      )}
      {open && kind === 'stale' && (
        <FileLightbox filePath={ARCHIVE} fileName={ARCHIVE.split('/').pop()} onClose={() => setOpen(false)} />
      )}
      {open && kind === 'image' && (
        <ImageLightbox src={image} filename="示例图片.png" onClose={() => setOpen(false)} />
      )}
    </ChatSessionFileProvider>
  );
}

mountPage({
  route: '/',
  host: () => ({
    platform: 'win32',
    gitReview: { fileDiff },
    openSystemPreview: async () => true,
    fileBrowser: {
      chatFetch: async () => ({
        ok: true,
        cachePath: CACHED_ARCHIVE,
        size: 61_133,
        stale: true,
      }),
      readFile: async () => ({ ok: false, code: 'BINARY_FILE', message: 'binary' }),
      stat: async ({ relPath }: { relPath: string }) => ({
        relPath,
        type: relPath ? 'file' : 'directory',
        resolvedPath: relPath ? undefined : '/fixture',
        size: 61_133,
        mtimeMs: new Date('2026-11-03T18:33:00+08:00').getTime(),
        isDirectory: false,
      }),
      onEvent: subscription('file-browser'),
    },
    readTextFilePreview: async () => {
      if (refreshStarted) await pauseRefresh('file');
      return { success: true, data: markdown, size: markdown.length };
    },
    canRevealChatFile: async (filePath: string) => filePath === ARCHIVE_CACHE,
    showItemInFolder: async () => ({ success: false }),
    openPath: async () => '',
    cindyFiles: { open: async (filePath: string) => {
      if (filePath !== CINDY_PACKAGE) throw new Error('Unexpected package path');
      document.body.dataset.cindyPackageOpened = 'true';
      return { type: 'plugin' };
    } },
    ghosts: {
      inspect: async () => ({ manifest: { id: 'example-plugin', name: 'Example plugin' }, packageSha256: 'a'.repeat(64) }),
      listSync: () => ({ ghosts: [] }),
      install: async () => ({ ghost: { manifest: { name: 'Example plugin' } } }),
    },
  }),
  render: (ctx) => (
    <Fixture
      kind={ctx.case === 'markdown' || ctx.case === 'image' || ctx.case === 'changed'
        || ctx.case === 'stale' || ctx.case === 'cindy-package' ? ctx.case : 'sheet'}
    />
  ),
});
