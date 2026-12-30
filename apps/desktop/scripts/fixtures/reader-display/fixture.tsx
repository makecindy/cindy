import { mountPage, subscription } from '../../ui-page/harness';
import { ReaderDisplayMenu } from '../../../src/renderer/components/reader/ReaderDisplayMenu';
import { TextLightbox } from '../../../src/renderer/components/chat/TextLightbox';
import { FileBodyView } from '../../../src/renderer/features/cc-agent/workdir-browse/FileBodyView';
import '../../../src/renderer/features/right-sidebar/plugins/file-browser/FileBrowserBody.css';

const section = (index: number) => `## ${index}. 出发前的准备

先把**路线**和天气看一遍，再决定带多少东西。行李越轻，路上越自在，参考 [装备清单](https://example.com) 即可。

- 换洗衣物两套
- 充电器与 \`USB-C\` 线
- [ ] 确认返程车票

> 慢一点没关系，记得留出发呆的时间。

| 日期 | 地点 | 备注 |
| --- | --- | --- |
| 周六 | 山脚小镇 | 傍晚到达 |
| 周日 | 观景台 | 早起看日出 |

\`\`\`ts
const days = 2;
export const plan = (name: string) => \`\${name}: \${days} days\`;
\`\`\`
`;
const markdown = `# 周末短途计划\n\n${Array.from({ length: 6 }, (_, index) => section(index + 1)).join('\n')}`;
const code = Array.from({ length: 60 }, (_, index) => `export const step${index + 1} = (value: number) => value * ${index + 1};`).join('\n');

mountPage({
  route: '/',
  host: (ctx) => ({
    onSelectionContextMenuAddToChat: subscription('selectionContextMenu'),
    readTextFilePreview: async () => ({ success: true, data: markdown, size: markdown.length }),
    fileBrowser: { onEvent: subscription('file-event') },
    appShortcuts: {
      getState: () => ({ platform: ctx.platform, overrides: {}, globalFailures: [] }),
      onChanged: subscription('shortcuts'),
    },
    deviceLink: { onRemotePush: subscription('remote-push') },
  }),
  render: (ctx) => {
    if (ctx.case === 'lightbox')
      return <TextLightbox filePath="/fixture/plan.md" fileName="plan.md" onClose={() => undefined} forceModal />;
    const relPath = ctx.case === 'code' ? 'plan.ts' : 'plan.md';
    const content = ctx.case === 'code' ? code : markdown;
    return (
      <div className="flex h-screen min-w-0 flex-col overflow-hidden bg-[var(--surface)]">
        <div className="flex justify-end border-b border-[var(--border-default)] px-3 py-1.5">
          <ReaderDisplayMenu />
        </div>
        <div className="rsb-fbody-compact flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <FileBodyView
            workdir="/fixture"
            relPath={relPath}
            content={{ kind: 'text', relPath, content, size: content.length, mtimeMs: 0, truncated: false }}
          />
        </div>
      </div>
    );
  },
});
