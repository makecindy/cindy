import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const ccAgentDir = resolve(__dirname, '..', 'features', 'cc-agent');
const sessionHeaderSource = readFileSync(resolve(ccAgentDir, 'SessionContentHeader.tsx'), 'utf8');
const gitContextBadgeSource = readFileSync(resolve(ccAgentDir, 'GitContextBadge.tsx'), 'utf8');

describe('SessionContentHeader window drag region', () => {
  it('does not mark the whole injected session header as no-drag', () => {
    expect(sessionHeaderSource).toContain(
      '<div className="flex min-w-0 items-center gap-0.5 pl-1">',
    );
    expect(sessionHeaderSource).not.toMatch(
      /<div\s+className="flex min-w-0 items-center gap-0\.5 pl-1"[\s\S]{0,160}WebkitAppRegion: 'no-drag'/,
    );
  });

  it('keeps real controls out of the Electron drag region', () => {
    expect(sessionHeaderSource).toMatch(
      /aria-label=\{t\('ccAgent\.sessionHeader\.moreActions'\)\}[\s\S]{0,120}style=\{WINDOW_NO_DRAG_STYLE\}/,
    );
    expect(gitContextBadgeSource).toMatch(
      /data-pr-guidance=\{guidance \?\? undefined\}[\s\S]{0,80}style=\{WINDOW_NO_DRAG_STYLE\}/,
    );
  });

  it('keeps the double-click-to-rename title span out of the drag region', () => {
    expect(sessionHeaderSource).toMatch(
      /onDoubleClick=\{sharedGuest \? undefined : startEdit\}[\s\S]{0,240}style=\{WINDOW_NO_DRAG_STYLE\}/,
    );
  });

  it('restores drag-to-move on the title span via manual window drag', () => {
    expect(sessionHeaderSource).toMatch(
      /\{\.\.\.titleManualDrag\}[\s\S]{0,80}onDoubleClick=\{sharedGuest \? undefined : startEdit\}/,
    );
    expect(sessionHeaderSource).toContain('const titleManualDrag = useManualWindowDrag();');
  });
});
