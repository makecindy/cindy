import { isDraftAppend, getPluginHostUi, isDynamicComposerContribution, isInlineComposerAction } from '@cindy/plugin-protocol';
import type { CindyForgeAuthoringReview } from 'cindy-tools';
import type { GhostManifest } from '../../shared/ghost.js';

const MAX_REPORTED_COMPOSER_BUTTONS = 12;

export function describeForgeAuthoring(manifest: GhostManifest, generatedIconEmbedded: boolean): CindyForgeAuthoringReview {
  const pluginIcon: CindyForgeAuthoringReview['pluginIcon'] = manifest.icon
    ? { source: generatedIconEmbedded ? 'generated' : 'bundled', file: manifest.icon }
    : { source: 'default' };
  const host = getPluginHostUi(manifest);
  const buttons = (host?.contributions ?? []).filter(item =>
    (item.position === 'composer.toolbar' || item.position === 'composer.header') &&
    (item.kind === undefined || item.kind === 'button'));
  const composerButtons: NonNullable<CindyForgeAuthoringReview['composerButtons']> = [];
  const notes: string[] = [];
  if (!manifest.icon) {
    notes.push('包的列表与详情页使用默认符号。核对任务记录：已选默认直接沿用，已选图片核对嵌入结果，已记录漏选则在本轮处理。普通更新且无漏选证据时保留原样。');
  }
  let toolbarIconIgnored = false;
  for (const button of buttons.slice(0, MAX_REPORTED_COMPOSER_BUTTONS)) {
    const inline = isInlineComposerAction(button, host?.views);
    const dynamic = isDynamicComposerContribution(button);
    const header = button.position === 'composer.header';
    if (!header && !inline && button.icon) toolbarIconIgnored = true;
    const opens = isDraftAppend(button) ? 'append-text' : inline ? 'inline' : button.tool ? 'tool' : button.presentation === 'popover' ? 'popover' : 'sidebar';
    composerButtons.push({
      id: button.id,
      placement: header ? 'above-composer' : inline ? 'toolbar-start' : 'toolbar-middle',
      label: dynamic ? 'dynamic' : (header ? Boolean(button.icon) : inline) ? 'icon' : 'text',
      opens,
      ...(!dynamic ? { initiallyVisible: button.visible ?? !inline } : {}),
    });
  }
  if (toolbarIconIgnored) {
    notes.push('普通 composer.toolbar 按钮在工具栏中部显示文字，icon 和 popover 都不改变外观。若需求是左侧纯图标，按原生输入框内联动作约定使用 scope:"task" 的页面与 composerAction:"inline"。静态显示还需 visible:true。');
  }
  if (composerButtons.length) {
    notes.push('以上是本版 Desktop 的清单推导。按已确认需求核对位置、文字或图标和点击动作。任务类型、动态可见状态和实际点击效果仍需在目标任务验证。');
  }
  const omittedComposerButtons = buttons.length - composerButtons.length;
  return {
    pluginIcon,
    ...(composerButtons.length ? { composerButtons } : {}),
    ...(omittedComposerButtons ? { omittedComposerButtons } : {}),
    ...(notes.length ? { notes } : {}),
  };
}
