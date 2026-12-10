import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const RENDERER_ROOT = resolve(__dirname, '..');
const RADIX_DIALOGS = new Set(['@radix-ui/react-dialog', '@radix-ui/react-alert-dialog']);

const SIDE_DRAWERS = new Set([
  'features/bots/BotGroupSettingsDrawer.tsx',
  'features/bots/BotSettingsDrawer.tsx',
  'features/bots/ChatThreadPanel.tsx',
]);

const HAND_BUILT_DIALOGS = new Set([
  'features/right-sidebar/plugins/web-browser/BrowserTabBody.tsx',
]);

const OVERLAY_TOKEN_ALLOWED = new Set(['components/diff-panel/DiffPanelShell.tsx']);

const PANEL_OVERRIDE = /^(?:rounded(?:-.+)?|shadow(?:-.+)?|drop-shadow(?:-.+)?|bg-.+|border-\[.+\]|border-default)$/;
const SCRIM_OVERRIDE = /^(?:bg-.+|backdrop-.+)$/;
const bare = (token: string) => token.replace(/^(?:[\w-]+(?:\[[^\]]*\])?:)+/, '');

function rendererFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : rendererFiles(path);
      return /\.tsx?$/.test(entry.name) && !/\.(?:test|spec)\.tsx?$/.test(entry.name) ? [path] : [];
    })
    .sort();
}

const label = (path: string) => relative(RENDERER_ROOT, path).replaceAll('\\', '/');

function radixPart(sourceFile: ts.SourceFile, part: 'Overlay' | 'Content'): (tag: string) => boolean {
  const namespaces = new Set<string>();
  const named = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (!RADIX_DIALOGS.has((statement.moduleSpecifier as ts.StringLiteral).text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (imported === part || imported.endsWith(`Dialog${part}`)) named.add(element.name.text);
      }
    }
  }
  return (tag) => {
    const [head, member, ...rest] = tag.split('.');
    if (rest.length) return false;
    return member === undefined ? named.has(head) : namespaces.has(head) && member === part;
  };
}

function classTokens(node: ts.JsxOpeningLikeElement, sourceFile: ts.SourceFile): string[] | null {
  const attribute = node.attributes.properties.find(
    (property) => ts.isJsxAttribute(property) && property.name.getText(sourceFile) === 'className',
  ) as ts.JsxAttribute | undefined;
  if (!attribute?.initializer) return null;
  const tokens: string[] = [];
  const visit = (child: ts.Node) => {
    if (ts.isStringLiteral(child) || ts.isNoSubstitutionTemplateLiteral(child)) tokens.push(...child.text.split(/\s+/));
    else if (ts.isTemplateExpression(child)) {
      tokens.push(...child.head.text.split(/\s+/));
      for (const span of child.templateSpans) tokens.push(...span.literal.text.split(/\s+/));
    }
    ts.forEachChild(child, visit);
  };
  visit(attribute.initializer);
  return tokens.filter(Boolean);
}

function stylesSurface(node: ts.JsxOpeningLikeElement, sourceFile: ts.SourceFile): boolean {
  const attribute = node.attributes.properties.find(
    (property) => ts.isJsxAttribute(property) && property.name.getText(sourceFile) === 'style',
  );
  return !!attribute && /\b(?:background|backgroundColor|border|borderColor|borderRadius|boxShadow|backdropFilter)\s*:/.test(attribute.getText(sourceFile));
}

function offenders(path: string): string[] {
  const file = label(path);
  const source = readFileSync(path, 'utf8');
  const radix = [...RADIX_DIALOGS].some((module) => source.includes(module));
  if (!radix && !/modal-(?:scrim|panel)/.test(source)) return [];
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const isOverlay = radixPart(sourceFile, 'Overlay');
  const isContent = radixPart(sourceFile, 'Content');
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sourceFile);
      const at = `${file}:${sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1}`;
      const own = classTokens(node, sourceFile) ?? [];
      if (!isOverlay(tag) && !isContent(tag) && (own.includes('modal-scrim') || own.includes('modal-panel'))) {
        const override = own.includes('modal-scrim') ? SCRIM_OVERRIDE : PANEL_OVERRIDE;
        const extra = own.filter((token) => override.test(bare(token)) || /^animate-/.test(bare(token)));
        if (extra.length) found.push(`${at} 手写弹窗自带 ${extra.join(' ')}`);
        if (stylesSurface(node, sourceFile)) found.push(`${at} 手写弹窗用内联样式改外观`);
      }
      if (isOverlay(tag)) {
        const tokens = classTokens(node, sourceFile) ?? [];
        if (!tokens.includes('modal-scrim')) found.push(`${at} 遮罩缺少 modal-scrim`);
        const extra = tokens.filter((token) => SCRIM_OVERRIDE.test(bare(token)) || /^animate-/.test(bare(token)));
        if (extra.length) found.push(`${at} 遮罩自带 ${extra.join(' ')}`);
        if (stylesSurface(node, sourceFile)) found.push(`${at} 遮罩用内联样式改颜色`);
      } else if (isContent(tag) && !SIDE_DRAWERS.has(file)) {
        const tokens = classTokens(node, sourceFile) ?? [];
        if (!tokens.includes('modal-panel')) found.push(`${at} 面板缺少 modal-panel`);
        const extra = tokens.filter((token) => PANEL_OVERRIDE.test(bare(token)) || /^animate-/.test(bare(token)));
        if (extra.length) found.push(`${at} 面板自带 ${extra.join(' ')}`);
        if (stylesSurface(node, sourceFile)) found.push(`${at} 面板用内联样式改外观`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

describe('modal surface contract', () => {
  const files = rendererFiles(RENDERER_ROOT);

  it('every Radix dialog uses the shared scrim and panel', () => {
    expect(files.flatMap(offenders)).toEqual([]);
  });

  it('registered hand-built dialogs keep both shared classes', () => {
    const missing = [...HAND_BUILT_DIALOGS].filter((file) => {
      const source = readFileSync(resolve(RENDERER_ROOT, file), 'utf8');
      return !source.includes('modal-scrim') || !source.includes('modal-panel');
    });
    expect(missing).toEqual([]);
  });

  it('hand-built scrims use .modal-scrim instead of the raw overlay token', () => {
    const raw = files
      .filter((path) => !label(path).startsWith('themes/') && !OVERLAY_TOKEN_ALLOWED.has(label(path)))
      .filter((path) => /var\(--overlay-modal/.test(readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')))
      .map(label);
    expect(raw).toEqual([]);
  });

  it('the shared scrim blurs except on Windows, and the panel carries the menu shadow', () => {
    const css = readFileSync(resolve(RENDERER_ROOT, 'styles/globals.css'), 'utf8');
    const rule = (selector: string) => css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
    expect(rule('.modal-scrim')).toMatch(/background-color:\s*var\(--overlay-modal\)/);
    expect(rule('.modal-scrim')).toMatch(/backdrop-filter:\s*blur\(4px\)/);
    expect(rule("[data-platform='win32'] .modal-scrim")).toMatch(/backdrop-filter:\s*none/);
    expect(rule('.modal-panel')).toMatch(/border-radius:\s*var\(--radius-xl\)/);
    expect(rule('.modal-panel')).toMatch(/border:\s*1px solid var\(--border-default\)/);
    expect(rule('.modal-panel')).toMatch(/background-color:\s*var\(--confirm-bg\)/);
    expect(rule('.modal-panel')).toMatch(/box-shadow:\s*var\(--shadow-menu\)/);
  });

  it('dialogs share one enter / exit motion on motion tokens', () => {
    const css = readFileSync(resolve(RENDERER_ROOT, 'styles/globals.css'), 'utf8');
    const keyframes = (name: string) => css.match(new RegExp(`@keyframes ${name}\\s*\\{([\\s\\S]*?)\\n\\}`))?.[1] ?? '';
    expect(keyframes('modal-panel-in')).toMatch(/translateY\(8px\) scale\(0\.96\)/);
    expect(keyframes('modal-panel-in')).not.toMatch(/-50%/);
    expect(keyframes('modal-panel-in-centered')).toMatch(/from[\s\S]*translate\(-50%, -50%\)[\s\S]*to[\s\S]*translate\(-50%, -50%\)/);
    expect(css).toMatch(/\.modal-panel\.-translate-x-1\\\/2\s*\{\s*animation-name:\s*modal-panel-in-centered/);
    expect(css).toMatch(/\.modal-scrim\s*\{[^}]*animation:\s*modal-scrim-in var\(--motion-enter\) var\(--motion-ease-out\)/);
    expect(css).toMatch(/\.modal-panel\s*\{[^}]*animation:\s*modal-panel-in var\(--motion-spring-base\) var\(--motion-ease-spring-bouncy\)/);
    expect(css).toMatch(/\.modal-scrim\[data-state='closed'\],\s*\.modal-panel\[data-state='closed'\]\s*\{\s*animation:\s*modal-fade-out var\(--motion-exit\) var\(--motion-ease-in\) forwards/);
  });
});
