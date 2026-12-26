// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import type { Root } from 'mdast';
import type { Parser, Plugin } from 'unified';
import { afterEach, expect, it, vi } from 'vitest';
import { MarkdownRenderer, readMessageBlocks, REMARK_PLUGINS, REMARK_PLUGINS_PRIVILEGED } from '../MarkdownRenderer';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));

const parsed = vi.fn();
const countParses: Plugin<[], string, Root> = function () {
  const parse = this.parser as Parser<Root>;
  this.parser = (source, file) => {
    parsed(source);
    return parse(source, file);
  };
};

afterEach(() => {
  cleanup();
  parsed.mockClear();
});

it('reuses only the original syntax of an unchanged reply across remounts', () => {
  const snapshot = {};
  const content = '完整 **正文** 与 [链接](https://example.org)'.repeat(64);
  const mount = (messageSnapshot: object, text: string) => render(
    <MarkdownRenderer workingDir="" content={text} messageSnapshot={messageSnapshot} />,
  );
  REMARK_PLUGINS_PRIVILEGED.push(countParses);
  try {
    const first = mount(snapshot, content);
    const html = first.container.innerHTML;
    first.unmount();
    const again = mount(snapshot, content);
    expect(again.container.innerHTML).toBe(html);
    expect(again.container.querySelectorAll('strong')).toHaveLength(64);
    expect(parsed).toHaveBeenCalledTimes(1);
    again.unmount();
    mount({}, content).unmount();
    expect(parsed).toHaveBeenCalledTimes(2);
    const edited = mount(snapshot, content + ' 已修改');
    expect(edited.container.textContent).toContain('已修改');
    expect(parsed).toHaveBeenCalledTimes(3);
  } finally {
    REMARK_PLUGINS_PRIVILEGED.pop();
  }
});

it('reads a rendered table without parsing it again or sharing syntax across revisions and link modes', () => {
  const snapshot = {};
  const content = '| Task | Owner |\n| --- | --- |\n' + '| **Review** | [Worker](https://example.org) |\n'.repeat(32);
  REMARK_PLUGINS_PRIVILEGED.push(countParses);
  REMARK_PLUGINS.push(countParses);
  try {
    render(<MarkdownRenderer workingDir="" content={content} messageSnapshot={snapshot} />);
    expect(parsed).toHaveBeenCalledOnce();
    const blocks = readMessageBlocks(content, true, snapshot);
    expect(blocks).toHaveLength(66);
    expect(blocks.at(-1)).toMatchObject({ text: 'Worker', row: 32, column: 1, spans: [{ kind: 'link', start: 0, end: 6 }] });
    expect(parsed).toHaveBeenCalledOnce();
    expect(readMessageBlocks(content, false, snapshot)).toEqual(blocks);
    expect(parsed).toHaveBeenCalledTimes(2);
    expect(readMessageBlocks(content + '\nDone', false, snapshot).at(-1)?.text).toBe('Done');
    expect(parsed).toHaveBeenCalledTimes(3);
  } finally {
    REMARK_PLUGINS.pop();
    REMARK_PLUGINS_PRIVILEGED.pop();
  }
});

it('reparses streaming, differently privileged and oversized replies', () => {
  const snapshot = {};
  const content = '合成正文'.repeat(300);
  const mount = (options: { isStreaming?: boolean; allowPrivilegedLinks?: boolean; content?: string }) => {
    render(<MarkdownRenderer workingDir="" content={content} messageSnapshot={snapshot} {...options} />).unmount();
  };
  REMARK_PLUGINS_PRIVILEGED.push(countParses);
  REMARK_PLUGINS.push(countParses);
  try {
    mount({});
    mount({ isStreaming: true });
    mount({ allowPrivilegedLinks: false });
    expect(parsed).toHaveBeenCalledTimes(3);
    mount({ content: content.repeat(30) });
    mount({ content: content.repeat(30) });
    expect(parsed).toHaveBeenCalledTimes(5);
  } finally {
    REMARK_PLUGINS_PRIVILEGED.pop();
    REMARK_PLUGINS.pop();
  }
});

it('renders the original reply when a syntax tree cannot be copied', () => {
  const content = '合成正文'.repeat(300);
  const uncopiable: Plugin<[], string, Root> = function () {
    const parse = this.parser as Parser<Root>;
    this.parser = (source, file) => {
      const tree = parse(source, file);
      return Object.defineProperty(tree, 'extra', {
        enumerable: true,
        get() { throw new RangeError('deep tree'); },
      });
    };
  };
  const logToMain = vi.fn();
  vi.stubGlobal('electronAPI', { logToMain });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  REMARK_PLUGINS_PRIVILEGED.push(uncopiable);
  try {
    const snapshot = {};
    const revisit = () => {
      const view = render(<MarkdownRenderer workingDir="" content={content} messageSnapshot={snapshot} />);
      expect(view.container.textContent).toContain(content);
      view.unmount();
    };
    revisit();
    revisit();
    expect(logToMain.mock.calls).toEqual([[
      'warn', 'MessageSnapshot', 'syntax fallback {"stage":"copy","code":"TREE_COPY_FAILED"}',
    ]]);
    clock.mockReturnValue(61_000);
    revisit();
    expect(logToMain).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
    vi.unstubAllGlobals();
    REMARK_PLUGINS_PRIVILEGED.pop();
  }
});
