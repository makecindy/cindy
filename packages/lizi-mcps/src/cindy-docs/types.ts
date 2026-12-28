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

export interface DocsMcpDeps {
  captureOutput?(context: LiziMcpSessionContext): ((file: string, data: Uint8Array) => string | undefined) | undefined;
  writeDocsOutput?: WriteDocsOutputFn;
  renderHtmlToPdf?: RenderHtmlToPdfFn;
  inspectPdf?: InspectPdfFn;
  logger?: LiziMcpLogger;
}

export interface DocsMcpSessionCtx extends LiziMcpSessionContext {
  captureOutput?: DocsMcpDeps['captureOutput'];
  agentKind: 'claude-code' | 'codex' | 'pi';
  workingDir: string;
}
