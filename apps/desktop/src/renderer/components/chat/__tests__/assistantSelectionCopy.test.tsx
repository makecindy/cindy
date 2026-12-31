// @vitest-environment jsdom
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from "@/cindy-brain/PluginUiContributions";

import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { BotChatQuoteProvider } from '@/features/bots/botChatQuoteContext';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'copy-test' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
beforeEach(() => {
  vi.spyOn(console, 'error');
});
afterEach(async () => {
  try {
    await act(async () => { cleanup(); });
    expect(vi.mocked(console.error).mock.calls.filter(([message]) =>
      typeof message === 'string' && message.includes('not wrapped in act'),
    )).toEqual([]);
  } finally {
    vi.restoreAllMocks();
  }
});

import type { ClipboardEvent, ReactNode } from 'react';
import { handleAssistantCopy } from '@/lib/assistantSelectionCopy';
import { copyChatSelection } from '../chatSelectionClipboard';
import { AssistantMessage } from '../AssistantMessage';
import { MarkdownRenderer } from '../MarkdownRenderer';

const LIST = '1. alpha\n2. beta [link](https://example.com), **bold**\n3. gamma';

type Pick = (root: HTMLElement) => [Node, number, Node, number];

async function copy(render_: (content: string) => Promise<HTMLElement>, pick: Pick) {
  const root = await render_(LIST);
  const [startNode, startOffset, endNode, endOffset] = pick(root);
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  const setData = vi.fn();
  const notPrevented = fireEvent.copy(root.querySelector('.msg-markdown')!, {
    clipboardData: { setData },
  });
  const html = setData.mock.calls.find(([type]) => type === 'text/html')?.[1] as string | undefined;
  return { prevented: !notPrevented, setData, html };
}

async function renderSettled(element: ReactNode): Promise<HTMLElement> {
  let container!: HTMLElement;
  await act(async () => {
    ({ container } = render(element));
  });
  return container;
}

const renderAssistant = (content: string) =>
  renderSettled(
    <MemoryRouter>
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <AssistantMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/w" content={content} />
        </ConfirmDialogProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );

const renderPlain = (content: string) =>
  renderSettled(<MarkdownRenderer workingDir="/w" content={content} />);

const items = (root: HTMLElement) => root.querySelectorAll('li');
const wholeItem2: Pick = (root) => {
  const li = items(root)[1];
  const linkText = li.querySelector('a')!.firstChild!;
  return [li.firstChild!, 0, linkText, linkText.textContent!.length];
};

describe('assistant reply copy', () => {
  it('writes the item without the list wrapper (#7416)', async () => {
    const { prevented, setData, html } = await copy(renderAssistant, wholeItem2);
    expect(prevented).toBe(true);
    expect(setData).toHaveBeenCalledWith('text/plain', 'beta link');
    expect(html).not.toMatch(/<\/?(ol|li)\b/);
  });

  it('keeps the link when only its text is selected', async () => {
    const { html } = await copy(renderAssistant, (root) => {
      const linkText = items(root)[1].querySelector('a')!.firstChild!;
      return [linkText, 0, linkText, 4];
    });
    expect(html).toMatch(/<a [^>]*href="https:\/\/example\.com"[^>]*>link<\/a>/);
  });

  it('leaves a multi-item selection to native copy', async () => {
    const { prevented, setData } = await copy(renderAssistant, (root) => [
      items(root)[0].firstChild!,
      0,
      items(root)[2].firstChild!,
      5,
    ]);
    expect(prevented).toBe(false);
    expect(setData).not.toHaveBeenCalled();
  });

  it('leaves a selection outside the reply DOM (portal preview) to native copy', async () => {
    const root = await renderAssistant(LIST);
    const [startNode, startOffset, endNode, endOffset] = wholeItem2(root);
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    const setData = vi.fn();
    const preventDefault = vi.fn();
    const portalHost = document.createElement('div');
    document.body.appendChild(portalHost);
    try {
      handleAssistantCopy({
        currentTarget: portalHost,
        clipboardData: { setData },
        preventDefault,
      } as unknown as ClipboardEvent<HTMLElement>);
      expect(setData).not.toHaveBeenCalled();
      expect(preventDefault).not.toHaveBeenCalled();
    } finally {
      portalHost.remove();
      window.getSelection()!.removeAllRanges();
    }
  });

  it('drops the zero-size link menu anchor inside the copied item (TextEdit line break)', async () => {
    const { html } = await copy(renderAssistant, (root) => {
      const li = items(root)[1];
      return [li, 0, li, li.childNodes.length];
    });
    expect(html).not.toContain('data-fixed-menu-anchor');
    expect(html).toMatch(/link<\/a>, <strong[^>]*>bold<\/strong>/);
  });

  it('leaves the same selection outside an assistant reply to native copy', async () => {
    const { prevented, setData } = await copy(renderPlain, wholeItem2);
    expect(prevented).toBe(false);
    expect(setData).not.toHaveBeenCalled();
  });

  it('copies the reply without the hidden goal verdict block', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const root = await renderSettled(
      <MemoryRouter>
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <AssistantMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              workingDir="/w"
              content={'Done.\n{"goal_status":"complete","reason":"ok"}'}
              showActionBar
            />
          </ConfirmDialogProvider>
        </Tooltip.Provider>
      </MemoryRouter>,
    );
    fireEvent.click(within(root).getByRole('button', { name: 'chat.messageActionBar.copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Done.'));
  });

  it('keeps an ordinary JSON reply unchanged when copying', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const content = 'Payload:\n{"name":"demo","count":2}';
    const root = await renderSettled(
      <MemoryRouter>
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <AssistantMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              workingDir="/w"
              content={content}
              showActionBar
            />
          </ConfirmDialogProvider>
        </Tooltip.Provider>
      </MemoryRouter>,
    );
    fireEvent.click(within(root).getByRole('button', { name: 'chat.messageActionBar.copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(content));
  });

  it('quotes a bot reply without its trailing goal verdict block', async () => {
    const quote = vi.fn();
    const root = await renderSettled(
      <MemoryRouter>
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <BotChatQuoteProvider
              value={{
                sessionId: 'bot-session',
                names: { owner: 'Owner', companion: 'Bot' },
                getMessage: () => undefined,
                isFirstReplyFor: () => false,
                showReplyTargets: false,
                quote,
                locate: vi.fn(),
              }}
            >
              <AssistantMessage
                pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
                workingDir="/w"
                currentSessionId="bot-session"
                messageClientId="bot-msg"
                simplifiedBotConversation
                content={'Done.\n{"goal_status":"complete","reason":"ok"}'}
                showActionBar
              />
            </BotChatQuoteProvider>
          </ConfirmDialogProvider>
        </Tooltip.Provider>
      </MemoryRouter>,
    );
    fireEvent.click(within(root).getByRole('button', { name: 'chat.messageActionBar.reply' }));
    expect(quote).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'bot-msg',
      role: 'assistant',
      excerpt: 'Done.',
    }));
  });
});

async function copyInChatStream(
  content: string,
  pick: Pick,
  beforeCopy?: (root: HTMLElement) => void,
) {
  const root = await renderSettled(
    <MemoryRouter>
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <div onCopy={copyChatSelection}>
            <AssistantMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              workingDir="/w"
              content={content}
            />
          </div>
        </ConfirmDialogProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );
  if (beforeCopy) {
    await act(async () => {
      beforeCopy(root);
    });
  }
  const [startNode, startOffset, endNode, endOffset] = pick(root);
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  const setData = vi.fn();
  const notPrevented = fireEvent.copy(root.querySelector('.msg-markdown')!, {
    clipboardData: { setData },
  });
  window.getSelection()!.removeAllRanges();
  const plain = setData.mock.calls.find(([type]) => type === 'text/plain')?.[1] as string | undefined;
  const html = setData.mock.calls.find(([type]) => type === 'text/html')?.[1] as string | undefined;
  return { prevented: !notPrevented, setData, plain, html };
}

describe('single list item sanitization with outer chat clipboard', () => {
  it('sanitizes a fenced code block inside a single list item without adding a list wrapper', async () => {
    const content = '1. Run this:\n\n   ```ts\n   const x = 1;\n   const y = 2;\n   ```\n\n2. Next';
    const { prevented, plain, html } = await copyInChatStream(content, (root) => {
      const li = items(root)[0]!;
      return [li, 0, li, li.childNodes.length];
    });
    expect(prevented).toBe(true);
    expect(plain).toContain('Run this:');
    expect(plain).toContain('const x = 1;');
    expect(plain).toContain('const y = 2;');
    expect(plain).not.toContain('chat.markdownRenderer.copy');
    expect(html).toContain('<code');
    expect(html).not.toMatch(/<\/?(ol|ul|li)\b/);
    expect(html).not.toMatch(/<button\b|<svg\b|data-chat-copy-exclude|\bclass=/);
  });

  it('sanitizes a markdown table inside a single list item without adding a list wrapper', async () => {
    const content = '1. Summary:\n\n   | Key | Val |\n   |---|---|\n   | A | 1 |\n\n2. Next';
    const { prevented, plain, html } = await copyInChatStream(content, (root) => {
      const li = items(root)[0]!;
      return [li, 0, li, li.childNodes.length];
    });
    expect(prevented).toBe(true);
    expect(plain).toContain('Summary:');
    expect(plain).toContain('Key');
    expect(plain).toContain('Val');
    expect(plain).not.toMatch(/chat\.markdownRenderer\.(copy|annotateImage)/);
    expect(html).toContain('<table');
    expect(html).not.toMatch(/<\/?(ol|ul|li)\b/);
    expect(html).not.toMatch(/<button\b|<svg\b|data-chat-copy-exclude|\bclass=/);
  });

  it('exports KaTeX equations inside a single list item as clean MathML without duplicating HTML', async () => {
    const content = '- Formula: $E = mc^2$ and $\\frac{a}{b}$\n- Next';
    const { prevented, plain, html } = await copyInChatStream(content, (root) => {
      const li = items(root)[0]!;
      return [li, 0, li, li.childNodes.length];
    });
    expect(prevented).toBe(true);
    expect(plain).toContain('Formula:');
    expect(plain).not.toContain('\u200b');
    const pasted = document.createElement('div');
    pasted.innerHTML = html ?? '';
    expect(pasted.querySelectorAll('math')).toHaveLength(2);
    expect([...pasted.querySelectorAll('annotation')].map((n) => n.textContent)).toEqual([
      'E = mc^2',
      '\\frac{a}{b}',
    ]);
    expect(pasted.querySelector('.katex-html')).toBeNull();
    expect(pasted.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(html).not.toMatch(/<\/?(ol|ul|li)\b|\bclass=/);
  });

  it.each([
    { index: 0, marker: '☑', label: 'Ship release' },
    { index: 1, marker: '☐', label: 'Write notes' },
  ])('preserves the $marker marker when copying a single task item including its checkbox', async ({ index, marker, label }) => {
    const content = '- [x] Ship release\n- [ ] Write notes';
    const { prevented, plain, html } = await copyInChatStream(content, (root) => {
      const li = items(root)[index]!;
      return [li, 0, li, li.childNodes.length];
    });
    expect(prevented).toBe(true);
    expect(plain).toBe(`${marker} ${label}`);
    const pasted = document.createElement('div');
    pasted.innerHTML = html ?? '';
    expect(pasted.textContent).toBe(`${marker} ${label}`);
    expect(pasted.querySelector('input')).toBeNull();
    expect(html).not.toMatch(/<\/?(ol|ul|li)\b/);
  });

  it('does not prepend a task marker when selecting only trailing words of a task item', async () => {
    const content = '- [x] Ship release\n- [ ] Write notes';
    const { prevented, plain, html } = await copyInChatStream(content, (root) => {
      const li = items(root)[0]!;
      const textNode = [...li.childNodes].find(
        (node): node is Text => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').includes('Ship release'),
      )!;
      const start = textNode.textContent!.indexOf('Ship');
      return [textNode, start, textNode, start + 'Ship release'.length];
    });
    expect(prevented).toBe(true);
    expect(plain).toBe('Ship release');
    expect(html).toBe('Ship release');
    expect(html).not.toMatch(/[☑☐]|<input\b|<\/?(ol|ul|li)\b/);
  });

  it('copies a few words inside a single list item without adding a list wrapper', async () => {
    const { prevented, plain, html } = await copyInChatStream(LIST, (root) => {
      const textNode = items(root)[1]!.firstChild as Text;
      return [textNode, 0, textNode, 4];
    });
    expect(prevented).toBe(true);
    expect(plain).toBe('beta');
    expect(html).toBe('beta');
    expect(html).not.toMatch(/<\/?(ol|ul|li)\b/);
  });

  it('preserves multiline indentation and strips classes when selecting lines inside a code block in a single list item', async () => {
    const content = "1. Example:\n\n   ```ts\n   function greet() {\n     return 'hi';\n   }\n   ```\n\n2. Next";
    const { prevented, plain, html } = await copyInChatStream(content, (root) => {
      const code = items(root)[0]!.querySelector('pre code')! as HTMLElement;
      (code.closest('pre') as HTMLElement).style.whiteSpace = 'pre';
      const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
      const textNodes: Text[] = [];
      while (walker.nextNode()) textNodes.push(walker.currentNode as Text);
      const firstNode = textNodes.find((n) => n.textContent?.includes('function'))!;
      const returnNode = textNodes.find((n) => n.textContent?.includes("return 'hi';")) ?? textNodes.find((n) => n.textContent?.includes("'hi'"))!;
      return [firstNode, 0, returnNode, returnNode.textContent!.length];
    });
    expect(prevented).toBe(true);
    expect(plain).toContain('function greet() {\n  return \'hi\'');
    const pasted = document.createElement('div');
    pasted.innerHTML = html ?? '';
    expect(pasted.textContent).toContain('function greet() {\n  return \'hi\'');
    expect(html).toMatch(/white-space:\s*pre/);
    expect(html).not.toMatch(/<\/?(ol|ul|li)\b|<button\b|\bclass=/);
  });

  it('limits a partial KaTeX equation inside a single list item to the selected portion', async () => {
    const content = '- before $x + y$ after\n- second';
    const { prevented, plain, html } = await copyInChatStream(content, (root) => {
      const li = items(root)[0]!;
      const firstLetter = li.querySelector('.katex-html .mord.mathnormal')!.firstChild!;
      return [li.firstChild!, 0, firstLetter, 1];
    });
    expect(prevented).toBe(true);
    expect(plain).toBe('before x');
    const pasted = document.createElement('div');
    pasted.innerHTML = html ?? '';
    expect(pasted.textContent).toBe('before x');
    expect(pasted.querySelector('math, annotation, [aria-hidden="true"]')).toBeNull();
    expect(html).not.toMatch(/<\/?(ol|ul|li)\b|\bclass=/);
  });

  it('keeps a clean anchor without list wrapper or theme classes when selecting half of a link in a single list item', async () => {
    const { prevented, plain, html } = await copyInChatStream(LIST, (root) => {
      const linkText = items(root)[1]!.querySelector('a')!.firstChild!;
      return [linkText, 0, linkText, 2];
    });
    expect(prevented).toBe(true);
    expect(plain).toBe('li');
    const pasted = document.createElement('div');
    pasted.innerHTML = html ?? '';
    const anchor = pasted.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe('https://example.com');
    expect(anchor?.textContent).toBe('li');
    expect(html).not.toMatch(/<\/?(ol|ul|li)\b|\bclass=/);
  });

  it('still hands a single list item containing an image to the outer chat copy handler', async () => {
    const content = '- Photo ![pic](https://example.com/a.png)\n- Next';
    const { prevented, html } = await copyInChatStream(
      content,
      (root) => {
        const li = items(root)[0]!;
        return [li, 0, li, li.childNodes.length];
      },
      (root) => {
        const image = root.querySelector('img')!;
        fireEvent.load(image);
      },
    );
    expect(prevented).toBe(true);
    const pasted = document.createElement('div');
    pasted.innerHTML = html ?? '';
    expect(pasted.querySelector('ul > li')).not.toBeNull();
    expect(pasted.querySelector('img')?.getAttribute('src')).toBe('https://example.com/a.png');
    expect(html).not.toMatch(/\bclass=/);
  });

  it('still hands a list item containing a nested list to the outer chat copy handler', async () => {
    const content = '- Parent\n  - Child\n- Sibling';
    const { prevented, plain, html } = await copyInChatStream(content, (root) => {
      const li = items(root)[0]!;
      return [li, 0, li, li.childNodes.length];
    });
    expect(prevented).toBe(true);
    expect(plain).toContain('Parent');
    expect(plain).toContain('Child');
    const pasted = document.createElement('div');
    pasted.innerHTML = html ?? '';
    expect(pasted.querySelectorAll('ul')).toHaveLength(2);
    expect(pasted.querySelectorAll('li')).toHaveLength(2);
    expect(html).not.toMatch(/\bclass=/);
  });
});
