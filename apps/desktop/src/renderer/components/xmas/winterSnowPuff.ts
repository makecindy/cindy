type PuffSource = 'tap' | 'typing' | 'lift' | 'land';

function launch(burst: HTMLElement, size: number, dx: number, apex: number, duration: number, delay: number) {
  const dot = document.createElement('i');
  dot.style.width = dot.style.height = `${size}px`;
  burst.append(dot);
  const frames = Array.from({length: 11}, (_, step) => {
    const t = step / 10, y = -4 * apex * t * (1 - t) + 2 * t;
    return {offset: t, transform: `translate(${dx*t-size*.5}px,${y-size*.5}px) scale(${1-.28*t})`,
      opacity: t <= .6 ? .96 : .96 * (1-t)/.4};
  });
  if (typeof dot.animate !== 'function') return Promise.resolve();
  return dot.animate(frames, {duration, delay, fill: 'both'}).finished;
}

export function snowPuff(layer: HTMLElement, u: number, depthFromTop: number, bite: number, source: PuffSource = 'tap') {
  if (bite <= 0) return;
  const burst = document.createElement('span');
  burst.className = 'winter-powder-burst';
  burst.style.left = `${u * 100}%`; burst.style.top = `${depthFromTop}px`;
  if (layer.childElementCount >= 3) layer.firstElementChild?.remove();
  layer.append(burst);
  const runs: Promise<unknown>[] = [];
  if (source === 'lift' || source === 'land') {
    const landing = source === 'land';
    const count = Math.round((landing ? 6 : 4) + Math.min(1.6, bite) * (landing ? 2 : 1));
    for (let i = 0; i < count; i++) {
      const side = i % 2 ? -1 : 1, spread = (i >> 1) + Math.random();
      const dx = side * (landing ? 5 + spread * 7 * Math.min(1.4, bite) : 2 + spread * 4);
      const apex = landing ? (5 + Math.random() * 6) * Math.min(1.5, .6 + bite * .5) : 9 + Math.random() * 7;
      runs.push(launch(burst, 1.4 + Math.random() * 1.1, dx, apex, (landing ? 430 : 520) + Math.random() * 90, Math.random() * 30));
    }
  } else {
    const typing = source === 'typing';
    const count = typing ? (Math.random() < .45 ? 2 : 3) : Math.random() < .2 ? 2 : 1;
    const direction = Math.random() < .5 ? -1 : 1;
    for (let i = 0; i < count; i++) {
      const size = typing ? 2 - i * .35 : i === 0 ? 2.2 : 1.5;
      const dx = direction * (typing ? (i - 1) * 14 + Math.random() * 6 : (i ? -1 : 1) * (3 + Math.random() * 5));
      const apex = typing ? 13 + Math.random() * 8 : 4.5 + Math.random() * 2.5;
      runs.push(launch(burst, size, dx, apex, (typing ? 510 : 280) + Math.random() * 65, Math.random() * 22));
    }
  }
  void Promise.allSettled(runs).then(() => burst.remove());
}
