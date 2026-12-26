import { useCallback, useLayoutEffect, useRef } from 'react';

function deviceMembers(node: HTMLElement) {
  return node.style.getPropertyValue('--member-count');
}

function measureDevices(grid: HTMLDivElement, devices: HTMLElement[]) {
  const left = grid.offsetLeft;
  const top = grid.offsetTop;
  return {
    width: grid.clientWidth,
    positions: new Map(devices.map(node => [node, {
      x: node.offsetLeft - left,
      y: node.offsetTop - top,
      members: deviceMembers(node),
    }])),
  };
}

function deviceCards(grid: HTMLDivElement) {
  return Array.from(grid.children).filter((node): node is HTMLElement => node instanceof HTMLElement);
}

export function useWorkerTeamDeviceMotion(reducedMotion: boolean) {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const layout = useRef<ReturnType<typeof measureDevices> | null>(null);

  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const previous = layout.current;
    const devices = deviceCards(grid);
    if (previous?.positions.size === devices.length
      && devices.every(node => previous.positions.get(node)?.members === deviceMembers(node))) return;

    const next = measureDevices(grid, devices);
    layout.current = next;
    if (!next.width || previous?.width !== next.width) return;

    const style = getComputedStyle(grid);
    const token = style.getPropertyValue('--motion-base').trim();
    const duration = parseFloat(token) * (token.endsWith('ms') ? 1 : 1000);
    if (!(duration > 0)) return;
    const easing = style.getPropertyValue('--motion-ease-out').trim() || 'linear';
    for (const [node, to] of next.positions) {
      const from = previous.positions.get(node);
      if (!from || (from.x === to.x && from.y === to.y)) continue;
      const start = from.x !== to.x && from.y !== to.y
        ? { transform: `translateY(${Math.sign(from.y - to.y) * parseFloat(style.rowGap)}px)`, opacity: 0 }
        : { transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)` };
      node.animate([start, { transform: 'none', opacity: 1 }], { duration, easing });
    }
  });

  return useCallback((grid: HTMLDivElement | null) => {
    if (!grid || reducedMotion) return;
    gridRef.current = grid;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (grid.clientWidth !== layout.current?.width) layout.current = measureDevices(grid, deviceCards(grid));
    });
    observer?.observe(grid);
    return () => {
      observer?.disconnect();
      gridRef.current = null;
      layout.current = null;
    };
  }, [reducedMotion]);
}
