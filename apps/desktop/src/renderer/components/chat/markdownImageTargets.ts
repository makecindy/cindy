import type { Code, Image, ImageReference, Root } from 'mdast';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { isCarouselFenceLanguage, splitCarouselSlides } from '@cindy/maker-shared/markdown-carousel';
import {
  normalizeMarkdownRendererContent,
  REMARK_PLUGINS_PRIVILEGED,
} from './MarkdownRenderer';
import { isManagedMarkdownVideoUrl } from './markdownMedia';
import { RAW_IMAGE_TARGET_PROP } from './remarkPreserveRawLocalDestinations';

let parser: ReturnType<typeof createParser> | undefined;
function createParser() {
  return unified().use(remarkParse).use(REMARK_PLUGINS_PRIVILEGED);
}
function parseRendered(markdown: string, preserveLineCount = false): Root {
  const markdownImageParser = (parser ??= createParser());
  const normalized = normalizeMarkdownRendererContent(markdown, preserveLineCount);
  return markdownImageParser.runSync(markdownImageParser.parse(normalized), normalized) as Root;
}

export interface MarkdownImageTargetCacheEntry {
  content: string;
  targets: string[];
}

export type MarkdownImageTargetCache = Map<string, MarkdownImageTargetCacheEntry>;

export function extractRenderedMarkdownImageTargets(markdown: string, insideCarousel = false): string[] {
  if (!markdown.includes('![') && !/<img/i.test(markdown)) return [];

  const tree = parseRendered(markdown);
  const urls: string[] = [];
  const seen = new Set<string>();
  const addUrl = (url: string) => {
    if (!url || isManagedMarkdownVideoUrl(url) || seen.has(url)) return;
    seen.add(url);
    urls.push(url);
  };
  visit(tree, ['image', 'code'], (node) => {
    if (node.type === 'code') {
      const code = node as Code;
      if (insideCarousel || !isCarouselFenceLanguage(code.lang)) return;
      for (const slide of splitCarouselSlides(code.value)) {
        for (const nestedUrl of extractRenderedMarkdownImageTargets(slide, true)) {
          addUrl(nestedUrl);
        }
      }
      return;
    }
    const image = node as Image;
    addUrl(image.url);
  });
  return urls;
}

export interface MarkdownGalleryImage {
  target: string;
  offset: number | undefined;
  sectionSuffix?: string;
}

export interface ExtractMarkdownGalleryOptions {
  preserveLineCount?: boolean;
  insideCarousel?: boolean;
}

export function extractMarkdownGalleryImages(
  markdown: string,
  options: ExtractMarkdownGalleryOptions = {},
): MarkdownGalleryImage[] {
  if (!markdown.includes('![') && !/<img/i.test(markdown)) return [];

  const { preserveLineCount = false, insideCarousel = false } = options;
  const images: MarkdownGalleryImage[] = [];
  visit(parseRendered(markdown, preserveLineCount), ['image', 'imageReference', 'code'], (node) => {
    if (node.type === 'code') {
      const code = node as Code;
      if (insideCarousel || !isCarouselFenceLanguage(code.lang)) return;
      const carouselOffset = code.position?.start.offset ?? 0;
      const slides = splitCarouselSlides(code.value);
      slides.forEach((slide, slideIndex) => {
        const suffix = `\u0000carousel:${carouselOffset}:${slideIndex}`;
        const nested = extractMarkdownGalleryImages(slide, {
          preserveLineCount: false,
          insideCarousel: true,
        });
        for (const item of nested) {
          images.push({
            target: item.target,
            offset: item.offset,
            sectionSuffix: suffix,
          });
        }
      });
      return;
    }
    const image = node as Image | ImageReference;
    const target = image.data?.hProperties?.[RAW_IMAGE_TARGET_PROP];
    if (typeof target === 'string' && target && !isManagedMarkdownVideoUrl(target)) {
      images.push({ target, offset: image.position?.start.offset });
    }
  });
  return images;
}

export interface MarkdownGalleryOccurrenceRef {
  target: string;
  section: string;
  occurrence: number;
}

export function assignMarkdownGalleryOccurrences(
  entries: readonly MarkdownGalleryImage[],
  baseSection: string,
): MarkdownGalleryOccurrenceRef[] {
  const seen = new Map<string, number>();
  return entries.map(({ target, sectionSuffix }) => {
    const section = sectionSuffix ? `${baseSection}${sectionSuffix}` : baseSection;
    const key = `${section}\u0000${target}`;
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return { target, section, occurrence };
  });
}

export function markdownImageOccurrence(
  markdown: string,
  target: string,
  offset: number,
  preserveLineCount = false,
): number | undefined {
  const repeats = extractMarkdownGalleryImages(markdown, { preserveLineCount }).filter(
    (image) => image.sectionSuffix === undefined && image.target === target,
  );
  const occurrence = repeats.findIndex((image) => image.offset === offset);
  return occurrence >= 0 ? occurrence : undefined;
}

const EMPTY_IMAGE_TARGETS: readonly string[] = Object.freeze([]);

export function extractCachedRenderedMarkdownImageTargets(
  markdown: string,
  cache: MarkdownImageTargetCache,
  cacheKey: string,
): readonly string[] {
  if (!markdown.includes('![') && !/<img/i.test(markdown)) {
    if (cache.has(cacheKey)) cache.delete(cacheKey);
    return EMPTY_IMAGE_TARGETS;
  }
  const cached = cache.get(cacheKey);
  if (cached?.content === markdown) {
    return cached.targets;
  }

  const targets = extractRenderedMarkdownImageTargets(markdown);
  cache.set(cacheKey, { content: markdown, targets });
  return targets;
}
