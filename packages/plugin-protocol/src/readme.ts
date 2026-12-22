import { isSafeGhostRelativePath } from './internal/ghostPath.js';
import { GHOST_LOCALES, type GhostLocale } from './locales.js';
import type { GhostManifestLocales } from './manifest.js';

export const GHOST_README_MAX_BYTES = 128 * 1024;
export const GHOST_README_IMAGE_MAX_BYTES = 512 * 1024;
export const GHOST_README_MAX_IMAGES = 8;
export const GHOST_README_IMAGES_MAX_TOTAL_BYTES = 3 * 1024 * 1024;

export interface GhostReadmeContent {
  path: string;
  markdown: string;
  images: Record<string, string>;
}

export function validateGhostReadmeDeclaration(
  value: unknown,
  isReservedPath: (pathFold: string) => boolean,
): { ok: true; readme: GhostManifestLocales } | { ok: false; reason: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'readme 必须是语言到包内 Markdown 文件路径的对象' };
  }
  const raw = value as Record<string, unknown>;
  const unknownLocale = Object.keys(raw).find(
    (locale) => !(GHOST_LOCALES as readonly string[]).includes(locale),
  );
  if (unknownLocale) {
    return {
      ok: false,
      reason: `readme 含宿主不支持的语言 ${JSON.stringify(unknownLocale)}(可用:${GHOST_LOCALES.join(' / ')})`,
    };
  }
  if (raw.en === undefined) {
    return { ok: false, reason: 'readme 必须提供 en，作为所有不支持语言的固定回退' };
  }
  const normalized: Partial<Record<GhostLocale, string>> = {};
  const seen = new Set<string>();
  for (const locale of GHOST_LOCALES) {
    const path = raw[locale];
    if (path === undefined) continue;
    if (!isSafeGhostRelativePath(path) || !path.toLowerCase().endsWith('.md')) {
      return { ok: false, reason: `readme.${locale} 必须是安装目录内以 .md 结尾的安全相对路径` };
    }
    const fold = path.toLowerCase();
    if (isReservedPath(fold)) {
      return {
        ok: false,
        reason: `readme.${locale} 路径 ${JSON.stringify(path)} 与插件其他声明文件大小写折叠后冲突`,
      };
    }
    for (const existing of seen) {
      if (existing.toLowerCase() === fold && existing !== path) {
        return { ok: false, reason: `readme 含大小写不同的重复路径 ${JSON.stringify(path)}` };
      }
    }
    seen.add(path);
    normalized[locale] = path;
  }
  return { ok: true, readme: { ...normalized, en: normalized.en! } };
}

export function selectGhostReadmePath(
  readme: GhostManifestLocales | undefined,
  locale: string | null | undefined,
): string | null {
  if (!readme) return null;
  const known = (GHOST_LOCALES as readonly string[]).includes(locale ?? '')
    ? (locale as GhostLocale)
    : null;
  return (known ? readme[known] : undefined) ?? readme.en ?? null;
}

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const README_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

export function resolveGhostReadmeAssetPath(readmePath: string, src: string): string | null {
  let value = src.trim();
  if (!value || URL_SCHEME_RE.test(value) || value.startsWith('/') || value.includes('\\')) {
    return null;
  }
  if (value.includes('?') || value.includes('#')) return null;
  try {
    value = decodeURIComponent(value);
  } catch {
    return null;
  }
  const segments = readmePath.split('/').slice(0, -1);
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  const resolved = segments.join('/');
  if (!isSafeGhostRelativePath(resolved) || !README_IMAGE_EXT_RE.test(resolved)) return null;
  return resolved;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const INLINE_IMAGE_RE = /!\[[^\]]{0,300}\]\(\s*<?([^)\s>]{1,256})/g;
const REFERENCE_IMAGE_RE = /!\[([^\]]{0,300})\]\[([^\]]{0,300})\]/g;
const SHORTCUT_IMAGE_RE = /!\[([^\]]{1,300})\](?![[(])/g;
const DEFINITION_RE = /^ {0,3}\[([^\]]{1,300})\]:\s*<?([^\s>]{1,256})>?/;
const CODE_SPAN_RE = /(`+[^`]*`+)/;

function mapOutsideCode(markdown: string, fn: (text: string) => string | null): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const open = FENCE_OPEN_RE.exec(line);
    if (fence !== null) {
      out.push(line);
      if (open && open[1]![0] === fence[0] && open[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (open) {
      fence = open[1]!;
      out.push(line);
      continue;
    }
    const parts = line.split(CODE_SPAN_RE);
    if (parts.length === 1) {
      const mapped = fn(line);
      if (mapped !== null) out.push(mapped);
      continue;
    }
    out.push(parts.map((part, i) => (i % 2 === 1 ? part : (fn(part) ?? ''))).join(''));
  }
  return out.join('\n');
}

function collectDefinitions(markdown: string): Map<string, string> {
  const definitions = new Map<string, string>();
  mapOutsideCode(markdown, (text) => {
    const match = DEFINITION_RE.exec(text);
    if (match) definitions.set(match[1]!.trim().toLowerCase(), match[2]!);
    return text;
  });
  return definitions;
}

export function inlineGhostReadmeReferenceImages(markdown: string): string {
  const definitions = collectDefinitions(markdown);
  if (definitions.size === 0) return markdown;
  const inline = (alt: string, url: string | undefined, original: string) =>
    url && !/[()]/.test(url) ? `![${alt}](${url})` : original;
  return mapOutsideCode(markdown, (text) => {
    const definition = DEFINITION_RE.exec(text);
    if (definition) return null;
    return text
      .replace(REFERENCE_IMAGE_RE, (all, alt: string, ref: string) =>
        inline(alt, definitions.get((ref || alt).trim().toLowerCase()), all),
      )
      .replace(SHORTCUT_IMAGE_RE, (all, alt: string) =>
        inline(alt, definitions.get(alt.trim().toLowerCase()), all),
      );
  });
}

export function collectGhostReadmeImagePaths(markdown: string, readmePath: string): string[] {
  const definitions = collectDefinitions(markdown);
  const targets: string[] = [];
  mapOutsideCode(markdown, (text) => {
    for (const match of text.matchAll(INLINE_IMAGE_RE)) targets.push(match[1]!);
    for (const match of text.matchAll(REFERENCE_IMAGE_RE)) {
      const url = definitions.get((match[2] || match[1]!).trim().toLowerCase());
      if (url) targets.push(url);
    }
    for (const match of text.matchAll(SHORTCUT_IMAGE_RE)) {
      const url = definitions.get(match[1]!.trim().toLowerCase());
      if (url) targets.push(url);
    }
    return text;
  });
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const resolved = resolveGhostReadmeAssetPath(readmePath, target);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    paths.push(resolved);
  }
  return paths;
}
