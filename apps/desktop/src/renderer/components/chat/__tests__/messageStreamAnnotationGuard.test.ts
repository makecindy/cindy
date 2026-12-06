// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';

import {
  focusAnnotationPreviewForHosts,
  focusPersistentAnnotationPreviewForHost,
  hasUnsavedAnnotationPreviewForHosts,
} from '../messageStreamAnnotationGuard';

// 测试价值
// - 生产入口与可观察结果：右侧栏页签发布 task session 后，焦点守卫与后台 body 保留
//   共用同一套宿主匹配；没有 pooled webview guest 的普通图片预览仍按 session id 命中。
// - Bug／规则依据：#11952 round 70 review PRRT_kwDOTgdRUs7ALjVs。
// - 现有覆盖缺口：旧守卫只按 tab.id / pane key 命中，未覆盖 ancestor-only session 宿主。
// - 最小失败输入：unsaved 预览的 ancestors 仅含 session id -> 按 session id 查询；修复前为 false。
// - tier：unit；DOM fixture，单独运行低于 5s。
describe('unsaved annotation preview host guard', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('matches a session-only ancestor without a pooled guest or direct host', () => {
    const preview = document.createElement('div');
    preview.tabIndex = -1;
    preview.dataset.previewAnnotationUnsaved = 'true';
    preview.dataset.previewAncestorHosts = JSON.stringify(['session-a', 'tab-a']);
    document.body.append(preview);

    expect(hasUnsavedAnnotationPreviewForHosts(['session-a'])).toBe(true);
    expect(hasUnsavedAnnotationPreviewForHosts(['tab-a'])).toBe(true);
    expect(hasUnsavedAnnotationPreviewForHosts(['session-b'])).toBe(false);
    expect(focusAnnotationPreviewForHosts(['session-a'])).toBe(true);
    expect(document.activeElement).toBe(preview);
  });

  it('ignores resolved or persistent-narration previews', () => {
    const saved = document.createElement('div');
    saved.dataset.previewAncestorHosts = JSON.stringify(['session-a']);
    const persistent = document.createElement('div');
    persistent.dataset.previewAnnotationUnsaved = 'true';
    persistent.dataset.previewAncestorHosts = JSON.stringify(['session-a']);
    persistent.dataset.previewPersistentNarration = 'session-a';
    document.body.append(saved, persistent);

    expect(hasUnsavedAnnotationPreviewForHosts(['session-a'])).toBe(false);
  });

  // 测试价值
  // - 生产入口与可观察结果：persistent-tail 预览被通用宿主守卫豁免，但保留它的外层摘要
  //   在切换 tail 模式前仍能按 persistent narration 精确聚焦同一个浮窗。
  // - Bug／规则依据：#11952 round 76 review PRRT_kwDOTgdRUs7AN6rC。
  // - 现有覆盖缺口：旧守卫只有「完全豁免」与「普通宿主命中」两条路径，无法保护 tail 子树替换。
  // - 最小失败输入：outer + inner 祖先链、persistent narration=outer -> 通用守卫 false，tail 守卫 true。
  // - tier：unit；DOM fixture，单独运行低于 5s。
  it('focuses a persistent-tail preview only for its retaining summary', () => {
    const preview = document.createElement('div');
    preview.tabIndex = -1;
    preview.dataset.previewAnnotationUnsaved = 'true';
    preview.dataset.previewHost = 'work:tail';
    preview.dataset.previewAncestorHosts = JSON.stringify(['work:summary', 'work:tail']);
    preview.dataset.previewPersistentNarration = 'work:summary';
    document.body.append(preview);

    expect(hasUnsavedAnnotationPreviewForHosts(['work:summary'])).toBe(false);
    expect(focusPersistentAnnotationPreviewForHost('work:summary')).toBe(true);
    expect(document.activeElement).toBe(preview);
    expect(focusPersistentAnnotationPreviewForHost('work:other')).toBe(false);
  });
});
