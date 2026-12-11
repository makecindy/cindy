type Greeting = 'playful' | 'nuzzle' | 'cheek' | 'sniff' | 'knead' | 'delighted';
const rest = 'translate(0px)';

function curve(el: HTMLElement, name: string) {
  return getComputedStyle(el).getPropertyValue(name).trim() || 'ease';
}

export function winterCatPet(el: HTMLElement) {
  const soft = curve(el, '--winter-ease-soft');
  const flick = curve(el, '--winter-ease-flick');
  const frame = (offset: number, pose: string, easing = soft): Keyframe => ({ offset, '--winter-pose': pose, easing });
  const runs = new Map<SVGElement, Animation>();
  let sequence = 0;
  const stop = () => {
    sequence++;
    for (const animation of runs.values()) animation.cancel();
    runs.clear(); delete el.dataset.greeting;
  };
  const play = (side: number, greeting: Greeting) => {
    const previous = new Map(Array.from(runs.keys(), node => [node, getComputedStyle(node).getPropertyValue('--winter-pose')] as const));
    stop(); const current = sequence;
    el.dataset.greeting = greeting;
    const run = (node: SVGElement, duration: number, beats: Keyframe[]) => {
      const start = previous.get(node) || getComputedStyle(node).getPropertyValue('--winter-pose') || rest;
      previous.delete(node);
      runs.set(node, node.animate([frame(0, start), ...beats, frame(1, rest)], { duration }));
    };
    const move = (selector: string, ms: number, ...beats: Keyframe[]) => {
      const node = el.querySelector<SVGElement>(selector); if (node) run(node, ms, beats);
    };
    const pose = (x: number, y: number, angle: number) => `translate(${x * side}px,${y}px) rotate(${angle * side}deg)`;
    const ear = side < 0 ? '.ear-left' : '.ear-right';
    if (greeting === 'playful') {
      move('.winter-head', 1000, frame(.22, pose(1.8, 2, 3)), frame(.32, pose(2.1, 2.6, 3.4), flick), frame(.42, pose(3.7, .4, 5)), frame(.67, pose(1.2, 1, 1.4)));
      move(ear, 690, frame(.16, pose(0, 0, 9)), frame(.37, pose(0, 0, 5)), frame(.64, pose(0, 0, -2)));
      move('.winter-tail-sweep', 1040, frame(.25, rest), frame(.52, pose(0, 0, 7)), frame(.78, pose(0, 0, -2)));
    } else if (greeting === 'nuzzle' || greeting === 'cheek') {
      const rub = greeting === 'cheek';
      move(ear, rub ? 950 : 680, frame(.13, pose(0, 0, rub ? 5 : 12), flick), frame(.38, pose(0, 0, rub ? 11 : 5)), frame(.72, pose(0, 0, -1.5)));
      move('.winter-head', rub ? 1260 : 970, frame(.13, pose(.8, -.5, 1.2)), frame(.37, pose(rub ? 4.5 : 2.8, -1.2, rub ? 10 : 6)), frame(.55, pose(rub ? 4.8 : 3, .1, rub ? 10.5 : 6.3)), frame(.73, pose(2.5, 2, 4)));
      move('.winter-tail-sweep', rub ? 1310 : 1050, frame(.22, rest), frame(.57, pose(0, 0, -6)), frame(.8, pose(0, 0, -3.2)));
    } else if (greeting === 'sniff') {
      move('.winter-head', 1110, frame(.22, pose(2.6, -2, 3.2)), frame(.34, pose(3.2, -2.7, 4)), frame(.45, pose(2.8, -1.6, 3.7)), frame(.58, pose(3.7, -3, 4.6)), frame(.72, pose(3.4, -2.6, 4)));
      move('.winter-cat-nose', 840, frame(.23, rest), frame(.38, 'translateY(-1.6px)', flick), frame(.52, rest), frame(.71, 'translateY(-1.1px)'));
    } else if (greeting === 'delighted') {
      move('.paw-left', 1140, frame(.12, 'translate(1px,1px)'), frame(.28, 'translate(6px,-13px)', flick), frame(.42, rest), frame(.62, 'translate(5px,-10px)'), frame(.74, 'translate(4px,-8px)'));
      move('.paw-right', 1180, frame(.21, rest), frame(.37, 'translate(-6px,-13px)', flick), frame(.50, rest), frame(.63, 'translate(-5px,-10px)'), frame(.75, 'translate(-4px,-8px)'));
      move('.winter-head', 1250, frame(.12, pose(0, 2, 0)), frame(.31, pose(1, -1.8, 3)), frame(.49, pose(-1, .8, -2.5)), frame(.67, pose(0, -2, 0)), frame(.83, pose(0, -.7, 0)));
      move('.winter-tail-sweep', 1280, frame(.18, rest), frame(.4, pose(0, 0, 7)), frame(.7, pose(0, 0, -4)));
    } else {
      const first = side < 0 ? '.paw-left' : '.paw-right', other = side < 0 ? '.paw-right' : '.paw-left';
      move(first, 1380, frame(.12, 'translateY(-3.6px)'), frame(.24, 'translateY(.8px)'), frame(.47, rest), frame(.61, 'translateY(-2.8px)'), frame(.76, 'translateY(.7px)'));
      move(other, 1380, frame(.22, rest), frame(.35, 'translateY(-3.1px)'), frame(.49, 'translateY(.9px)'), frame(.7, rest));
      move('.winter-head', 1460, frame(.24, pose(1.4, 2.3, 2.3)), frame(.49, pose(-1, 2.6, -1.8)), frame(.73, pose(.9, 2, 1.6)));
    }
    for (const node of previous.keys()) run(node, 200, []);
    void Promise.allSettled(Array.from(runs.values(), a => a.finished)).then(() => { if (sequence === current) stop(); });
  };
  return { play, stop };
}
