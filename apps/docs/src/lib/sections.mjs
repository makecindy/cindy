// Canonical documentation chapter taxonomy shared by the sidebar,
// page breadcrumbs, and the home page atlas.

export const DOC_SECTIONS = [
  { id: 'start', index: '01', en: 'Get started', zh: '开始使用', enCode: 'START' },
  { id: 'models', index: '02', en: 'Models', zh: '接入模型', enCode: 'MODELS' },
  { id: 'devices', index: '03', en: 'Devices', zh: '多设备', enCode: 'DEVICES' },
  { id: 'work', index: '04', en: 'Everyday work', zh: '日常工作', enCode: 'WORKFLOW' },
  { id: 'channels', index: '05', en: 'Chat channels', zh: '聊天渠道', enCode: 'CHANNELS' },
  { id: 'plugins', index: '06', en: 'Plugins & Skills', zh: '插件和 Skill', enCode: 'PLUGINS' },
  { id: 'troubleshooting', index: '07', en: 'Troubleshooting', zh: '排障', enCode: 'DEBUG' },
  { id: 'reference', index: '08', en: 'Reference', zh: '参考', enCode: 'REFERENCE' },
];

/**
 * Given a Starlight entry id such as `zh-cn/devices/mobile` or `en/models/overview`,
 * returns the chapter metadata and locale-stripped page key (`devices/mobile`).
 * @param {string} entryId
 */
export function resolveDocMeta(entryId) {
  const normalized = entryId.replace(/\\/g, '/').replace(/\.(md|mdx)$/, '');
  const parts = normalized.split('/');
  // Strip leading locale segment (`zh-cn` or `en`).
  const withoutLocale = parts[0] === 'zh-cn' || parts[0] === 'en' ? parts.slice(1) : parts;
  const pageKey = withoutLocale.join('/');
  const sectionId = withoutLocale[0] || '';
  const section = DOC_SECTIONS.find((s) => s.id === sectionId) || null;
  return { section, pageKey };
}
