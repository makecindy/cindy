import type { GrayMatterFile } from 'gray-matter';

export type FrontmatterDocument = GrayMatterFile<string>;

export function parseFrontmatterDocument(raw: string, options?: { language?: 'yaml' }): FrontmatterDocument;

export function stringifyFrontmatterDocument(body: string | { content: string }, data: object): string;
