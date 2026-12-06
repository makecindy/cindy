/**
 * 字段形态(`triggerVariant="field"`)的最窄宽度(2026-11-30 用户裁决「别再出现很窄的选择器」):
 * 至少 200px，只有整行都不到 200px 时才跟行一样宽。放在**与旁边内容抢宽度的那一层**(行里的
 * flex / grid 子项)上，百分比按整行算；那一行要能换行(flex-wrap、SettingsRow `wrap`、按容器宽度
 * 切列)，放不下时选择框整个挪到下一行，而不是被压窄。与 SettingsRow `wrap` 的 200px 换行点一致。
 */
export const MODEL_FIELD_MIN_WIDTH_PX = 200;
export const MODEL_FIELD_MIN_WIDTH_CLASS = 'min-w-[min(100%,200px)]';
