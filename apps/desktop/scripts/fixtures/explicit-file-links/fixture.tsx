import { mountPage, forbid, subscription } from '../../ui-page/harness';
import { MarkdownRenderer } from '../../../src/renderer/components/chat/MarkdownRenderer';
import { ChatSessionFileProvider } from '../../../src/renderer/components/chat/ChatSessionFileContext';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';

let restored = false;
const content = '[查看报告](/fixture/report.html)\n\n[下载 PDF](/fixture/report.pdf)\n\n自动识别：/fixture/missing.txt\n\n行内代码：`/fixture/missing.txt`';
const htmlShortcutContent = '[demo.html](documents/demo.html)';
const htmlShortcutSessionId = 'fixture';
const markdownContent = '[查看安装说明](docs/guide.md#安装说明) · [查看英文标题](docs/guide.md#setup) · [查看附件](guide.md)';
const uploadedGuide = { name: 'guide.md', path: '/uploads/guide.md' };

mountPage({
  route: '/sessions/fixture',
  host: ctx => ({
    resolvePath: ctx.case === 'remote' ? forbid('resolvePath on remote file') : async ({ href, refresh }: { href: string; refresh?: boolean }) => {
      if (ctx.case === 'markdown' && refresh && href === 'docs/guide.md') {
        return { status: 'unique', candidates: ['/fixture/docs/guide.md'], kind: 'file' };
      }
      const path = ctx.case === 'html-shortcut' && href === 'documents/demo.html'
        ? '/fixture/documents/demo.html'
        : href.endsWith('.pdf') ? href : undefined;
      return refresh && restored && path
        ? { status: 'unique', candidates: [path], kind: 'file' }
        : { status: 'none', candidates: [] };
    },
    readTextFilePreview: async ({ filePath }: { filePath: string }) => filePath === '/fixture/docs/guide.md'
      ? { success: true, data: '# 安装说明\n\nSetup guide', size: 27 }
      : filePath === uploadedGuide.path
        ? { success: true, data: 'Uploaded guide', size: 14 }
        : { success: false, reason: 'read_failed' },
    openFileInBrowser: async (path: string) => {
      document.documentElement.dataset.openedInBrowser = path;
      return { success: true };
    },
    canRevealChatFile: async (filePath: string) => filePath === '/fixture/report.pdf',
    openPath: async (path: string) => {
      document.documentElement.dataset.openedFile = path;
      return { success: true };
    },
    fileBrowser: {
      chatStat: async () => ({ verdict: 'nonfile' }),
      readFile: async () => ({ ok: false, code: 'BINARY_FILE', message: 'binary' }),
      stat: async ({ relPath }: { relPath: string }) => ({ relPath, type: 'file', size: 128, mtimeMs: 1 }),
      onEvent: subscription('file-browser'),
    },
  }),
  render: ctx => {
    const htmlShortcut = ctx.case === 'html-shortcut';
    const sessionId = htmlShortcut ? htmlShortcutSessionId : undefined;
    return <main style={{ padding: '120px 24px 24px', maxWidth: 560, margin: '0 auto' }}>
      <ChatSessionFileProvider value={{ sessionId, workingDir: '/fixture', origin: ctx.case === 'remote' ? { kind: 'device', deviceId: 'fixture-device' } : { kind: 'local' } }}>
        <MarkdownRenderer
          content={ctx.case === 'markdown' ? markdownContent : htmlShortcut ? htmlShortcutContent : content}
          workingDir="/fixture"
          currentSessionId={sessionId}
          allowPrivilegedLinks={ctx.case !== 'untrusted'}
          localFileRefs={ctx.case === 'markdown' ? [uploadedGuide] : undefined}
        />
      </ChatSessionFileProvider>
      <button data-testid="restore-file" data-ui-page-control onClick={() => { restored = true; }}>恢复测试文件</button>
      <ToastContainer />
    </main>;
  },
});
