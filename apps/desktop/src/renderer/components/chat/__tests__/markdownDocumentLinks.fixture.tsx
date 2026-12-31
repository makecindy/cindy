import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { ToastContainer } from '@/components/ui/toast/ToastContainer';
import { mountPage } from '../../../../../scripts/ui-page/harness';
import { AssistantMessage } from '../AssistantMessage';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { FilePreviewLightboxProvider } from '../FilePreviewLightboxHost';

const workingDir = '/fixture';
const sessionId = 'fixture';
const example = 'docs/example.md';
const literalHashFile = `${example}#draft.md`;
const paragraphs = Array.from({ length: 28 }, (_, index) => `示例文档正文第 ${index + 1} 段。`);
const markdownFiles = new Map([
  [`${workingDir}/${example}`, [
    '# 示例文档',
    '[文内章节](#details)',
    ...paragraphs,
    '### 使用说明',
    ...paragraphs,
    '### Section',
    '### 使用 API',
    '### Details',
    ...paragraphs,
  ].join('\n\n')],
  [`${workingDir}/docs/C#/notes.md`, '# C# 笔记'],
  [`${workingDir}/${literalHashFile}`, '# 文件名包含井号的草稿'],
]);
const links = [
  `[查看说明](${example}#使用说明)`,
  `[查看编码后的说明](${example}#${encodeURIComponent('使用说明')})`,
  `[查看英文标题](${example}#section)`,
  `[查看 API 说明](${example}#使用-api)`,
  `[打开文档](${example})`,
  `[查看不存在的章节](${example}#absent)`,
  `[跳到第 61 行](${example}#L61)`,
  '[打开 C# 笔记](docs/C#/notes.md)',
  `[打开井号草稿](${literalHashFile})`,
  `[打开附件草稿](xdt-file://local/?path=${encodeURIComponent(`${workingDir}/${literalHashFile}`)})`,
].join(' · ');
const markdown = `### 使用说明\n\n### Section\n\n${links}`;

function resolveFile(href: string, dir: string) {
  const filePath = href.startsWith('/') ? href : `${dir}/${href}`;
  return markdownFiles.has(filePath)
    ? { status: 'unique', candidates: [filePath], kind: 'file' }
    : { status: 'none', candidates: [] };
}

mountPage({
  route: `/sessions/${sessionId}`,
  host: ctx => ({
    ...(ctx.case !== 'chinese' && {
      resolvePathBatch: async ({ hrefs, workingDir }: { hrefs: string[]; workingDir: string }) =>
        Object.fromEntries(hrefs.map(href => [href, resolveFile(href, workingDir)])),
    }),
    resolvePath: async ({ href, workingDir }: { href: string; workingDir: string }) => resolveFile(href, workingDir),
    readTextFilePreview: async ({ filePath }: { filePath: string }) => {
      const data = markdownFiles.get(filePath);
      return data
        ? { success: true, data, size: new TextEncoder().encode(data).length }
        : { success: false, reason: 'read_failed' };
    },
  }),
  render: () => (
    <ChatSessionFileProvider value={{ sessionId, workingDir, origin: { kind: 'local' }, localConfirmed: true }}>
      <FilePreviewLightboxProvider>
      <main className="p-6">
        <AssistantMessage
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          content={markdown}
          workingDir={workingDir}
          currentSessionId={sessionId}
        />
        <ToastContainer />
      </main>
      </FilePreviewLightboxProvider>
    </ChatSessionFileProvider>
  ),
});
