import type { ToolCallAuthorizer } from '../tool-call-authority.js';
import type { LiziMcpLogger, LiziMcpSessionContext } from '../types.js';

export type DocsPdfPageSize = 'A3' | 'A4' | 'A5' | 'Legal' | 'Letter' | 'Tabloid';

export interface DocsPdfMargins {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface DocsPdfRenderInput {
  htmlBytes?: Uint8Array;
  html?: string;
  pageSize: DocsPdfPageSize;
  landscape: boolean;
  printBackground: boolean;
  margins: DocsPdfMargins;
  timeoutMs: number;
  fontTimeoutMs: number;
}

export interface DocsPdfRenderOutput {
  buffer: Buffer;
  fontsReady: boolean;
}

export type RenderHtmlToPdfFn = (input: DocsPdfRenderInput) => Promise<DocsPdfRenderOutput>;

export type WriteDocsOutputFn = (input: {
  root: string;
  path: string;
  data: Uint8Array;
  overwrite: boolean;
  authorizedOutsideWorkdir?: boolean;
  isCurrent?: () => boolean;
  signal?: AbortSignal;
}) => Promise<void>;

export interface DocsPdfPageInspection {
  page: number;
  width: number;
  height: number;
  rotation: number;
  textChars: number;
  textPreview: string;
  drawOps: number | null;
  imageOps: number | null;
  blank: boolean;
  visibilityUnverified: boolean;
  textError?: string;
}

export interface DocsPdfInspection {
  numPages: number;
  pagesInspected: number;
  pages: DocsPdfPageInspection[];
}

export type InspectPdfFn = (input: {
  data: Uint8Array;
  pages: number[];
  maxPages: number;
  previewChars: number;
  timeoutMs: number;
}) => Promise<DocsPdfInspection>;

export type SheetCell = string | number | boolean | null;

export interface SheetRead {
  rows: SheetCell[][];
  totalRows: number;
  totalColumns: number;
  startColumn: number;
  endColumn: number;
  sheetName?: string;
  sheetNames?: string[];
  unavailableFormulaCells?: number;
}

export interface XlsxSheetWindow {
  archive: Uint8Array;
  sheetSelector?: string | number;
  startRow: number;
  maxRows: number;
  startColumn: number;
  maxColumns: number;
}

export interface ReadXlsxSheetInput extends XlsxSheetWindow {
  timeoutMs: number;
}

export type ReadXlsxSheetFn = (input: ReadXlsxSheetInput) => Promise<SheetRead>;

export interface DocsMcpDeps {
  writeDocsOutput?: WriteDocsOutputFn;
  renderHtmlToPdf?: RenderHtmlToPdfFn;
  inspectPdf?: InspectPdfFn;
  readXlsxSheet?: ReadXlsxSheetFn;
  authorizeCall?: ToolCallAuthorizer;
  logger?: LiziMcpLogger;
}

export interface DocsMcpSessionCtx extends LiziMcpSessionContext {
  agentKind: 'claude-code' | 'codex' | 'pi';
  workingDir: string;
}
