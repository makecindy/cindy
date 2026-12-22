import { stripCodexGatewayWirePrefix } from '@cindy/model-providers';

function cap(s: string): string {
  return s.length === 0 ? s : s[0].toUpperCase() + s.slice(1).toLowerCase();
}

function fallbackLabel(cleaned: string): string {
  if (!cleaned) return cleaned;
  return cleaned
    .split('-')
    .filter(Boolean)
    .map((seg) => cap(seg))
    .join(' ');
}

export function formatModelShortLabel(modelId: string | undefined | null): string {
  if (typeof modelId !== 'string') return '';
  let id = modelId.trim();
  if (!id) return '';

  id = id.replace(/\[1m\]$/i, '');
  id = id.replace(/-\d{8}$/, '');
  id = stripCodexGatewayWirePrefix(id.replace(/^us\.anthropic\./i, '').replace(/^anthropic\./i, ''));

  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/i.exec(id);
  if (claude) {
    return claude[3]
      ? `${cap(claude[1])} ${claude[2]}.${claude[3]}`
      : `${cap(claude[1])} ${claude[2]}`;
  }

  const gpt = /^gpt-([\d.]+)(?:-(mini|nano))?$/i.exec(id);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? ` ${cap(gpt[2])}` : ''}`;

  return fallbackLabel(id);
}
