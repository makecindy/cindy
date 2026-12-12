import {
  hasRenderableContent,
  isRenderableTopic,
  type NoticeLocale,
  type RawItem,
  type RawLocalizedContent,
  type RawReleaseNotes,
} from '../../shared/releaseNotesContent';
import { DEFAULT_LOCALE, modernLocaleOf } from '../../shared/locale';

export interface ReleaseNoteItem {
  text: string;
  by: string;
}

export type RawReleaseNoteItem = RawItem;

export interface ReleaseNoteSection {
  title: string;
  items: ReleaseNoteItem[];
}

export interface ReleaseNoteTopic {
  id?: string;
  emoji?: string;
  title: string;
  text: string;
  contributors: string[];
}

export interface ReleaseNotes {
  version: string;
  date: string;
  contributors: string[];
  sections: ReleaseNoteSection[];
  topics: ReleaseNoteTopic[];
  intro?: string;
}

function expandRawItem(raw: RawReleaseNoteItem): ReleaseNoteItem[] {
  return raw.list.map((text) => ({ text, by: raw.name }));
}

const rawCache = new Map<string, RawReleaseNotes>();
const rawInFlight = new Map<string, Promise<RawReleaseNotes | null>>();
const localizedCache = new Map<string, ReleaseNotes>();

let indexCache: string[] | null = null;

function legacyContentFromRoot(raw: RawReleaseNotes): RawLocalizedContent {
  return {
    intro: raw.intro,
    topics: raw.topics,
    sections: raw.sections,
  };
}

function hasUsableContent(content: unknown): content is RawLocalizedContent {
  return content !== null && typeof content === 'object' && hasRenderableContent(content);
}

export function selectLocalizedContent(
  raw: RawReleaseNotes,
  locale: NoticeLocale,
): RawLocalizedContent | null {
  const localized = raw.contentByLocale;
  const modern = modernLocaleOf(locale);
  if (modern === 'zh-CN' || modern === 'zh-TW') {
    for (const candidate of [locale, modern, 'zh-CN'] as const) {
      const content = localized?.[candidate];
      if (hasUsableContent(content)) return content;
    }
    const legacy = legacyContentFromRoot(raw);
    return hasUsableContent(legacy) ? legacy : null;
  }

  for (const candidate of [locale, 'en', 'zh-CN'] as const) {
    const content = localized?.[candidate];
    if (hasUsableContent(content)) return content;
  }

  const legacy = legacyContentFromRoot(raw);
  return hasUsableContent(legacy) ? legacy : null;
}

function normalizeReleaseNotes(
  raw: RawReleaseNotes,
  content: RawLocalizedContent,
): ReleaseNotes | null {
  const rawTopics = Array.isArray(content.topics) ? content.topics : [];
  const rawSections = Array.isArray(content.sections) ? content.sections : [];
  const notes: ReleaseNotes = {
    version: raw.version,
    date: raw.date,
    contributors: Array.isArray(raw.contributors)
      ? raw.contributors.filter((c): c is string => typeof c === 'string')
      : [],
    sections: rawSections
      .filter((s) => typeof s?.title === 'string' && Array.isArray(s?.items))
      .map((s) => ({
        title: s.title,
        items: (s.items as RawReleaseNoteItem[])
          .filter((g) => typeof g?.name === 'string' && Array.isArray(g?.list))
          .flatMap((g) => expandRawItem({
            name: g.name,
            list: g.list.filter((text): text is string => typeof text === 'string'),
          })),
      })),
    topics: rawTopics
      .filter((t) => isRenderableTopic(t))
      .map((t) => ({
        ...(typeof t.id === 'string' ? { id: t.id } : {}),
        emoji: typeof t.emoji === 'string' ? t.emoji : undefined,
        title: t.title,
        text: t.text,
        contributors: Array.isArray(t.contributors)
          ? t.contributors.filter((c): c is string => typeof c === 'string')
          : [],
      })),
    intro: typeof content.intro === 'string' ? content.intro : undefined,
  };

  const hasContent =
    notes.topics.length > 0 || notes.sections.some((s) => s.items.length > 0);
  return hasContent ? notes : null;
}

async function fetchRawReleaseNotes(version: string): Promise<RawReleaseNotes | null> {
  const hit = rawCache.get(version);
  if (hit) return hit;

  const pending = rawInFlight.get(version);
  if (pending) return pending;

  const request = (async () => {
    const raw = await window.electronAPI.fetchReleaseNotes(version);
    if (!raw || !hasRenderableContent(raw)) return null;
    rawCache.set(version, raw);
    return raw;
  })();
  rawInFlight.set(version, request);

  try {
    return await request;
  } finally {
    if (rawInFlight.get(version) === request) rawInFlight.delete(version);
  }
}

export async function fetchReleaseNotesIndex(): Promise<string[] | null> {
  if (indexCache) return indexCache;
  const raw = await window.electronAPI.fetchReleaseNotesIndex();
  if (!raw) return null;
  indexCache = raw;
  return raw;
}

export async function fetchReleaseNotes(
  version: string,
  locale: NoticeLocale = DEFAULT_LOCALE,
): Promise<ReleaseNotes | null> {
  const cacheKey = `${version}:${locale}`;
  const hit = localizedCache.get(cacheKey);
  if (hit) return hit;

  const raw = await fetchRawReleaseNotes(version);
  if (!raw) return null;

  const content = selectLocalizedContent(raw, locale);
  if (!content) return null;
  const notes = normalizeReleaseNotes(raw, content);
  if (!notes) return null;

  localizedCache.set(cacheKey, notes);
  return notes;
}
