export const READ_DOCX_PREVIEW_CHANNEL = 'read-docx-preview';

export interface ReadDocxPreviewParams {
  filePath: string;
}

export type DocxPreviewBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'listItem'; ordered: boolean; level: number; text: string; marker?: string }
  | { kind: 'table'; rows: string[][] };

export interface DocxPreviewData {
  blocks: DocxPreviewBlock[];
  truncated: boolean;
  numberingIncomplete?: boolean;
}
