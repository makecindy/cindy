import type { AppSettingsSection } from './service.js';

const sections = new Map<string, AppSettingsSection>();
export function registerRuntimeSettingsSection(section: AppSettingsSection): void { sections.set(section.id, section); }
export function runtimeSettingsSections(): AppSettingsSection[] { return [...sections.values()]; }
