export function piSupportedEfforts(model) {
  if (model.reasoning !== true) return [];
  const map = model.thinkingLevelMap;
  return ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].filter((level) => {
    const value = map?.[level];
    return value === undefined
      ? level !== 'xhigh' && level !== 'max'
      : typeof value === 'string';
  });
}
