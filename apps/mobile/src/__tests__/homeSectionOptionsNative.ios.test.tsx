// @vitest-environment jsdom
import React, { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ press: new Map<string, () => void>() }));
vi.mock('react-native', () => ({ View: ({ children }: { children?: ReactNode }) => <div>{children}</div> }));
vi.mock('@expo/ui/swift-ui', () => {
  const Group = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({ children, onPress, testID }: { children?: ReactNode; onPress(): void; testID: string }) => {
      native.press.set(testID, onPress);
      return <button data-testid={testID} onClick={onPress}>{children}</button>;
    },
    HStack: Group, VStack: Group, RNHostView: Group, Text: Group, Image: () => null, Spacer: () => null,
  };
});
vi.mock('@expo/ui/swift-ui/modifiers', () => {
  const modifier = () => ({});
  return {
    accessibilityAddTraits: modifier, accessibilityLabel: modifier, buttonStyle: modifier,
    contentShape: modifier, disabled: modifier, font: modifier, foregroundStyle: modifier,
    frame: modifier, listRowInsets: modifier, shapes: { rectangle: modifier },
  };
});
vi.mock('@/theme', () => ({ iconSize: { action: 20, lg: 16 }, useTheme: () => ({ colors: {} }) }));
vi.mock('@/session/ComposerSheet', () => ({ ComposerSheet: ({ children }: { children?: ReactNode }) => children }));
vi.mock('@/session/ComposerNativeSection', () => ({ ComposerNativeSection: ({ children }: { children?: ReactNode }) => children }));
vi.mock('@/session/ComposerNativeRow', () => import('@/session/ComposerNativeRow.ios'));

import { HomeSectionOptionsSheet } from '@/session/HomeSectionOptionsSheet.ios';

let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.press.clear();
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

it('lets iOS inline options remain interactive until a closing selection and rejects its old handlers on reopen', () => {
  const inline = vi.fn();
  const selected = vi.fn();
  let reopen!: () => void;
  function Presenter() {
    const [visible, setVisible] = useState(true);
    reopen = () => setVisible(true);
    const choose = (id: string) => {
      selected(id);
      setVisible(false);
    };
    return <HomeSectionOptionsSheet visible={visible} title="Options" onClose={() => setVisible(false)}
      sections={[{ id: 'items', items: [
        { id: 'view', title: 'Display', testID: 'view', onPress: inline },
        { id: 'first', title: 'First', testID: 'first', closesOnSelect: true, onPress: () => choose('first') },
        { id: 'second', title: 'Second', testID: 'second', closesOnSelect: true, onPress: () => choose('second') },
      ] }]} />;
  }
  act(() => root.render(<Presenter />));
  const before = native.press.get('second')!;
  const display = native.press.get('view')!;
  act(() => {
    display();
    display();
    native.press.get('first')!();
    before();
    display();
  });
  expect(inline).toHaveBeenCalledTimes(2);
  expect(selected).toHaveBeenCalledExactlyOnceWith('first');
  act(reopen);
  act(before);
  expect(selected).toHaveBeenCalledExactlyOnceWith('first');
  act(() => native.press.get('second')!());
  expect(selected.mock.calls).toEqual([['first'], ['second']]);
});
