import { ease } from './recapPalette';

const black = '#131316';
const red = '#ec2d32';
const white = '#fffaf1';
const warm = '#f8f3e9';
const coral = '#ff745a';
const pi = Math.PI;
const { sin, cos } = Math;

let dots: Path2D | undefined;
function halftone() {
  if (dots) return dots;
  const p = new Path2D();
  for (let i = -14; i < 16; i++) {
    for (let j = -14; j < 12; j++) {
      const radius = 1.6 + 0.9 * sin(j * 0.22 + 1.45);
      p.moveTo(i * 10 + radius, j * 10);
      p.arc(i * 10, j * 10, radius, 0, 2 * pi);
    }
  }
  dots = p;
  return p;
}
export function drawPrint(
  c: CanvasRenderingContext2D,
  w: number,
  seconds: number,
  space: number,
  scarf: string,
) {
  const t = seconds;
  const wide = w > 400;
  const speed = sin(t * 2.35);
  const excitement = sin(t * 4.7);
  const leap = 1 - ease(t / 0.7);
  const fill = (path: string, color: string) => {
    c.fillStyle = color;
    c.fill(new Path2D(path));
  };
  const mark = (x: number, y: number, r: number, color: string, tilt = 0) => {
    c.save();
    c.translate(x, y);
    c.scale(r, r);
    c.rotate(tilt);
    fill('M0 -1 Q.08 -.09 .92 0 Q.08 .09 0 1 Q-.08 .09 -.92 0 Q-.08 -.09 0 -1Z', color);
    c.restore();
  };
  const oval = (x: number, y: number, a: number, b: number, paint: string, rotation = 0) => {
    c.beginPath();
    c.ellipse(x, y, a, b, rotation, 0, 2 * pi);
    c.fillStyle = paint;
    c.fill();
  };
  const line = (d: string, color: string, weight: number) => {
    c.strokeStyle = color;
    c.lineWidth = weight;
    c.stroke(new Path2D(d));
  };
  c.save();
  c.lineCap = 'round';
  c.lineJoin = 'round';
  c.fillStyle = warm;
  c.fillRect(0, 0, w, 500);
  const zoom = wide ? 0.85 : 0.79 - 0.4 * space;
  c.translate(wide ? 631 : 201 + 42 * space, wide ? 259 : 341 + 63 * space);
  c.scale(zoom, zoom);
  if (!wide && space > 0) {
    for (let i = -14; i < 14; i++) {
      const x = i * 38 + ((t * 55) % 38);
      const y = 42 * sin(0.016 * x - t * 1.7);
      oval(x, y, 4 * space, 4 * space, red);
    }
  }
  c.save();
  c.rotate(-0.15);
  const ox = -12 + 7 * sin(t * 0.8),
    oy = -2 + 6 * cos(t * 0.8);
  oval(ox, oy, 133, 116, red);
  c.beginPath();
  c.ellipse(ox, oy, 133, 116, 0, 0, 2 * pi);
  c.clip();
  c.translate(ox, oy);
  c.fillStyle = '#c31824';
  c.fill(halftone());
  c.restore();
  c.translate(-12 * leap, leap * 10 + 5 * speed);
  c.rotate(-0.12 + speed * 0.038);
  c.save();
  c.translate(-72, 57);
  c.rotate(speed * 0.24);
  line('M0 0 C-78 23 -104 -33 -87 -75 C-79 -95 -59 -91 -59 -69 C-58 -57 -71 -48 -75 -29', black, 23);
  line('M-63 -81 C-58 -76 -57 -68 -60 -64', white, 2);
  c.restore();

  c.save();
  c.translate(-85, 46);
  c.rotate(-0.24 + speed * 0.2);
  fill('M0 -14 C-34 -18 -38 27 -77 20 C-110 15 -109 50 -77 52 Q-29 58 7 24Z', black);
  line('M-95 33 Q-86 30 -81 38 M-89 42 Q-84 38 -78 43', white, 1.8);
  c.restore();
  fill('M46 -37 C-3 -65 -118 -26 -108 42 C-103 82 -53 85 -8 69 Q57 54 81 13Z', black);
  c.save();
  c.translate(-43, 50);
  c.rotate(0.32 - 0.3 * speed);
  fill('M-34 -7 Q-18 48 17 45 C56 44 46 13 25 15 Q4 17 8 -6Z', black);
  line('M35 24 Q24 22 22 27 M37 33 Q28 30 24 35', white, 1.8);
  c.restore();
  c.save();
  c.translate(56, 22);
  c.rotate(0.05 + speed * 0.095);
  fill('M-19 -14 Q49 7 74 -57 C89 -99 134 -75 113 -39 Q74 27 -4 26Z', black);
  oval(97, -54, 23, 20, black, -0.45);
  for (let i = -1; i <= 1; i++) oval(98 + i * 9, -66 + Math.abs(i) * 4, 3.6, 4.7, coral);
  oval(96, -53, 8, 6, coral);
  c.restore();

  c.save();
  c.translate(3, 18);
  c.rotate(0.08 * excitement);
  fill('M-24 -41 Q-46 49 68 26 L72 10 Q-20 1 -11 -35 Z', scarf);
  c.translate(-18, -26);
  c.rotate(-0.33 + 0.13 * speed);
  fill('M2 0 C-54 22 -74 -73 -167 -60 L-145 -42 L-162 -29 C-92 -41 -75 37 -2 19Z', scarf);
  line('M-136 -49 L-135 -39 M-129 -48 L-128 -38', white, 3);
  c.restore();
  c.save();
  c.translate(30, 43);
  c.rotate(-0.36 + speed * 0.16);
  fill('M-26 0 C-28 66 32 85 82 55 C105 42 91 16 69 24 Q41 35 17 -3 Z', black);
  line('M84 33 Q74 32 73 40 M87 43 Q78 42 77 49', white, 1.8);
  c.restore();
  c.save();
  c.translate(31, -36);
  c.rotate(0.17 + 0.095 * sin(t * 1.6));
  fill(
    'M-61 -16 Q-78 -82 -61 -80 L-23 -57 Q6 -63 32 -52 Q70 -87 69 -63 L65 -15 C110 72 -95 85 -61 -16Z',
    black,
  );
  fill('M-58 -41 L-62 -66 L-41 -49Z M46 -44 L61 -61 L59 -34Z', '#ed7760');
  const blink = Math.min(1, Math.abs(((t + 1.25) % 3.9) - 2) * 13);
  for (const s of [-1, 1]) {
    c.save();
    c.translate(s * 27, -10);
    c.scale(1, 0.1 + 0.9 * blink);
    oval(0, 0, 18, 22, white, -0.1);
    oval(6 + 2 * sin(t * 1.6), -4 + 2 * cos(t * 1.6), 8, 14, black);
    oval(8 + 2 * sin(t * 1.6), -11 + 2 * cos(t * 1.6), 2.7, 2.7, white);
    c.restore();
    line('M' + s * 55 + ' 2 l' + s * 30 + ' -8 M' + s * 55 + ' 9 l' + s * 27 + ' 5', black, 2.8);
  }
  fill('M-5 9 Q0 7 7 9 Q7 12 1 15Q-5 12 -5 9', coral);
  line('M-9 17 Q-4 23 1 16 Q7 23 12 17', white, 1.7);
  c.restore();
  for (const [x, y, size] of [
    [151, -97, 24],
    [-123, -94, 12],
    [134, 74, 15],
    [-169, -26, 11],
    [171, -79, 8],
  ]) {
    mark(x, y, size * (1 + 0.14 * sin(4 * t + x)), x < 0 || size < 10 ? black : red, 0.18 * sin(t * 2));
  }
  c.restore();
}
