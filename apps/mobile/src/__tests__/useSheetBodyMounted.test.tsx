// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { useSheetBodyMounted } from "@/session/useSheetBodyMounted";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
});

function harness(initial: boolean) {
  let current!: ReturnType<typeof useSheetBodyMounted>;
  function Probe({ visible }: { visible: boolean }) {
    current = useSheetBodyMounted(visible);
    return null;
  }
  root = createRoot(document.createElement("div"));
  return {
    get value() {
      return current;
    },
    async render(visible: boolean) {
      await act(async () =>
        root!.render(createElement(Probe, { visible })),
      );
    },
    async settle() {
      await act(async () => current[1]());
    },
  };
}

it('mounts the body in the render where a hidden sheet becomes visible and keeps it until the dismissal settles', async () => {
  const sheet = harness(false);
  await sheet.render(false);
  expect(sheet.value[0]).toBe(false);
  await sheet.render(true);
  expect(sheet.value[0]).toBe(true);
  await sheet.render(false);
  expect(sheet.value[0]).toBe(true);
  await sheet.settle();
  expect(sheet.value[0]).toBe(false);
  await sheet.render(false);
  expect(sheet.value[0]).toBe(false);
  await sheet.render(true);
  expect(sheet.value[0]).toBe(true);
});

it('treats a sheet that is visible on its first render as shown', async () => {
  const sheet = harness(true);
  await sheet.render(true);
  expect(sheet.value[0]).toBe(true);
  await sheet.render(false);
  expect(sheet.value[0]).toBe(true);
  await sheet.settle();
  expect(sheet.value[0]).toBe(false);
});

it('ignores a settle that arrives while the sheet is shown', async () => {
  const sheet = harness(true);
  await sheet.render(true);
  await sheet.settle();
  expect(sheet.value[0]).toBe(true);
  await sheet.render(false);
  expect(sheet.value[0]).toBe(true);
  await sheet.settle();
  expect(sheet.value[0]).toBe(false);
});

it('keeps the body when the sheet is shown again during its dismissal', async () => {
  const sheet = harness(true);
  await sheet.render(true);
  await sheet.render(false);
  await sheet.render(true);
  expect(sheet.value[0]).toBe(true);
  await sheet.settle();
  expect(sheet.value[0]).toBe(true);
  await sheet.render(false);
  expect(sheet.value[0]).toBe(true);
  await sheet.settle();
  expect(sheet.value[0]).toBe(false);
});

it('returns the same settle function on every render', async () => {
  const sheet = harness(true);
  await sheet.render(true);
  const settle = sheet.value[1];
  await sheet.render(false);
  expect(sheet.value[1]).toBe(settle);
  await sheet.render(true);
  expect(sheet.value[1]).toBe(settle);
  await sheet.render(false);
  await sheet.settle();
  expect(sheet.value[1]).toBe(settle);
});
