export const PROJECT_SEARCH_MIN_COUNT = 5;

export function filterFolderPickerOptions<T extends { name: string; path: string; description?: string }>(
  options: readonly T[],
  query: string,
): readonly T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return options;
  return options.filter((option) =>
    [option.name, option.description, option.path].some((field) =>
      field?.toLowerCase().includes(needle),
    ),
  );
}
