import type { SupportedLocale } from './locale';

export type NoticeLocale = SupportedLocale;

export interface RawItem {
  name: string;
  list: string[];
}

export interface RawSection {
  title: string;
  items: RawItem[];
}

export interface RawTopic {
  id?: string;
  emoji?: string;
  title: string;
  text: string;
  contributors?: string[];
}

export interface RawLocalizedContent {
  intro?: string;
  topics?: RawTopic[];
  sections?: RawSection[];
}

export interface RawReleaseNotes {
  version: string;
  date: string;
  githash?: string;
  contributors?: string[];

  sections?: RawSection[];
  topics?: RawTopic[];
  intro?: string;

  contentByLocale?: Partial<Record<NoticeLocale, RawLocalizedContent>>;
}

interface TopicLike {
  title?: unknown;
  text?: unknown;
}

interface SectionLike {
  title?: unknown;
  items?: unknown;
}

interface AuthorGroupLike {
  name?: unknown;
  list?: unknown;
}

export function isRenderableTopic(topic: TopicLike | null | undefined): boolean {
  return (
    typeof topic?.title === 'string' &&
    topic.title.trim() !== '' &&
    typeof topic?.text === 'string' &&
    topic.text.trim() !== ''
  );
}

export function isRenderableSection(section: SectionLike | null | undefined): boolean {
  if (typeof section?.title !== 'string' || !Array.isArray(section?.items)) return false;
  return section.items.some((group: AuthorGroupLike | null | undefined) => {
    if (typeof group?.name !== 'string' || !Array.isArray(group?.list)) return false;
    return group.list.some((text) => typeof text === 'string');
  });
}

function hasRenderableLocalizedContent(content: RawLocalizedContent | null | undefined): boolean {
  if (!content) return false;
  if (
    Array.isArray(content.sections) &&
    content.sections.some((s) => isRenderableSection(s as SectionLike))
  ) {
    return true;
  }
  return Array.isArray(content.topics) && content.topics.some((t) => isRenderableTopic(t));
}

export function hasRenderableContent(raw: {
  sections?: unknown;
  topics?: unknown;
  contentByLocale?: Partial<Record<NoticeLocale, RawLocalizedContent>>;
}): boolean {
  if (Array.isArray(raw.sections) && raw.sections.some((s) => isRenderableSection(s as SectionLike))) {
    return true;
  }
  if (Array.isArray(raw.topics) && raw.topics.some((t) => isRenderableTopic(t as TopicLike))) {
    return true;
  }
  return Object.values(raw.contentByLocale ?? {}).some((content) =>
    hasRenderableLocalizedContent(content),
  );
}
