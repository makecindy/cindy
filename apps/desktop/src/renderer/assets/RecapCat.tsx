import { ink } from './recapPalette';

export function RecapCat({ compact }: { compact: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 106 76"
      className={compact ? 'h-10 w-14 max-w-[28%]' : 'h-[68px] w-[94px] max-w-[28%] max-sm:w-14 max-sm:h-12'}
      fill={ink.black}
    >
      <circle cx="50" cy="39" r="32" fill={ink.gold} />
      <path fill={ink.paper} d="M22 24q5-5 12 0h5q5 0 6 3H19zM69 49q2-5 9-5t9 5z" />
      <path fill={ink.edge} d="M11 25q1 6 6 7-5 1-6 7-1-6-6-7 5-1 6-7M87 5q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9" />
      <circle cx="28" cy="8" r="2" fill={ink.scarf} />
      <circle cx="98" cy="33" r="2" fill={ink.edge} />
      <path d="M42 59C15 69 31 42 17 45c-9 2-1 28 26 21" />
      <path d="M36 69q0-17 12-23h10q11 6 10 23z" />
      <path d="M43 51C30 47 21 67 4 51l12 2-4-9c13 11 19-5 34 1" fill={ink.shade} />
      <path d="M44 47C25 48 31 35 16 42l5-8-9-2c22-8 17 10 32 9" fill={ink.scarf} />
      <g className="origin-[50%_70%] motion-safe:transition-transform motion-safe:group-hover:-translate-y-1 motion-safe:group-hover:rotate-6 motion-safe:group-focus-visible:-translate-y-1">
        <path d="M33 33Q29 8 33 9L47 20q8-2 15 0L76 9q3-1-1 24c7 21-49 22-42 0" />
        <path d="m35 16 7 6-6 3zm38 0-7 6 6 3" fill={ink.rim} />
        {[47, 64].map((x) => (
          <g key={x}>
            <ellipse cx={x} cy="33" rx="6.3" ry="7.4" fill={ink.paper} />
            <ellipse cx={x + 2} cy="33" rx="3.1" ry="5.3" />
            <circle cx={x + 3} cy="31" r="1.2" fill={ink.paper} />
          </g>
        ))}
        <path fill={ink.edge} d="M54 39h5q-2 5-5 0" />
        <path
          d="m34 36-9-2m9 6-8 2m49-6 9-2m-9 6 8 2"
          stroke={ink.fur}
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <path fill={ink.scarf} d="M39 44q15 7 29 0l1 7Q55 58 38 51z" />
        <path fill={ink.shade} d="M45 50q11 4 24-1v3q-12 6-24-2" />
      </g>
      <path d="M25 68q25-4 53 0-26 4-53 0" />
      <path d="M78 31q1 5 5 5-4 1-5 6-1-5-5-6 4 0 5-5" fill={ink.paper} />
    </svg>
  );
}
