function isWrappedInQuotes(value: string): boolean {
  return (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  );
}

export function unquoteFontFamily(value: string): string {
  const trimmed = value.trim();
  if (!isWrappedInQuotes(trimmed)) return trimmed;
  return trimmed.slice(1, -1).replace(/\\(["'\\])/g, '$1');
}
