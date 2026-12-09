export function snowPuff(layer: HTMLElement, u: number, depthFromTop: number, bite: number, source: 'tap' | 'typing' = 'tap') {
  if (bite <= 0) return;
  const typing = source === 'typing';
  const count = typing ? (Math.random() < .45 ? 2 : 3) : Math.random() < .2 ? 2 : 1;
  const direction = Math.random() < .5 ? -1 : 1;
  const burst = document.createElement('span');
  burst.className = 'winter-powder-burst';
  burst.style.left = `${u * 100}%`; burst.style.top = `${depthFromTop}px`;
  if (layer.childElementCount >= 2) layer.firstElementChild?.remove();
  layer.append(burst);
  const runs: Promise<unknown>[] = [];
  for (let i = 0; i < count; i++) {
    const dot = document.createElement('i');
    const size = typing ? 2 - i * .35 : i === 0 ? 2.2 : 1.5;
    dot.style.width = dot.style.height = `${size}px`;
    burst.append(dot);
    const dx = direction * (typing ? (i - 1) * 14 + Math.random() * 6 : (i ? -1 : 1) * (3 + Math.random() * 5));
    const apex = typing ? 13 + Math.random() * 8 : 4.5 + Math.random() * 2.5;
    const frames = Array.from({length: 11}, (_, step) => {
      const t = step / 10, y = -4 * apex * t * (1 - t) + 2 * t;
      return {offset: t, transform: `translate(${dx*t-size*.5}px,${y-size*.5}px) scale(${1-.28*t})`,
        opacity: t <= .6 ? .96 : .96 * (1-t)/.4};
    });
    const anim = dot.animate(frames, {duration: (typing ? 510 : 280) + Math.random() * 65, delay: Math.random()*22, fill: 'both'});
    runs.push(anim.finished);
  }
  void Promise.allSettled(runs).then(() => burst.remove());
}
