export { registerMakeDocxTool } from './make_docx.js';
export {
  registerMakePptxTool,
  PPTX_THEMES,
  PPTX_LAYOUT_IDS,
  PPTX_LAYOUT_NAMES,
  DEFAULT_PPTX_LAYOUT,
  isSupportedPptxImage,
} from './make_pptx.js';
export { DOCS_THEMES, resolveDocsTheme, formatDocsDate } from './themes.js';
export { registerMakeXlsxTool } from './make_xlsx.js';
export {
  registerReadSheetTool,
  MAX_XLSX_ZIP_ENTRIES,
  sheetReadErrorFromParseError,
  sheetReadTimeoutError,
} from './read_sheet.js';
export { READ_SHEET_RUNTIME_PACKAGES } from './readSheetRuntimeDeps.js';
export {
  registerRenderPdfTool,
  RENDER_PDF_TIMEOUT_MS,
  RENDER_PDF_FONT_TIMEOUT_MS,
  RENDER_PDF_MAX_HTML_BYTES,
} from './render_pdf.js';
export { registerInspectPdfTool, INSPECT_PDF_TIMEOUT_MS } from './inspect_pdf.js';

export { markdownToDocxBuffer, type MarkdownToDocxOptions } from './loadMarkdownToDocx.js';
export {
  applyReportTemplate,
  htmlLooksUnstyled,
  htmlHasRelativeResources,
} from './pdfTemplate.js';
export { inferNumberFormat } from './make_xlsx.js';
export {
  parseDelimited,
  parseDelimitedWindow,
  delimiterForExtension,
  type ParseDelimitedOptions,
  type ParseDelimitedWindowOptions,
  type ParseDelimitedWindowResult,
} from './csv.js';
export {
  DocsPathError,
  assertDocsGrantCurrent,
  commitDocsOutput,
  describeOutput,
  docsReadOptions,
  prepareInputPath,
  prepareOutputPath,
  readInputFileWithinLimit,
  resolveSessionRoot,
  type PreparedDocsPath,
} from './_paths.js';
export { okPayload, errorPayload, type DocsPayloadResult } from './_payload.js';

export type {
  DocsMcpDeps,
  DocsMcpSessionCtx,
  DocsPdfInspection,
  DocsPdfMargins,
  DocsPdfPageInspection,
  DocsPdfPageSize,
  DocsPdfRenderInput,
  DocsPdfRenderOutput,
  InspectPdfFn,
  ReadXlsxSheetFn,
  ReadXlsxSheetInput,
  RenderHtmlToPdfFn,
  SheetCell,
  SheetRead,
  WriteDocsOutputFn,
  XlsxSheetWindow,
} from './types.js';
