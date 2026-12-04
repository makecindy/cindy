import { observePromptSource } from '../../work-observation.js';
/** One assembly path for fixed Host text and ordered, task-local contributions. */
export interface SystemPromptSection { name: string; order: number; text: string }
export function assembleSystemPromptSections(fixedPrefix: string, sections: readonly SystemPromptSection[]): string {
  observePromptSource('fixed-prefix', 'fixed-prefix', fixedPrefix, 0);
  if (!sections.length) return fixedPrefix;
  const suffix = [...sections].sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((section, index) => {
      observePromptSource(/skill/i.test(section.name) ? 'skill' : /roster|member|teammate/i.test(section.name) ? 'roster' : 'host-section',
        section.name, section.text.trim(), index + 1);
      return section.text.trim();
    }).filter(Boolean).join('\n\n');
  return suffix ? fixedPrefix + (fixedPrefix ? '\n\n' : '') + suffix : fixedPrefix;
}
