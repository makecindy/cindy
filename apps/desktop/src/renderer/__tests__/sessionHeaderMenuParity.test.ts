import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const ccAgentDir = resolve(__dirname, '..', 'features', 'cc-agent');
const headerSource = readFileSync(resolve(ccAgentDir, 'SessionContentHeader.tsx'), 'utf8');
const sessionItemSource = readFileSync(resolve(ccAgentDir, 'sidebar', 'SessionItem.tsx'), 'utf8');
const sessionCardSource = readFileSync(resolve(ccAgentDir, 'sidebar', 'SessionCard.tsx'), 'utf8');
const searchResultMenuSource = readFileSync(
  resolve(ccAgentDir, 'sidebar', 'SearchResultTaskMenu.tsx'),
  'utf8',
);

const sharedMenuSource = readFileSync(
  resolve(ccAgentDir, 'sidebar', 'SessionTaskMenu.tsx'),
  'utf8',
);

describe('session menu parity across header and sidebar variants', () => {
  it('routes every surface through the same menu implementation', () => {
    for (const source of [headerSource, sessionItemSource, sessionCardSource, searchResultMenuSource]) {
      expect(source).toContain('<SessionTaskMenu');
      expect(source).not.toContain('<DropdownMenuContent');
    }
  });

  it('keeps removed extras out of all task menus', () => {
    for (const source of [
      headerSource,
      sessionItemSource,
      sessionCardSource,
      searchResultMenuSource,
      sharedMenuSource,
    ]) {
      for (const key of ['exportHtml', 'compact', 'compacting', 'sessionBranches']) {
        expect(source).not.toContain(`sessionMenu.${key}')`);
        expect(source).not.toContain(`item('${key}'`);
      }
    }
  });

  it('reuses the shared submenu / export dialog / menu style modules', () => {
    expect(headerSource).toContain("from './sidebar/menuStyles'");
    expect(sessionItemSource).toContain("from './menuStyles'");
    expect(sessionCardSource).toContain("from './menuStyles'");
    expect(searchResultMenuSource).toContain("from './menuStyles'");
    for (const source of [headerSource, sessionItemSource, sessionCardSource, searchResultMenuSource]) {
      expect(source).toContain('SessionProjectMoveSubmenu');
      expect(source).toContain('SessionShareExportDialog');
    }
  });
});
