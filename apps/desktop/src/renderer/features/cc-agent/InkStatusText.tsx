import { memo, type CSSProperties } from 'react';

const letters: Record<string, string> = {
  a: 'M7.3 6.7Q3.1 4.5 1.6 9Q.4 13.2 3.3 12.5Q5.9 11.9 7.4 6.3M7.5 6.5Q6.1 12.7 8.1 12.3',
  b: 'M2.2 2.6L1.5 12.5Q2.7 5.8 5.8 6.2Q9.2 6.8 6.5 10.7Q4.8 13.1 2.4 12.2',
  c: 'M7.4 6.8Q4.3 4.5 2.1 8Q.1 11.9 3.2 12.5Q5.2 13 7.2 11.3',
  d: 'M7.1 7Q4 5.1 2 8Q0 11.9 2.7 12.6Q5 13 7 8M8.3 2.3Q6.6 8.2 7 12.6',
  e: 'M1.8 9.8Q7.6 9 7.1 7.1Q5.9 4.9 3.1 7Q.4 9.2 1.9 11.8Q3.3 13.6 7.5 11.5',
  f: 'M6.9 3.1Q4.5 1.2 3.7 4.4L2.4 13.2M1.1 7.3L6.3 6.7',
  g: 'M7 6.8Q3.7 4.6 1.8 8.4Q.4 12 3 12.1Q5.7 12.1 7.2 6.5M7.4 6.4L6.1 13.3Q5.3 17.3 1.7 14.9',
  h: 'M2.6 2.5L1.6 12.8Q3.3 7.3 5.7 6.5Q8.6 5.4 7.2 10.3Q6.6 12.6 8.1 12.4',
  i: 'M2.7 6.7Q1.7 10.8 2.1 12.5M3.1 3.6l.2-.2',
  j: 'M4.6 6.6L3.6 13.3Q3.2 16.3.9 15M4.9 3.6l.2-.2',
  k: 'M2.5 2.5L1.5 12.7M7.7 6.3L2.5 9.8L7.4 12.7',
  l: 'M2.9 2.5Q2 7.1 1.7 10.9Q1.4 12.8 3.5 12.4',
  m: 'M2.1 6.7L1.3 12.6Q3.1 6.6 5.4 6.4Q7 6.3 6.2 12.1Q8 6.4 10.6 6.3Q12.2 6.3 11.4 10.3Q11 12.2 12.2 12.5',
  n: 'M2.2 6.7L1.4 12.6Q3.4 6.4 6.5 6.3Q8.2 6.5 7.3 10.3Q6.8 12.8 8.1 12.4',
  o: 'M5.1 6.1Q2.3 6.2 1.5 9.4Q.8 12.6 3.8 12.7Q6.5 12.9 7.3 9.4Q8 6.5 5.1 6.1',
  p: 'M2.8 6.6L1.4 15.6M2.5 8.8Q4.6 5.5 6.8 6.4Q9 7.6 6.7 10.9Q4.8 13.2 2.4 12.2',
  q: 'M7.1 6.8Q4 5.1 2 8Q0 12 2.9 12.6Q5.1 12.8 7 8M7.8 6.4L6.5 15.7',
  r: 'M2.1 6.5L1.4 12.7Q2.8 6.1 6.6 6.4',
  s: 'M7.1 6.8Q4.2 5.1 2.5 7.1Q1.3 8.7 4.6 9.5Q8.1 10.4 6.3 12Q4.3 13.6 1.4 12',
  t: 'M4.1 3.7L2.8 10.5Q2.1 13.6 6.2 12M1 7.2L6.7 6.7',
  u: 'M2.4 6.6Q.2 13.2 3.4 12.6Q5.9 12.1 7.8 6.4M7.8 6.5Q6.4 12.2 8.1 12.4',
  v: 'M1.4 6.6L3.4 12.6Q6.1 10.1 8.2 6.1',
  w: 'M1.5 6.7L2.9 12.7L6.2 7.1L7.5 12.4Q10.5 9.7 11.8 6.4',
  x: 'M1.7 6.8L7.5 12.4M7.7 6.5L1.6 12.7',
  y: 'M1.5 6.6Q1.8 12.5 4.1 12.2Q6.5 11.3 7.7 6.4M7.6 6.8Q6 17.9 1.9 15.3',
  z: 'M2.1 6.8L7.7 6.4L1.6 12.6L7.7 12.3',
  T: 'M.9 3.1L10.1 2.7M5.6 3L4.5 12.8',
  G: 'M9.6 4.1Q6 1.5 3.2 4.3Q-.4 8.3 2.8 11.9Q5.1 14 9 11.8L9.4 8.3L6.4 8.4',
  S: 'M8.9 3.7Q5.9 1.7 3.2 3.6Q.5 6.1 5.3 7.7Q10.6 9.5 7.4 12Q4.3 14 1.2 11.5',
  D: 'M2.7 3.1L1.9 12.7M2.4 3Q8.6 2 9.3 6.8Q10.1 11.8 2.1 12.7',
  正: 'M3 3.2Q8 3.3 13 2.7M8.3 3.3L8 13.2M8.2 7.6L12.2 7.1M4.1 7.4L4.2 13.5M1.7 13.9Q8 13.4 14.2 13.4',
  在: 'M2.2 4.6L13.8 3.8M8 1.6Q6.3 6.7 1.4 10M4.4 8L4.2 14.1M7.3 8.4L13.4 7.9M10.3 5.6L10.1 13.1M6 13.7L14.4 13',
  思: 'M3.7 2.3L4 8.2M3.8 2.4L12.5 1.9L12.1 7.8M4.1 5.3L12 4.8M8 2.6L8.1 7.7M4 8.2L12.2 7.7M3 10.6Q2.8 12.2 1.8 13.2M5.4 9.9Q4.9 14.1 7.3 14Q11.6 14.4 11.8 12.1M8 9.4L9.5 11M12.5 9.8L14.5 12',
  考: 'M3.6 3.6L11 3M7.5 1.5L7.2 6M1.7 6.8L13.8 5.8M12.6 1.9Q8.5 7.9 1.7 10.7M7.3 8.6L12.1 8.1M6.4 9.4L5.5 11.4L11.7 10.8Q11 15.1 8.7 14L8 13.6',
  生: 'M5.3 2.5Q4.1 5.3 2.5 6.8M4.9 4.9L12.9 4.2M8.5 1.5L8.2 13M4.1 9L12.3 8.4M1.8 13.9Q7.7 13.4 14.3 13.2',
  成: 'M3.8 4.9L14 4M3.8 5Q4.2 10.6 1.6 14M4.2 8.1L7.4 7.8Q7.3 12.5 5.3 11.6M9 1.6Q9.6 10.4 13.2 13.3Q14.4 14.3 14.6 11.4M13 6.3Q11.4 11.2 7.6 13.9M11.5 1.7L13 2.8',
  已: 'M3 3.1L12.6 2.6L12.1 7.6M3.3 8.2L12.2 7.6M3.3 6.3L3.2 11.7Q3 13.8 6.1 13.8L11.9 13.5Q14 13.3 14 10.9',
  完: 'M7.2 1.3L8.6 2.8M2.8 3.7L2.2 6M2.9 3.9L13.7 3.2L12.8 5.6M4.8 6.6L11.2 6.2M2.8 9.1L13.2 8.4M6.6 9.4Q6.5 12.7 2.4 14.2M9.5 9.1L9.3 12.2Q9 14.2 12.4 13.7Q14.1 13.6 14.3 11.8',
  搜: 'M1.3 5L5 4.5M3.6 1.6L3.4 13.8L2.1 13M1.2 9.7L5.2 7.7M8.6 2.1L6.9 3M6.9 3L7 7.4M7.3 5.1L8.8 4.8M11.2 2.5L13.1 2.4L12.9 7M11.2 4.8L12.9 4.6M7.1 7.5L13 7M10 1.4L10 9M6.1 9.6L13 9Q11 12.7 5.7 14.2M7.6 10.4Q10.2 13.2 14.4 14',
  索: 'M3.3 3.4L12.9 2.9M8 1.4L7.9 5.2M2.6 5.4L2.1 7.8M2.7 5.6L14 4.9L13.1 7M7.6 6.3L5.3 8.6L8.3 8.4M10.7 6.9L5.8 10.6L11.5 10M10.5 8.8L12.5 10.9M8 10.8L7.9 14.5L6.6 14M5.5 11.8L2.8 13.6M10.3 11.9L13.3 13.5',
  网: 'M2.5 2.9L2.7 14M2.6 3L13.6 2.3L13.5 13.6L11.7 13M4.2 5.3L7.6 10.7M7.2 4.9Q6.5 8.4 4.1 11.5M8.4 5.2L12.1 10.4M11.8 4.8Q10.9 8.5 8.4 11.2',
  页: 'M2.1 2.8L13.7 2.1M8.4 2.9L7.2 4.8M4 5.1L4.1 11.7M4 5.2L12.1 4.7L11.9 11M8.3 6.5Q8.6 12.2 2.3 14.3M9.3 11.6L13.6 14',
  '…': 'M2.8 10.1l.18-.1M7.7 9.9l.2-.1M12.7 9.7l.2-.1',
};

const latinWidths: Record<string, number> = { i: 5, l: 5, j: 6, m: 13, w: 13 };
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export const InkStatusText = memo(function InkStatusText({ text, still, done }: {
  text: string; still: boolean; done: boolean;
}) {
  const separate = text.length <= 64 && /^[\p{Script=Han}\p{Script=Latin}\p{Mark}\p{Number}\p{Punctuation}\s]+$/u.test(text);
  const units = separate ? Array.from(segmenter.segment(text), item => item.segment) : [];

  if (!units.length || !units.every(unit => Object.hasOwn(letters, unit))) {
    return (
      <span className="ink-status-text" data-still={still}>
        <span className="ink-status-letter" style={penTiming(done ? 95 : 160, done ? 640 : 850)}>
          {text}
        </span>
      </span>
    );
  }
  const budget = done ? 640 : Math.min(1700, 290 * units.length);
  const step = budget / units.length;
  return (
    <span className="ink-status-text" data-still={still}>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true">
        {units.map((unit, index) => {
          const paths = letters[unit].split(/(?=M)/);
          const duration = Math.min(270, step * .92);
          const start = (done ? 95 : 160) + index * step;
          const strokeTime = duration / paths.length;
          const width = /^[A-Za-z]$/.test(unit) ? (latinWidths[unit] ?? 10) : 16;
          return <svg key={index} className="ink-status-glyph" viewBox={`0 0 ${width} 16`}
            style={{ width: `${width / 16}em` }}>
            {paths.map((d, n) => <path key={n} d={d} pathLength="1"
              style={penTiming(start + n * strokeTime, strokeTime * .87)} />)}
          </svg>;
        })}
      </span>
    </span>
  );
});

function penTiming(start: number, duration: number): CSSProperties {
  return { '--ink-start': `${start}ms`, '--ink-duration': `${duration}ms` } as CSSProperties;
}
