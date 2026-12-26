import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  buildHomeProjectChildOffsets,
  findHomeProjectChildIndex,
  resolveHomeProjectChildAnchor,
  resolveHomeProjectChildWindow,
  shouldWindowHomeProjectChildren,
} from '@/session/homeProjectChildWindow';

describe('home project child window', () => {
  it('uses the current native position despite delayed scroll events and transient failed measurements', () => {
    const source = ts.createSourceFile('index.tsx', readFileSync(
      resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8',
    ), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const tracker = source.statements.find((node): node is ts.FunctionDeclaration => (
      ts.isFunctionDeclaration(node) && node.name?.text === 'HomeProjectWindowAnchorTracker'
    ))!;
    const compiled = ts.transpileModule(tracker.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    let prepare!: () => number | null;
    let react!: (next: number | null, previous: number | null) => void;
    let layout: { pageY: number } | null = { pageY: -3000 };
    let anchor = -1;
    const scrollY = { value: 0 };
    new Function('useAnimatedReaction', 'measure', 'runOnJS', 'resolveHomeProjectChildAnchor',
      'PROJECT_CHILD_WINDOW_SHIFT', `${compiled}; return HomeProjectWindowAnchorTracker;`)(
      (p: typeof prepare, r: typeof react) => { prepare = p; react = r; },
      () => layout, (fn: unknown) => fn, resolveHomeProjectChildAnchor, 4,
    )({
      childOffsets: buildHomeProjectChildOffsets(Array.from({ length: 50 }, () => 78)),
      onAnchorChange: (next: number) => { anchor = next; },
      projectHeaderHeight: { value: 56 }, projectLayoutRevision: { value: 1 },
      projectRef: {}, scrollY, viewportHeight: 800,
    });
    react(prepare(), null);
    expect(anchor).toBe(36);
    scrollY.value = 4000;
    expect(prepare()).toBe(36);
    layout = null;
    react(prepare(), 36);
    expect(anchor).toBe(36);
    layout = { pageY: -3956 };
    react(prepare(), null);
    expect(anchor).toBe(36);
    layout = { pageY: -3800 };
    react(prepare(), -1);
    expect(anchor).toBe(48);
  });

  it('marks a large expanded group eligible for windowing before layout tracking is ready', () => {
    const offsets = buildHomeProjectChildOffsets(Array.from({ length: 200 }, () => 78));

    expect(shouldWindowHomeProjectChildren({
      collapsed: false,
      itemCount: 200,
      scrollTrackingAvailable: true,
      threshold: 20,
    })).toBe(true);

    const initialRange = resolveHomeProjectChildWindow({
      anchor: 0,
      childOffsets: offsets,
      overscan: 4,
      windowSize: 15,
    });
    expect(initialRange.start).toBe(0);
    expect(initialRange.end).toBeLessThan(200);
    expect(initialRange.trailingSpacerHeight).toBeGreaterThan(0);
  });

  it('skips anchor updates outside the viewport and locates children once visible', () => {
    const childOffsets = buildHomeProjectChildOffsets(Array.from({ length: 112 }, () => 78));

    expect(resolveHomeProjectChildAnchor({
      childOffsets,
      projectHeaderHeight: 56,
      projectTop: 780,
      shift: 4,
      viewportHeight: 800,
      viewportTop: 0,
    })).toBe(-1);
    expect(resolveHomeProjectChildAnchor({
      childOffsets,
      projectHeaderHeight: 56,
      projectTop: 200,
      shift: 4,
      viewportHeight: 800,
      viewportTop: 500,
    })).toBe(0);
    expect(resolveHomeProjectChildAnchor({
      childOffsets,
      projectHeaderHeight: 56,
      projectTop: 200,
      shift: 4,
      viewportHeight: 800,
      viewportTop: 900,
    })).toBe(8);
  });

  it('does not measure or window ordinary previews and collapsed groups', () => {
    expect(shouldWindowHomeProjectChildren({
      collapsed: false,
      itemCount: 20,
      scrollTrackingAvailable: true,
      threshold: 20,
    })).toBe(false);
    expect(shouldWindowHomeProjectChildren({
      collapsed: true,
      itemCount: 200,
      scrollTrackingAvailable: true,
      threshold: 20,
    })).toBe(false);
  });

  it('keeps layout readiness out of the first-render window gate', () => {
    const file = ts.createSourceFile('screen.tsx', readFileSync(
      resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8',
    ), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let initializer: ts.Expression | undefined;
    const visit = (node: ts.Node) => {
      if (!initializer && ts.isVariableDeclaration(node) && node.name.getText(file) === 'windowingEnabled') {
        initializer = node.initializer;
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    if (!initializer) throw new Error('Missing production child-window gate');
    const evaluate = new Function('shouldWindowHomeProjectChildren', 'collapsed', 'visibleSessions',
      'homeScrollY', 'projectLayoutReady', 'PROJECT_CHILD_WINDOW_THRESHOLD',
      'return (' + initializer.getText(file) + ');');
    expect(evaluate(shouldWindowHomeProjectChildren, false, Array(200), {}, false, 20)).toBe(true);
    expect(evaluate(shouldWindowHomeProjectChildren, true, Array(200), {}, false, 20)).toBe(false);
  });

  it('bounds the outer home list window instead of retaining every flat row', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8');

    const readBatch = (attribute: string, platform: string, grouped: boolean) => {
      const expression = source.match(new RegExp(`${attribute}=\\{([^}]+)\\}`))?.[1];
      if (!expression) throw new Error('Missing production list batch expression: ' + attribute);
      return new Function('Platform', 'groupByProject', 'HOME_LIST_INITIAL_RENDER_COUNT', 'HOME_LIST_RENDER_BATCH_SIZE',
        `return (${expression});`)({ OS: platform }, grouped, 12, 12);
    };
    for (const platform of ['android', 'ios']) {
      for (const grouped of [false, true]) {
        expect(readBatch('initialNumToRender', platform, grouped)).toBe(platform === 'android' && grouped ? 4 : 12);
        expect(readBatch('maxToRenderPerBatch', platform, grouped)).toBe(platform === 'android' && grouped ? 2 : 12);
      }
    }
  });

  it('keeps the last visible project rows mounted when scrolling down and back up', () => {
    const childOffsets = buildHomeProjectChildOffsets(Array.from({ length: 169 }, () => 78));
    const contentTop = 420;
    const total = childOffsets.at(-1)!;
    for (const remaining of [800, 400, 240, 1, 0, 1, 240, 800]) {
      const scrollOffset = contentTop + 56 + total - remaining;
      const input = { childOffsets, projectHeaderHeight: 56, shift: 4, viewportHeight: 800 };
      const anchor = resolveHomeProjectChildAnchor({
        ...input, projectTop: contentTop - scrollOffset, viewportTop: 0,
      });
      expect(anchor).toBe(resolveHomeProjectChildAnchor({
        ...input, projectTop: contentTop, viewportTop: scrollOffset,
      }));
      if (remaining === 0) {
        expect(anchor).toBe(-1);
      } else {
        expect(anchor).toBeGreaterThanOrEqual(0);
        const range = resolveHomeProjectChildWindow({ anchor, childOffsets, overscan: 4, windowSize: 15 });
        expect(range.end).toBe(169);
        expect(range.trailingSpacerHeight).toBe(0);
      }
    }
  });

  it('covers every scroll position in a tablet anchor step, including after a split-screen resize', () => {
    const childOffsets = buildHomeProjectChildOffsets(Array.from({ length: 200 }, () => 52));
    const options = { anchor: 40, childOffsets, overscan: 4, windowSize: 15 };
    const compact = resolveHomeProjectChildWindow(options);
    for (const height of [680, 1280, 800, 1440, 680]) {
      const range = resolveHomeProjectChildWindow({ ...options, viewport: { height, shift: 4 } });
      expect(range.start).toBe(compact.start);
      expect(childOffsets[range.end]).toBeGreaterThanOrEqual(childOffsets[44] + height);
      expect(range.end - range.start).toBeLessThanOrEqual(Math.max(23, Math.ceil(height / 52) + 9));
      expect(range.trailingSpacerHeight).toBe(childOffsets[200] - childOffsets[range.end]);
      if (height === 680) expect(range).toEqual(compact);
    }
  });

  it('covers mixed and nested groups without sizing every window for the shortest possible row', () => {
    const childOffsets = buildHomeProjectChildOffsets(
      Array.from({ length: 200 }, (_, i) => i === 43 ? 6500 : i % 2 ? 70 : 52),
    );
    const viewport = { height: 1280, shift: 4 };
    const options = { childOffsets, overscan: 4, windowSize: 15 };
    const before = resolveHomeProjectChildWindow({ ...options, anchor: 36, viewport });
    expect(before).toEqual(resolveHomeProjectChildWindow({ ...options, anchor: 36 }));
    const within = resolveHomeProjectChildWindow({ ...options, anchor: 40, viewport });
    expect(childOffsets[within.end]).toBeGreaterThanOrEqual(childOffsets[44] + viewport.height);
    expect(within.end - within.start).toBeLessThan(31);
    const tail = resolveHomeProjectChildWindow({ ...options, anchor: 188, viewport });
    expect(tail.end).toBe(200);
    expect(tail.trailingSpacerHeight).toBe(0);
  });

  it('locates mixed-height rows without changing their total occupied height', () => {
    const offsets = buildHomeProjectChildOffsets([60, 78, 60, 78, 60, 78]);

    expect(offsets).toEqual([0, 60, 138, 198, 276, 336, 414]);
    expect(findHomeProjectChildIndex(offsets, 0)).toBe(0);
    expect(findHomeProjectChildIndex(offsets, 59)).toBe(0);
    expect(findHomeProjectChildIndex(offsets, 60)).toBe(1);
    expect(findHomeProjectChildIndex(offsets, 275)).toBe(3);

    const range = resolveHomeProjectChildWindow({
      anchor: 3,
      childOffsets: offsets,
      overscan: 1,
      windowSize: 2,
    });
    expect(range).toEqual({
      end: 6,
      leadingSpacerHeight: 138,
      start: 2,
      trailingSpacerHeight: 0,
    });
    expect(
      range.leadingSpacerHeight
      + (offsets[range.end] - offsets[range.start])
      + range.trailingSpacerHeight,
    ).toBe(offsets.at(-1));
  });

  it('keeps a tall expanded automation group inside the same prefix-sum model', () => {
    const offsets = buildHomeProjectChildOffsets([60, 78 + 60 + 78 + 54, 78, 60, 78]);

    expect(findHomeProjectChildIndex(offsets, 59)).toBe(0);
    expect(findHomeProjectChildIndex(offsets, 60)).toBe(1);
    expect(findHomeProjectChildIndex(offsets, 329)).toBe(1);
    expect(findHomeProjectChildIndex(offsets, 330)).toBe(2);
  });

  it('clamps the window at both ends and ignores invalid height estimates', () => {
    const offsets = buildHomeProjectChildOffsets([60, Number.NaN, -1, 78, 60]);

    expect(offsets).toEqual([0, 60, 60, 60, 138, 198]);
    expect(resolveHomeProjectChildWindow({
      anchor: 99,
      childOffsets: offsets,
      overscan: 1,
      windowSize: 2,
    })).toEqual({
      end: 5,
      leadingSpacerHeight: 60,
      start: 3,
      trailingSpacerHeight: 0,
    });
  });
});
