import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('previews a changed file instead of opening it with the system', () => {
  const source = readFileSync(new URL('../DeliveryReceiptDialog.tsx', import.meta.url), 'utf8');
  expect(source).toContain('<TextLightbox');
  expect(source).not.toContain('openPath');
});
