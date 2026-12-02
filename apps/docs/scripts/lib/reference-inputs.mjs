export const mirrors = [
  ['reference/faq', 'faq', ['常见问题', 'FAQ'], ['关于账号、设备、模型和使用方式的问题。', 'Common questions about accounts, devices, models and working with Cindy.']],
  ['reference/privacy', 'privacy-and-telemetry', ['隐私与使用统计', 'Privacy and usage statistics'], ['查看统计范围、隐私选项和诊断日志的区别。', 'See what is collected and manage analytics and diagnostics.']],
  ['work/offline-buddy', 'offline-buddy-setup', ['离线设置伙伴', 'Set up a buddy offline'], ['跳过登录后如何准备伙伴和连接模型。', 'Prepare a buddy and connect a model when using local mode.']],
];

export function markdownPath(stem, locale) {
  return 'docs/' + stem + (locale === 'en' ? '' : '.zh-CN') + '.md';
}

export function messagesPath(locale) {
  return 'apps/desktop/src/renderer/i18n/locales/' + (locale === 'en' ? 'en' : 'zh-CN') + '/common.json';
}

export const inputs = ['zh-cn', 'en'].flatMap(locale => [
  ...mirrors.map(([, stem]) => markdownPath(stem, locale)), messagesPath(locale),
]);
