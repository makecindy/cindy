import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CONTENT_DIR, LOCALES, REPO_ROOT } from './lib/pages.mjs';

import { mirrors, markdownPath, messagesPath } from './lib/reference-inputs.mjs';

function save(locale, slug, title, description, body) {
  const file = path.join(CONTENT_DIR, locale, slug + '.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ['---', 'title: ' + JSON.stringify(title), 'description: ' + JSON.stringify(description),
    'generated: true', 'editUrl: false', '---', '', body.trim(), ''].join('\n'));
}

export function mirrorBody(source, input) {
  const text = input
    .replace(/^# [^\n]*\n/, '').replace(/^\[(简体中文|English)\]\([^)]+\)\s*$/m, '');
  return text.replace(/(\]\()((?![a-z][a-z\d+.-]*:|#|\/)[^\s)]+)(\))/gi, (_, open, href, close) => {
    const url = new URL(href, 'https://github.com/makecindy/cindy/blob/main/' + source);
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(source), href.split('#')[0]));
    for (const locale of LOCALES) {
      const mirror = mirrors.find(([, stem]) => markdownPath(stem, locale) === target);
      if (mirror) return open + '/docs/' + locale + '/' + mirror[0] + '/' + url.hash + close;
    }
    return open + url.href + close;
  });
}

export function renderErrors(messages) {
  const errors = { ...messages.chat?.remoteError, ...messages.ipcError };
  return Object.entries(errors)
    .filter(([code, msg]) => /^[A-Z][A-Z_0-9]+$/.test(code) && typeof msg === 'string')
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([code, msg]) => '## ' + code + '\n\n' + msg.replace(/\{\{([^}]+)\}\}/g, '‹$1›').replace(/</g, '&lt;'))
    .join('\n\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const locale of LOCALES) {
    const index = locale === 'en' ? 1 : 0;
    for (const [slug, stem, titles, descriptions] of mirrors) {
      const source = markdownPath(stem, locale);
      save(locale, slug, titles[index], descriptions[index], mirrorBody(source, fs.readFileSync(path.join(REPO_ROOT, source), 'utf8')));
    }
    const messages = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, messagesPath(locale)), 'utf8'));
    save(locale, 'reference/errors', ['错误代码速查', 'Error code reference'][index],
      ['按桌面版显示的错误代码查找原因和操作提示。', 'Find the recovery message for a desktop error code.'][index], renderErrors(messages));
  }
}
