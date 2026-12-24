import { useEffect, useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import gallery from '../../../resources/teammate-portrait-gallery.png?url';
import clip from '../../../src/renderer/assets/wallpapers/cindy-studio.mp4?url';
import { ChatImageView } from '../../../src/renderer/components/chat/ChatImageView';
import { ChatVideoView } from '../../../src/renderer/components/chat/ChatVideoView';
import { TextLightbox } from '../../../src/renderer/components/chat/TextLightbox';
import { ChatSessionFileProvider } from '../../../src/renderer/components/chat/ChatSessionFileContext';
import { RightSidebarShell } from '../../../src/renderer/features/right-sidebar/RightSidebarShell';
import { onRequestRightSidebarVisibility } from '../../../src/renderer/features/right-sidebar/lib/sidebarCommands';

const sessionId = 'media-sidebar-sample';
const file = { sessionId, workingDir: '/sample', origin: { kind: 'local' as const } };
const names: Record<string, string> = { document: '分镜.md', sheet: '镜头表.xlsx', archive: '素材.zip' };
const entries = Object.values(names).map(name => ({ name, relPath: name, type: 'file', mtimeMs: 1 }));
const rows = [['镜号', '画面', '时长'], ['01', '晨光透过窗帘', '3 秒'], ['02', '桌面上的笔记本', '2 秒']];
const content = '# 工作室的早晨\n\n## 镜头一\n\n镜头从窗外推向室内，晨光穿过窗帘，慢慢照亮桌面。\n\n## 镜头二\n\n画面移向桌上的笔记本，停留两秒。';

function Conversation({ scenario }: { scenario: string }) {
  const video = scenario === 'video';
  const attachment = names[scenario];
  const [visible, setVisible] = useState(false);
  const [preview, setPreview] = useState(false);
  useEffect(() => onRequestRightSidebarVisibility((action, options) => {
    if (options.sessionId === sessionId) setVisible(action === 'open');
  }), []);
  return (
    <div className="flex h-screen bg-[var(--surface)] text-sm text-[var(--text-primary)]">
      <main className="flex min-w-0 flex-1 flex-col gap-6 p-8">
        <div data-scroll-container className="min-h-0 flex-1 overflow-y-auto">
          <div className="ml-auto w-fit rounded-2xl bg-[var(--surface-chip)] px-4 py-3">
            {attachment ? '帮我整理一下分镜素材。' : video ? '一起看一下这段视频。' : '帮我看看这组伙伴头像。'}
          </div>
          <div className="my-6">{attachment ? '两个镜头的内容放在这个文件里。' : video ? '可以停在需要调整的画面。' : '可以对照原图，告诉我想调整哪一张。'}</div>
          {attachment ? (
            <ChatSessionFileProvider value={file}>
              <button data-attachment className="rounded-xl border px-4 py-3" onClick={() => setPreview(true)}>{attachment}</button>
              {preview && <TextLightbox filePath={'/sample/' + attachment} onClose={() => setPreview(false)} />}
            </ChatSessionFileProvider>
          ) : video ? (
            <ChatVideoView variant="tool-output" sessionId={sessionId}
              filename="工作室.mp4" src={new URL(clip, location.href).href} />
          ) : (
            <ChatImageView variant="user-attached" sessionId={sessionId}
              filename="伙伴头像.png" src={new URL(gallery, location.href).href} />
          )}
          <div className="h-screen" />
        </div>
        <textarea className="resize-none rounded-2xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4" />
      </main>
      {visible && (
        <aside className="w-1/2 border-l border-[var(--border-default)]">
          <RightSidebarShell sessionId={sessionId} workdir="/sample" remoteHostId={null}
            isMac={false} deviceLinkDeviceId={null} onCloseSidebar={() => setVisible(false)} />
        </aside>
      )}
    </div>
  );
}

mountPage({
  route: '/',
  host: {
    ghosts: { listSync: () => ({ ghosts: [] }), onChanged: subscription('ghosts') },
    onRsbBrowserCommand: subscription('browser-command'),
    readTextFilePreview: async () => ({ success: true, data: content, size: content.length }),
    readSpreadsheetPreview: async () => ({
      sheetNames: ['镜头'], sheetIndex: 0, sheetName: '镜头', rows,
      totalRows: rows.length, totalColumns: rows[0].length, truncatedRows: false, truncatedColumns: false,
    }),
    fileBrowser: {
      readFile: async ({ relPath }: { relPath: string }) => relPath === names.document
        ? { ok: true, data: { relPath, content, size: content.length, mtimeMs: 1, truncated: false } }
        : { ok: false, code: 'BINARY_FILE', message: 'binary' },
      stat: async ({ relPath }: { relPath: string }) => ({ type: 'file', relPath, size: 5120, mtimeMs: 1 }),
      listDir: async () => entries,
      listAllFiles: async () => Object.values(names),
      startWatch: async () => undefined,
      stopWatch: async () => undefined,
      onEvent: subscription('file-tree'),
    },
    search: { onEvent: subscription('search') },
    onSelectionContextMenuAddToChat: subscription('selection'),
  },
  render: (ctx) => <Conversation scenario={ctx.case} />,
});
