// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { usePromptRecommendationVisibility } from '@/session/usePromptRecommendationVisibility';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let value: ReturnType<typeof usePromptRecommendationVisibility>;
let props: { scope: string; draft: string; active: boolean; keyboardVisible: boolean };
function Probe() {
  value = usePromptRecommendationVisibility(props.scope, props.draft, props.active, props.keyboardVisible);
  return null;
}
async function render(patch: Partial<typeof props> = {}) {
  props = { ...props, ...patch };
  await act(async () => root.render(createElement(Probe)));
}
beforeEach(() => {
  root = createRoot(document.createElement('div'));
  props = { scope: 'task', draft: '', active: false, keyboardVisible: false };
});
afterEach(async () => { await act(async () => root.unmount()); });

it('keeps an accepted suggestion hidden after closing the keyboard with the unsent draft', async () => {
  await render(); expect(value.visible).toBe(true);
  await act(async () => value.hide()); expect(value.visible).toBe(false);
  await render({ draft: 'Continue work', active: true, keyboardVisible: true });
  expect(value.visible).toBe(false);
  await render({ active: false, keyboardVisible: false });
  expect(value.visible).toBe(false);
  await render({ draft: 'Continue work tomorrow' }); expect(value.visible).toBe(false);
  await render({ draft: '' }); expect(value.visible).toBe(true);
});

it.each(['blur', 'keyboard'] as const)('waits for both blur and keyboard dismissal after clearing (%s first)', async first => {
  await render({ active: true, keyboardVisible: true, draft: 'Continue work' });
  await render({ draft: '' }); expect(value.visible).toBe(false);
  await render(first === 'blur' ? { active: false } : { keyboardVisible: false });
  expect(value.visible).toBe(false);
  await render({ active: false, keyboardVisible: false });
  expect(value.visible).toBe(true);
  await render({ active: true }); expect(value.visible).toBe(false);
});

it('does not cover an existing draft, even whitespace, when a task is reopened', async () => {
  await render({ draft: 'Unsent draft' }); expect(value.visible).toBe(false);
  await render({ draft: ' ' }); expect(value.visible).toBe(false);
  await render({ scope: 'other' }); expect(value.visible).toBe(false);
  await render({ draft: '' }); expect(value.visible).toBe(true);
});

it('keeps temporary touch suppression local to the current interaction and task', async () => {
  await render();
  await act(async () => value.hide()); expect(value.visible).toBe(false);
  await render({ scope: 'other' }); expect(value.visible).toBe(true);
  await act(async () => value.hide()); expect(value.visible).toBe(false);
  await render({ active: true }); expect(value.visible).toBe(false);
  await render({ active: false }); expect(value.visible).toBe(true);
});
