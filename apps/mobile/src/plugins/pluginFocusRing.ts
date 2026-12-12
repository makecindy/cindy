export function softFocusRingColor(color: string | undefined): string | undefined {
  if (typeof color !== 'string') return undefined;
  const trimmed = color.trim();
  if (!trimmed) return undefined;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed)?.[1];
  if (!hex) return `color-mix(in srgb, ${trimmed} 50%, transparent)`;
  const full = hex.length === 3 ? hex.replace(/./g, (ch) => ch + ch) : hex;
  const r = Number.parseInt(full.slice(0, 2), 16);
  const g = Number.parseInt(full.slice(2, 4), 16);
  const b = Number.parseInt(full.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, 0.5)`;
}
