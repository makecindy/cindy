// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { act, cleanup, render } from '@testing-library/react';
import katex from 'katex';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { MessageActionContext, PluginMessageBody, PluginMessageSurface } from '@/cindy-brain/PluginMessageSurface';
import type { PluginUiEntry } from '@/cindy-brain/PluginUiContributions';
import { MarkdownRenderer, readMessageBlocks } from '../MarkdownRenderer';
import { tableToTsv } from '../CopyAsImageBlock';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'table-tsv-owner' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  setDataOwnerGeneration('owner');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function appendPluginEntry(): PluginUiEntry {
  return {
    instanceId: 'local__notes',
    contribution: {
      id: 'notes',
      position: 'message.actions',
      title: 'Notes',
      tool: 'notes',
      messageAccess: 'append',
    },
    ghost: {
      dir: '/fixture',
      enabled: true,
      approval: { state: 'approved', revision: 'one' },
      manifest: {
        schemaVersion: 3,
        id: 'notes',
        name: 'Notes',
        version: '1',
        kind: 'chip',
        entry: 'main.js',
      },
    },
  };
}

describe('tableToTsv', () => {
  it('extracts a single KaTeX formula cell from its TeX annotation without duplicating MathML and HTML', () => {
    const { container } = render(
      <MarkdownRenderer
        workingDir=""
        content={'| Metric | Value |\n|---|---|\n| Energy | $E = mc^2$ |'}
      />,
    );
    expect(tableToTsv(container)).toBe('Metric\tValue\nEnergy\tE = mc^2');
  });

  it('extracts a KaTeX fraction cell from its TeX annotation without reversed or zero-width text', () => {
    const { container } = render(
      <MarkdownRenderer
        workingDir=""
        content={'| Name | Formula |\n|---|---|\n| Ratio | $\\frac{a}{b}$ |'}
      />,
    );
    expect(tableToTsv(container)).toBe('Name\tFormula\nRatio\t\\frac{a}{b}');
  });

  it('preserves surrounding text before and after a formula in the same cell', () => {
    const { container } = render(
      <MarkdownRenderer
        workingDir=""
        content={'| Note |\n|---|\n| Energy $E = mc^2$ holds |'}
      />,
    );
    expect(tableToTsv(container)).toBe('Note\nEnergy E = mc^2 holds');
  });

  it('extracts multiple formulas in the same cell', () => {
    const { container } = render(
      <MarkdownRenderer
        workingDir=""
        content={'| Pair |\n|---|\n| $a + b$ and $c + d$ |'}
      />,
    );
    expect(tableToTsv(container)).toBe('Pair\na + b and c + d');
  });

  it('keeps line breaks separated when a formula cell contains <br>', () => {
    const html = `<table><tbody><tr><td>${katex.renderToString('E = mc^2')}<br>second line</td></tr></tbody></table>`;
    const { container } = render(<div dangerouslySetInnerHTML={{ __html: html }} />);
    expect(tableToTsv(container)).toBe('E = mc^2 second line');
  });

  it('keeps block boundaries separated when a formula cell contains multiple paragraphs or divs', () => {
    const html = [
      '<table><tbody>',
      `<tr><td><p>${katex.renderToString('E = mc^2')}</p><p>second paragraph</p></td></tr>`,
      `<tr><td><div>${katex.renderToString('a + b')}</div><div>next row</div></td></tr>`,
      '</tbody></table>',
    ].join('');
    const { container } = render(<div dangerouslySetInnerHTML={{ __html: html }} />);
    expect(tableToTsv(container)).toBe('E = mc^2 second paragraph\na + b next row');
  });

  it('strips plugin additions while keeping a single TeX formula', async () => {
    const content = '| Metric | Value |\n|---|---|\n| Energy | $E = mc^2$ |';
    const surface = new PluginMessageSurface('s', 'm', content, () => readMessageBlocks(content, true), true);
    const { container } = render(
      <MessageActionContext.Provider value={surface}>
        <PluginMessageBody surface={surface}>
          <MarkdownRenderer workingDir="" renderRichAnswers content={content} />
        </PluginMessageBody>
      </MessageActionContext.Provider>,
    );
    const action = appendPluginEntry();
    const { version, blocks } = await surface.prepare(action);
    const formulaBlock = blocks.find((b) => b.kind === 'tableCell' && b.row === 1 && b.column === 1);
    expect(formulaBlock).toBeDefined();
    await act(() =>
      surface.publish(
        action,
        { version, items: [{ block: formulaBlock!.id, position: 'after', text: 'Plugin note' }] },
        new AbortController().signal,
      ),
    );
    expect(container.querySelector('[data-cindy-message-addition]')?.textContent).toBe('Plugin note');
    expect(tableToTsv(container)).toBe('Metric\tValue\nEnergy\tE = mc^2');
  });

  it('falls back to a single copy of visible text when a KaTeX node has no annotation', () => {
    const holder = document.createElement('div');
    holder.innerHTML = katex.renderToString('x + y');
    holder.querySelectorAll('annotation').forEach((node) => node.remove());
    const { container } = render(
      <div dangerouslySetInnerHTML={{ __html: `<table><tbody><tr><td>${holder.innerHTML}</td></tr></tbody></table>` }} />,
    );
    expect(tableToTsv(container)).toBe('x+y');
  });

  it('keeps plain cells on the innerText path and preserves data-cindy-original-cell priority', () => {
    const { container } = render(
      <MarkdownRenderer
        workingDir=""
        content={'| Name | Count |\n|---|---|\n| Alpha | 42 |'}
      />,
    );
    expect(tableToTsv(container)).toBe('Name\tCount\nAlpha\t42');

    const table = document.createElement('table');
    const row = document.createElement('tr');
    const plainCell = document.createElement('td');
    plainCell.textContent = 'fallback text';
    Object.defineProperty(plainCell, 'innerText', {
      configurable: true,
      get: () => 'rendered\twith\nbreaks',
    });
    const overrideCell = document.createElement('td');
    overrideCell.setAttribute('data-cindy-original-cell', 'original\traw\nvalue');
    overrideCell.innerHTML = `${katex.renderToString('E = mc^2')}<span data-cindy-message-addition="true">extra</span>`;
    row.append(plainCell, overrideCell);
    table.append(row);

    expect(tableToTsv(table)).toBe('rendered with breaks\toriginal raw value');
  });
});
