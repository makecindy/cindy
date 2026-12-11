import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import remarkGfm from 'remark-gfm';
import remarkDirective from 'remark-directive';
import { stringify } from 'yaml';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { CONTENT_DIR, GENERATED_PAGES, readFrontmatter } from './lib/pages.mjs';
import { assertNoSecrets } from './lib/secrets.mjs';

const slugPattern = '^(start|models|devices|work|channels|plugins|troubleshooting|reference)/[a-z0-9]+(-[a-z0-9]+)*$';
const slugRegex = new RegExp(slugPattern);
const textField = { type: 'string', minLength: 1 };
const requiredObject = properties => ({
  type: 'object', additionalProperties: false, properties, required: Object.keys(properties),
});
const copy = requiredObject({ title: textField, description: textField, body: textField });
export const schema = requiredObject({
  pages: { type: 'array', items: requiredObject({
    slug: { type: 'string', pattern: slugPattern }, sources: { type: 'array', minItems: 1, items: textField }, en: copy, 'zh-cn': copy,
  }) },
  unresolved: { type: 'array', items: textField },
});

export function validSlug(slug) {
  return typeof slug === 'string' && slugRegex.test(slug) && !GENERATED_PAGES.has(slug + '.md');
}

function validateBody(body, original) {
  const parser = unified().use(remarkParse).use(remarkGfm).use(remarkDirective);
  const trustedLinks = new Set();
  function visit(node, collect) {
    if (node.type === 'html' || node.type === 'image' || node.type === 'imageReference') {
      if (!collect) throw Error('Automated guides must contain plain Markdown without HTML or embedded media.');
    }
    if (!collect && node.type.endsWith('Directive') && (node.type !== 'containerDirective'
      || !['cn', 'global', 'note', 'tip', 'caution', 'danger'].includes(node.name)
      || Object.keys(node.attributes ?? {}).length)) throw Error('Unsupported Markdown directive.');
    if (node.url) {
      if (collect) trustedLinks.add(node.url);
      else if (!(trustedLinks.has(node.url) && /^https?:\/\//.test(node.url))
        && !/^(?:\/docs\/(?:en|zh-cn)\/(?:[a-z0-9-]+\/)*|)(?:#[\p{L}\p{N}_-]+)?$/u.test(node.url)) {
        throw Error('New links in an automated guide must point to the docs site.');
      }
    }
    for (const child of node.children ?? []) visit(child, collect);
  }
  visit(parser.parse(original), true);
  visit(parser.parse(body), false);
  if (/^(?:---\s*$|(?:import|export)\s)|:\w+\[.*\]\{|^\s*:::[^\n]*[{}]/m.test(body)) throw Error('Unexpected syntax inside guide body.');
}

export function planUpdates(result, { contentDir = CONTENT_DIR, today = new Date().toISOString().slice(0, 10), revision, forbiddenSecrets = [] } = {}) {
  assertNoSecrets(result, forbiddenSecrets);
  if (!Array.isArray(result?.pages) || !Array.isArray(result.unresolved)) throw Error('Incomplete response from docs review');
  if (result.unresolved.length) throw Error('Docs review needs clarification: ' + result.unresolved.join('\n'));
  const writes = new Map();
  if (revision && !/^[a-f0-9]{40}$/.test(revision)) throw Error('Invalid verification revision');
  const slugs = new Set();
  for (const page of result.pages) {
    if (!validSlug(page?.slug)) throw Error('Invalid or generated guide: ' + page.slug);
    if (slugs.has(page.slug)) throw Error('Duplicate guide: ' + page.slug);
    slugs.add(page.slug);
    if (!Array.isArray(page.sources) || !page.sources.length || page.sources.some(src =>
      typeof src !== 'string' || !/^(?:apps|packages|docs|i18n|scripts|tools)\/[\w./*?-]+$/.test(src) || src.includes('..')
      || src.startsWith('apps/docs/'))) throw Error('Invalid repository sources for ' + page.slug);
    for (const locale of ['zh-cn', 'en']) {
      const value = page[locale];
      if (!value || ['title','description','body'].some(key => typeof value[key] !== 'string' || !value[key].trim())
        || /[\r\n<>]/.test(value.title + value.description)) throw Error('Incomplete localized guide: ' + page.slug);
      const file = path.join(contentDir, locale, page.slug + '.md');
      const existing = fs.existsSync(file) ? readFrontmatter(fs.readFileSync(file, 'utf8')) : { data: {}, body: '' };
      validateBody(value.body, existing.body);
      if (value.title === existing.data?.title && value.description === existing.data.description
        && JSON.stringify(page.sources) === JSON.stringify(existing.data.sources)
        && value.body.trim() === existing.body.trim()) continue;
      const data = { ...existing.data, title: value.title, description: value.description, sources: page.sources, verified: today, ...(revision ? { verifiedRevision: revision } : {}) };
      const rendered = '---\n' + stringify(data, { lineWidth: 0 }) + '---\n\n' + value.body.trim() + '\n';
      assertNoSecrets(rendered, forbiddenSecrets);
      writes.set(file, rendered);
    }
  }
  return writes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(schema));
