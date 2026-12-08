import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

function readSidebarSource(...parts: string[]) {
  return readFileSync(
    resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', ...parts),
    'utf8',
  );
}

const sessionEntryListSource = readSidebarSource('SessionEntryList.tsx');
const projectNodeSource = readSidebarSource('sections', 'ProjectNode.tsx');
const projectsSectionSource = readSidebarSource('sections', 'ProjectsSection.tsx');
const dialogueSectionSource = readSidebarSource('sections', 'DialogueSection.tsx');
const sectionCollapseSource = readSidebarSource('SectionCollapse.tsx');

describe('sidebar collapse reset wiring', () => {
  it('resets the collapsible session list showAll from its parent section collapsed state', () => {
    expect(sessionEntryListSource).toContain('sectionCollapsed?: boolean');
    expect(sessionEntryListSource).toContain('useCollapsibleShowAll(sectionCollapsed)');
  });

  it('resets project session showAll on project collapse and on Projects section collapse', () => {
    expect(projectNodeSource).toContain('parentSectionCollapsed: boolean');
    expect(projectNodeSource).toContain('sectionCollapsed={isCollapsed || parentSectionCollapsed}');
    expect(projectsSectionSource).toContain('parentSectionCollapsed={false}');
  });

  it('passes the Dialogue section collapsed state into its collapsible session list', () => {
    expect(dialogueSectionSource).toContain('sectionCollapsed={collapsed}');
  });

  it('Projects section project-list showAll no longer tracks a section collapse (removed)', () => {
    expect(projectsSectionSource).toContain('useCollapsibleShowAll(false)');
  });

  it('keeps the reset delay constant in sync with the CSS animation duration', () => {
    expect(sectionCollapseSource).toContain('SECTION_COLLAPSE_DURATION_MS = 200');
    expect(sectionCollapseSource).toContain('duration-[var(--motion-base,200ms)]');
    expect(sectionCollapseSource).not.toMatch(/duration-\[(?:var\(--motion-base,)?(?!200ms)\d+m?s\)?\]/);
  });
});
