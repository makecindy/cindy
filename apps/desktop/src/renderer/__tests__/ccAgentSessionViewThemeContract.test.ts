import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { colorRegistry } from '../themes/color-registry';
import '../themes/colors';

const viewSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSessionView.tsx'),
  'utf8',
).replace(/\r\n?/g, '\n');

const hex = (digits: string) => '#' + digits;

describe('CCAgentSessionView 主题契约（语义 token，双模式）', () => {
  it('handoff pill 不再裸写灰字色，改走 text-muted-foreground', () => {
    expect(viewSource).not.toContain('text-[' + hex('595959') + ']');
    expect(viewSource).toContain('text-muted-foreground');
  });

  it('消费的 token 槽位同时具备 light / dark 双模式值', () => {
    for (const id of ['muted-foreground', 'error-flat', 'warning-fg', 'msg-tool-card-chevron']) {
      expect(
        colorRegistry.resolveDefault(id, 'light'),
        'token "' + id + '" 缺 light 槽位',
      ).not.toBeNull();
      expect(
        colorRegistry.resolveDefault(id, 'dark'),
        'token "' + id + '" 缺 dark 槽位',
      ).not.toBeNull();
    }
  });
});
