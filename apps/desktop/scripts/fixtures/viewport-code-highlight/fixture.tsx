import { mountPage } from '../../ui-page/harness';
import { MarkdownRenderer } from '../../../src/renderer/components/chat/MarkdownRenderer';
import { FindInPageBar } from '../../../src/renderer/components/find-in-page/FindInPageBar';

function buildLargeCodeMarkdown(lineCount: number): string {
  const lines: string[] = [];
  for (let i = 0; i < lineCount; i += 1) {
    lines.push(
      `export function computeOrderTotal_${i}(amount: number, taxRate: number): string { const label = "order_${i}"; return label + ":" + (amount * taxRate); }`,
    );
  }
  return ['```ts', ...lines, '```'].join('\n');
}

function buildOversizedListMarkdown(itemCount: number): string {
  const lines: string[] = [];
  for (let i = 0; i < itemCount; i += 1) {
    lines.push(`- sample_item_${i + 1}: synthetic checklist row`);
  }
  return lines.slice(0, 4).join('\r') + '\r\n' + lines.slice(4).join('\n');
}

mountPage({
  render: (ctx) => {
    const mode = ctx.data.mode === 'oversized-list' ? 'oversized-list' : 'large-code';
    const content =
      mode === 'oversized-list'
        ? buildOversizedListMarkdown(10_050)
        : buildLargeCodeMarkdown(900);
    return (
      <div className="relative flex h-screen w-screen flex-col bg-[var(--surface)] text-[var(--text-primary)]">
        <FindInPageBar />
        <main
          data-testid="viewport-code-scroller"
          className="flex-1 overflow-y-auto px-6 py-4"
        >
          <MarkdownRenderer
            workingDir=""
            content={content}
            allowPrivilegedLinks={false}
          />
        </main>
      </div>
    );
  },
});
