export const READ_DOCX_PREVIEW_CHANNEL = 'read-docx-preview';
export const DOCX_PREVIEW_MAX_TABLE_COLUMNS = 50;

export interface ReadDocxPreviewParams {
  filePath: string;
}

export type DocxPreviewBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'listItem'; ordered: boolean; level: number; text: string; marker?: string }
  | { kind: 'table'; rows: string[][]; columnSpans?: number[][] };

export interface DocxPreviewData {
  blocks: DocxPreviewBlock[];
  truncated: boolean;
  numberingIncomplete?: boolean;
}
