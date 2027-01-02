function extractLowerExt(filePath: string): string {
  const lastSlash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const name = filePath.slice(lastSlash + 1);
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
}

export function isDocxPath(filePath: string): boolean {
  return extractLowerExt(filePath) === '.docx';
}
