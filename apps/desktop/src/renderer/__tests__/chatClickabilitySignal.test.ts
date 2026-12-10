import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const CHAT_BODY_FILES = [
  'src/renderer/components/chat/MarkdownRenderer.tsx',
  'src/renderer/components/chat/UserMessage.tsx',
  'src/renderer/components/chat/UserMessageUrlLink.tsx',
] as const;

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8');

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

describe('聊天正文的可点性信号(DESIGN.md §14.5)', () => {
  it('规则②:聊天正文三个文件都不再引用 --msg-link', () => {
    for (const rel of CHAT_BODY_FILES) {
      const code = stripComments(read(rel));
      expect(code, `${rel} 仍在聊天正文里使用 --msg-link`).not.toContain('--msg-link');
    }
  });

  it('规则①:markdown 链接类名是常显下划线,且不带颜色 token', () => {
    const src = read(CHAT_BODY_FILES[0]);
    const decl = /const MARKDOWN_LINK_CLASS = '([^']*)'/.exec(src);
    expect(decl, '未找到 MARKDOWN_LINK_CLASS 定义').not.toBeNull();
    const cls = decl![1];
    expect(cls, '缺少常显下划线').toMatch(/(^|\s)underline(\s|$)/);
    expect(cls, '下划线不得只在 hover 出现').not.toMatch(/hover:underline/);
    expect(cls, '正文链接不应再染主题链接色').not.toContain('--msg-link');
  });

  it('规则①:可点的文件 chip 也有常显下划线(改前只有 hover 变色 + 指针形状)', () => {
    const src = read(CHAT_BODY_FILES[0]);
    const chipStart = src.indexOf('function FileTargetChip');
    expect(chipStart, '未找到 FileTargetChip').toBeGreaterThan(-1);
    const classNameCall = /className=\{cn\(([\s\S]*?)\)\}/.exec(src.slice(chipStart));
    expect(classNameCall, '未找到 FileTargetChip 的 className').not.toBeNull();
    const block = stripComments(classNameCall![1]);
    expect(block, 'FileTargetChip 缺少常显下划线').toMatch(/'underline[^']*'/);
    expect(block, 'chip 底色应与 markdown 行内 code 同 token').toContain('--msg-md-inline-code-bg');
    expect(block, 'chip 不得钉死文字色(应与行内 code 一样继承)').not.toMatch(/'text-\[/);
  });

  it('规则①:正文裸写的路径不进等宽 chip 分支(两端同口径)', () => {
    const src = read(CHAT_BODY_FILES[0]);
    expect(stripComments(src), '裸路径标记未接入 chip 分支判定')
      .toMatch(/if \(fromBarePath \|\| !shouldRenderCodeReferenceLabel\(/);
    expect(stripComments(src), '未从 anchorProps 里剥掉裸路径标记')
      .toMatch(/delete safeProps\[BARE_PATH_ATTR\]/);
  });

  it('规则⑤:远程会话的点亮判据只有一处,且不在本文件里自己判', () => {
    const renderer = stripComments(read(CHAT_BODY_FILES[0]));
    const src = renderer.slice(
      renderer.indexOf('function useResolvedMarkdownTarget('),
      renderer.indexOf('async function activateResolvedLocalTarget('),
    );
    expect(src, '点亮判据不再经 decideRemoteLit').toMatch(/decideRemoteLit\(/);
    expect(src, '本文件又开始自己拿 verdict 做点亮判断了 —— 判据必须单点')
      .not.toMatch(/verdict === '(file|directory|nonfile|unknown)'/);
  });

  it('规则⑤前置:远程点亮态是缓存的**纯派生**,组件不自己存结论', () => {
    const src = stripComments(read(CHAT_BODY_FILES[0]));
    expect(src, '双真值来源回来了 —— memo 那一份不吃缓存变化,必然再漏一条边')
      .not.toMatch(/syncResolved|asyncResolved/);
    expect(src, '缺少统一的派生函数 resolveFromCache').toMatch(/resolveFromCache/);
    expect(src, '渲染态没走 peekRemotePathVerdictForRender —— 乐观点亮态会退回组件自存')
      .toMatch(/peekRemotePathVerdictForRender\(/);
    expect(src, '没有订阅缓存变化 —— 别处写入的确定态传不到本实例')
      .toMatch(/subscribeRemotePathVerdictChange\(/);
  });

  it('规则①:可点的引用 chip 带下划线,不可点的静态 chip 不带(判据单点)', () => {
    const src = read('src/renderer/components/chat/InlineReferenceChip.tsx');
    const interactiveLine = src
      .split('\n')
      .find((l) => l.includes('interactive &&') && l.includes('cursor-pointer'));
    expect(interactiveLine, '未找到 interactive 的样式分支').toBeDefined();
    expect(interactiveLine!, '可点 chip 缺常显下划线').toMatch(/underline/);
    const underlineLines = stripComments(src)
      .split('\n')
      .filter((l) => l.includes('underline'));
    expect(underlineLines, '下划线出现在 interactive 之外的地方').toEqual([interactiveLine!]);
  });

  it('规则①:用户消息气泡里的链接同样常显下划线,不靠 hover', () => {
    for (const rel of [CHAT_BODY_FILES[1], CHAT_BODY_FILES[2]]) {
      const code = stripComments(read(rel));
      expect(code, `${rel} 仍在用 hover:underline 作为可点信号`).not.toContain('hover:underline');
    }
  });
});
