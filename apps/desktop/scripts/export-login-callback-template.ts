import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { renderAuthLoopbackPage } from '../src/main/authLoopbackCallback.js';
import {
  LOGIN_CALLBACK_LAYOUT_SCRIPT,
  OAUTH_RESULT_HTML_LANG,
  type OAuthResultPageLang,
} from '../src/main/oauthResultPage.js';
import { DEEP_LINK_URL_PREFIX } from '../src/shared/deepLinkSchemes.js';
import {
  loadLoginCallbackCopy,
  OAUTH_RESULT_LANGS,
} from './lib/loginCallbackCopy.js';

const ERROR_DETAIL_PLACEHOLDER = '{{ERROR_DETAIL}}';

const FOCUS_DEEP_LINK = `${DEEP_LINK_URL_PREFIX}focus/desktop-login`;

const DEFAULT_OUT_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../dist/login-callback-template',
);

function parseOutDir(argv: string[]): string {
  const flagIndex = argv.indexOf('--out');
  if (flagIndex === -1) return DEFAULT_OUT_DIR;
  const value = argv[flagIndex + 1];
  if (!value) throw new Error('--out 需要一个目录路径');
  return path.resolve(value);
}

interface ExportedPage {
  lang: OAuthResultPageLang;
  htmlLang: string;
  variant: 'success' | 'error';
  file: string;
  scriptHashes: string[];
}

function renderPage(
  lang: OAuthResultPageLang,
  variant: 'success' | 'error',
): string {
  const copy = loadLoginCallbackCopy(lang);
  const isError = variant === 'error';
  return renderAuthLoopbackPage({
    htmlLang: OAUTH_RESULT_HTML_LANG[lang],
    variant,
    title: isError ? copy.errorTitle : copy.successTitle,
    body: isError ? copy.errorBody : copy.successBody,
    closeCountdown: isError ? undefined : copy.closeCountdown,
    detail: isError ? ERROR_DETAIL_PLACEHOLDER : undefined,
    action: isError ? { href: FOCUS_DEEP_LINK, label: copy.returnButton } : undefined,
  });
}

const LAYOUT_SCRIPT_HASH = `'sha256-${createHash('sha256')
  .update(LOGIN_CALLBACK_LAYOUT_SCRIPT, 'utf8')
  .digest('base64')}'`;

function main(): void {
  const outDir = parseOutDir(process.argv.slice(2));
  const pages: ExportedPage[] = [];

  for (const lang of OAUTH_RESULT_LANGS) {
    mkdirSync(path.join(outDir, lang), { recursive: true });
    for (const variant of ['success', 'error'] as const) {
      const file = path.join(lang, `${variant}.html`);
      const html = renderPage(lang, variant);
      writeFileSync(path.join(outDir, file), html, 'utf8');
      pages.push({
        lang,
        htmlLang: OAUTH_RESULT_HTML_LANG[lang],
        variant,
        file: file.split(path.sep).join('/'),
        scriptHashes: [LAYOUT_SCRIPT_HASH],
      });
    }
  }

  const manifest = {
    brandName: BRAND_NAME,
    source: 'apps/desktop/src/main/oauthResultPage.ts (pageKind=desktop-login)',
    contract: 'docs/desktop-login-hosted-callback.md',
    focusDeepLink: FOCUS_DEEP_LINK,
    placeholders: {
      [ERROR_DETAIL_PLACEHOLDER]:
        '失败页错误码;替换前需按 HTML 文本节点转义。无错误码时连同其 <p class="detail"> 一并删除。',
    },
    notes: [
      '每份 HTML 自带 light/dark(prefers-color-scheme),不要按主题拆分。',
      '语言按浏览器 Accept-Language 选择(托管回调阶段已取不到 ui_locale);缺省回落 en。',
      '模板随客户端文案变更需重新导出,不要在服务端侧手改 HTML。',
      'pages[].scriptHashes 直接拼进结果页的 CSP script-src;该内联脚本负责布局、成功页 3 秒倒计时与自动关闭,不要改成 unsafe-inline,也不要自行解析 HTML 重算。',
    ],
    pages,
  };
  writeFileSync(
    path.join(outDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );

  process.stdout.write(`导出 ${pages.length} 个页面 → ${outDir}\n`);
}

main();
