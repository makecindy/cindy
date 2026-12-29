function createZeroDomRect(): DOMRect {
  if (typeof DOMRect === 'function') return new DOMRect(0, 0, 0, 0);
  return {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    toJSON() {
      return { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 };
    },
  } as DOMRect;
}

function createEmptyDomRectList(): DOMRectList {
  const rects: DOMRect[] = [];
  return Object.assign(rects, {
    item: (index: number) => rects[index] ?? null,
  }) as unknown as DOMRectList;
}

export function installJsdomRangeGeometry(
  rangePrototype: Partial<Pick<Range, 'getClientRects' | 'getBoundingClientRect'>> | undefined =
    typeof Range !== 'undefined' ? Range.prototype : undefined,
): void {
  if (!rangePrototype) return;
  if (typeof rangePrototype.getClientRects !== 'function') {
    Object.defineProperty(rangePrototype, 'getClientRects', {
      configurable: true,
      writable: true,
      value: () => createEmptyDomRectList(),
    });
  }
  if (typeof rangePrototype.getBoundingClientRect !== 'function') {
    Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
      configurable: true,
      writable: true,
      value: () => createZeroDomRect(),
    });
  }
}

installJsdomRangeGeometry();
