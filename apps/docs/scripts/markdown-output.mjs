import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unified } from 'unified';
import rehypeParse from 'rehype-parse';
import rehypeRemark from 'rehype-remark';
import remarkGfm from 'remark-gfm';
import remarkStringify from 'remark-stringify';
import { select, matches } from 'hast-util-select';
import { toString } from 'hast-util-to-string';
import { remove } from 'unist-util-remove';

// Convert the rendered article, including MDX cards and the current edition's directives.
export function markdownOutput(market) {
  return {
    name: 'cindy-markdown',
    hooks: { 'astro:build:done': async ({ dir }) => {
      const root = fileURLToPath(dir);
      const index = ['# Cindy', ''];
      const full = [];
      const processor = unified().use(rehypeRemark).use(remarkGfm).use(remarkStringify);
      for (const locale of market.locales) {
        index.push('## ' + (locale === 'en' ? 'English' : '简体中文'), '');
        const folder = path.join(root, locale);
        const files = await fs.readdir(folder, { recursive: true });
        for (const file of files.filter(file => path.basename(file) === 'index.html').sort()) {
          const html = await fs.readFile(path.join(folder, file), 'utf8');
          const doc = unified().use(rehypeParse).parse(html);
          const article = select('.sl-markdown-content', doc);
          const title = select('h1', doc);
          if (!article || !title) throw Error('Missing article in ' + file);
          const name = toString(title).trim();
          const desc = select('meta[name=description]', doc)?.properties.content ?? '';
          remove(article, node => node.type === 'element' && matches('.sl-anchor-link, .sr-only, [aria-hidden=true], button', node));
          const md = processor.stringify(await processor.run({ type: 'root', children: article.children }));
          const body = '# ' + name + '\n\n' + (desc ? '> ' + desc + '\n\n' : '') + md;
          const target = path.join(locale, path.dirname(file), 'index.md');
          await fs.writeFile(path.join(root, target), body);
          index.push('- [' + name + '](' + market.site + '/docs/' + target.split(path.sep).join('/') + ')');
          full.push(body);
        }
        index.push('');
      }
      await fs.writeFile(path.join(root, 'llms.txt'), index.join('\n'));
      await fs.writeFile(path.join(root, 'llms-full.txt'), full.join('\n\n'));
    } },
  };
}
