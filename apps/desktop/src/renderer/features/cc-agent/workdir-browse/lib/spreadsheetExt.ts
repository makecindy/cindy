function extractLowerExt(filePath: string): string {
  const lastSlash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const name = filePath.slice(lastSlash + 1);
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
}

export function isXlsxPath(filePath: string): boolean {
  return extractLowerExt(filePath) === '.xlsx';
}

export function isCsvPath(filePath: string): boolean {
  const ext = extractLowerExt(filePath);
  return ext === '.csv' || ext === '.tsv';
}

export function delimiterForSpreadsheetPath(filePath: string): ',' | '\t' {
  return extractLowerExt(filePath) === '.tsv' ? '\t' : ',';
}
