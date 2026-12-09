import type { i18n as I18nInstance } from 'i18next';
import type { ScheduleTemplate, TemplateCategory } from '@cindy/maker-scheduler';

function rawResource(i18n: I18nInstance, key: string): string | undefined {
  for (const lng of [i18n.language, 'en']) {
    const value: unknown = i18n.getResource(lng, 'common', key);
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

export function localizeTemplate(i18n: I18nInstance, template: ScheduleTemplate): ScheduleTemplate {
  if (template.source !== 'builtin') return template;
  const base = `scheduler.builtinTemplates.items.${template.id}`;
  const localized: ScheduleTemplate = {
    ...template,
    name: rawResource(i18n, `${base}.name`) ?? template.name,
    description: rawResource(i18n, `${base}.description`) ?? template.description,
  };
  const prompt = rawResource(i18n, `${base}.prompt`);
  if (prompt !== undefined && template.prompt !== undefined) localized.prompt = prompt;
  if (template.parameters?.length) {
    localized.parameters = template.parameters.map((parameter) => ({
      ...parameter,
      label: rawResource(i18n, `${base}.params.${parameter.key}.label`) ?? parameter.label,
      placeholder:
        rawResource(i18n, `${base}.params.${parameter.key}.placeholder`) ?? parameter.placeholder,
    }));
  }
  return localized;
}

export function localizeTemplateCategory(
  i18n: I18nInstance,
  category: TemplateCategory,
): TemplateCategory {
  const name = rawResource(i18n, `scheduler.builtinTemplates.categories.${category.id}`);
  return name ? { ...category, name } : category;
}
