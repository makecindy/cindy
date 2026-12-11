import { useId } from 'react';

export function WinterCatArt() {
  const uid = useId();
  const irisGrad = `${uid}-iris`;
  const hatGrad = `${uid}-hat`;
  const bellGrad = `${uid}-bell`;
  const rimGrad = `${uid}-fur-rim`;
  const fur = 'var(--cat-fur, #202028)';
  const restingTail = 'M67 63 C80 62 90 70 90 82 C90 95 81 104 69 105 C60 106 53 102 52 97 C51 93 54 90 58 91 C65 94 72 93 76 88 C80 82 77 75 69 75 C64 74 63 66 67 63Z';
  const rim = `url(#${rimGrad})`;

  return <svg className="winter-cat-art" width={38} height={37} viewBox="0 0 86 84" focusable="false">
    <defs>
      <linearGradient id={rimGrad} x1="0%" y1="20%" x2="100%" y2="40%">
        <stop offset="0%" stopColor="var(--cat-cool-rim, #7891ad)" />
        <stop offset="46%" stopColor="var(--cat-mid-rim, #5e555e)" />
        <stop offset="100%" stopColor="var(--cat-warm-rim, #ac7b78)" />
      </linearGradient>
      <linearGradient id={irisGrad} x2="0%" y2="100%">
        <stop offset="0%" stopColor="#6c3435" />
        <stop offset="45%" stopColor="#be6836" />
        <stop offset="82%" stopColor="#ffb35c" />
        <stop offset="100%" stopColor="#ffdaa4" />
      </linearGradient>
      <linearGradient id={hatGrad} x1="15%" y1="0%" x2="88%" y2="100%">
        <stop offset="0%" stopColor="#e63e49" />
        <stop offset="60%" stopColor="#c92632" />
        <stop offset="100%" stopColor="#971824" />
      </linearGradient>
      <radialGradient id={bellGrad} cx="36%" cy="32%" r="68%">
        <stop offset="0%" stopColor="#ffffff" />
        <stop offset="60%" stopColor="#dfe4ec" />
        <stop offset="100%" stopColor="#aeb6c4" />
      </radialGradient>
    </defs>

    <g className="winter-tail-sweep">
      <path className="winter-perch-tail" d={restingTail} fill={fur} stroke={rim} strokeWidth="1.9" strokeLinejoin="round" />
    </g>

    <g className="winter-cat-perched">
      <path className="winter-cat-flank" fill={fur} stroke={rim} strokeWidth="1.9" d="M12 78 C12 70 17 61 27 58 C36 54 50 56 57 59 C67 56 76 63 78 71 C81 81 73 87 65 88 C58 90 52 87 47 88 C37 91 27 90 20 87 C14 86 11 83 12 78Z" />
      <g fill={fur}>
        <path className="winter-foreleg leg-left" d="M22 66 Q14 69 12 81 Q14 87 21 82 Q26 78 29 71Z" />
        <path className="winter-foreleg leg-right" d="M54 65 Q61 68 58 80 Q54 86 49 81 Q49 74 47 69Z" />
      </g>
      <path fill="#d42b37" d="M21 63.5q18.5 7 40.5-.5l-1.2 6.2q-20.5 7.5-38 1.2Z" />
      <path fill="#a31b26" opacity=".55" d="M22.2 68.2q18.5 6.4 38 .3l-.5 2.1q-19 6-36.8-.3Z" />
      <circle cx="40" cy="74.2" r="4.8" fill={`url(#${bellGrad})`} />
      <circle cx="40" cy="75.4" r="1.15" fill="#6b7280" />
      <path d="M36.4 75.1q3.6 1.2 7.2 0" fill="none" stroke="#8b93a1" strokeWidth=".75" strokeLinecap="round" />

      <g className="winter-tucked-paws" fill={fur} stroke={rim} strokeWidth="1.55" strokeLinejoin="round">
        <path d="M16 76 C19 72 26 73 30 76 C34 79 39 79 39 82 C38 85 32 86 25 85 C18 85 13 83 16 76Z" />
        <path d="M60 76 C56 73 50 74 46 77 C42 79 36 79 35 82 C35 85 41 86 48 85 C56 85 63 83 60 76Z" />
      </g>
      <g className="winter-head">
        <g data-depth="1.1" strokeLinejoin="round">
          <g className="winter-cat-ear ear-left">
            <path fill="var(--cat-fur, #202028)" stroke={rim} strokeWidth="2.2" d="M12.5 39Q7.5 23 11.5 9.5q1.3-4.2 5-1.6 10.5 6.5 18 17.5Z" />
            <path fill="#e8878f" d="M15.2 33.5Q12.2 23 14.5 14.6q.7-2 2.4-.7 6.8 4.8 11.6 12.2Z" />
          </g>
          <g className="winter-cat-ear ear-right">
            <path fill="var(--cat-fur, #202028)" stroke={rim} strokeWidth="2.2" d="M49 23Q61.5 10.5 69.5 8q3.6-1 3.8 3 1.2 12.8-2.8 24.5Z" />
            <path fill="#e8878f" opacity=".8" d="M54 22.8Q62 14.8 67.2 13.4q1.8-.4 2 1.8.6 7.5-1.6 14.8Z" />
          </g>
        </g>

        <path
          data-depth="1.6"
          fill="var(--cat-fur, #202028)"
          stroke={rim}
          strokeWidth="2.3" strokeLinejoin="round"
          d="M9 48 C6.5 45 7.5 34 14 26.5 C21.5 18.5 31 15.5 41 16 C56 16.5 69 24.5 73.5 37.5 C76.5 45.5 76.2 52 72.8 55.5 C74 58.2 71.2 61.2 67 62.5 C60.5 67.8 50.5 69.6 40 69.5 C28.5 69.4 18.8 66.8 13 61.5 C8.8 60 6.8 56.5 8.5 53.5 C6.8 51.8 7 49.5 9 48Z"
        />

        <g data-depth="4.2" stroke="rgba(232, 240, 248, 0.62)" strokeWidth="1.75" strokeLinecap="round" fill="none">
          <path d="M16 53.5 L3.5 51.5 M16.5 57 L4.5 57.5 M18 60.2 L7.5 63" />
          <path d="M64.5 53 L77 50.5 M64 56.5 L76 56.8 M62.5 59.8 L73 62.5" />
        </g>

        {([-1, 1] as const).map(side => {
          const eyeShape = 'M0 -7.5 C5 -7.6 9.2 -5.1 9.6 -.6 C10 3.9 6.2 7.7 .5 8 C-5.2 8.2 -9.2 5.3 -9.6 .9 C-10 -3.8 -6.6 -7.2 0 -7.5Z';
          const clip = `${uid}-eye-${side}`;
          return <g key={side} data-depth="5.8" data-side={side}>
            <g transform={side === -1 ? 'translate(25.1 45.4)' : 'translate(53.9 44.9)'}>
              <g className="winter-eye-expression">
                <g className="winter-eye-open" transform="scale(.85)">
                <defs><clipPath id={clip}><path d={eyeShape} /></clipPath></defs>
                <path d={eyeShape} fill="#fff2e5" />
                <g clipPath={`url(#${clip})`}>
                  <g className="winter-iris">
                    <ellipse cy="-.5" rx="9.25" ry="8.1" fill={`url(#${irisGrad})`} />
                    <ellipse className="winter-pupil" rx="7.25" ry="5.85" fill="#22161c" />
                    <rect x="-4.25" y="-4.9" width="4.8" height="4.2" rx="1.3" fill="#fffdf7" />
                  </g>
                  <g transform={side === 1 ? 'scale(-1 1)' : undefined}>
                    <path className="winter-focus-lid" d="M-11 -12 H11 V.8 Q4 1 -2 -2 Q-7 -4.7 -11 -3.7Z" fill={fur} />
                  </g>
                </g>
                </g>
                <g transform={side === 1 ? 'scale(-1 1)' : undefined} fill="#c4a999">
                  <path className="winter-eye-rest" d="M-8.2 3 C-5.8 2.1 -3.6 1.9 -.7 1.7 C2.3 1.5 4.9 .9 7.1 .5 C5.6 1.8 2.7 2.7 -.6 3.1 C-3.8 3.5 -6.4 3.2 -8.2 3Z" />
                  <path className="winter-eye-smile" d="M-8.2 2.8 C-5.6 1.3 -3.3 .3 -.5 .2 C2.6 .1 5 .5 7 .9 C4.6 1.3 2.1 1.7 -.4 1.8 C-3.2 1.9 -5.6 2.5 -8.2 2.8Z" />
                </g>
              </g>
            </g>
          </g>;
        })}

        <g data-depth="6.3">
          <ellipse cx="20.5" cy="54.2" rx="3.4" ry="1.8" fill="#f0828b" opacity=".2" />
          <ellipse cx="58.5" cy="53.6" rx="3.4" ry="1.8" fill="#f0828b" opacity=".2" />
          <path className="winter-mouth-rest" d="M39.6 56.7 V57.5 M37.5 58.3 Q38.7 58.6 39.6 57.5 Q40.6 58.4 41.8 58.2" fill="none" stroke="rgba(244, 198, 194, 0.65)" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
          <path className="winter-cat-nose" d="M36.6 52.9 Q39.6 52.45 42.6 52.9 Q43.55 53.1 42.95 54 L40.25 56.55 Q39.6 57.2 38.95 56.55 L36.25 54 Q35.65 53.1 36.6 52.9Z" fill="#f27e7b" />
        </g>

        <g data-depth="6.1">
          <path className="winter-mouth-happy" d="M35.7 57.6 Q39.5 60.1 43.6 57.5 Q42.8 62.2 39.7 62.1 Q37.1 62 35.7 57.6Z" fill="#c68e91" />
          <path className="winter-mouth-effort" d="M36 58.9 Q39 57.8 43.5 58.5 Q43 63 40.2 63.3 Q37.6 63.1 36 58.9Z" fill="#ac7779" />
          <path className="winter-mouth-ponder" d="M37.4 59.4 Q39.6 60.4 42.2 59.4" fill="none" stroke="#c4a999" strokeWidth="1.5" strokeLinecap="round" />
        </g>

        <g data-depth="2.4">
          <path fill={`url(#${hatGrad})`} d="M25 20 C28 6 42 -6 56 -5 C70 -5 79 7 81.5 21 C82.3 24.8 82.5 28 82 32 Q78.5 34 75 31 C69 23 59 20 48 19 C39 18 31 20 25 20Z" />
          <path fill="#f56b74" opacity=".32" d="M35 12 C41 2.5 52 -3 62 0.5 C54 -0.5 44 4 38 11.5Z" />
          <path fill="#f8fafc" d="M24 19.2 C23.5 14.5 28.5 11.2 35.5 11.2 C42 9.2 51.5 9.8 58 13 C65 13.8 72.5 18 76.2 24 C77.8 26.8 75.5 30 71.5 29.2 C64.5 26 56.5 22.8 46.5 21.8 C38.5 21 31.5 22 27.2 22.2 C24.8 22.3 24.2 20.8 24 19.2Z" />
          <path fill="#dce3ec" opacity=".6" d="M25.5 20.2 C35 18.8 47 19.2 58 21.8 C65 23.4 70.5 26.2 74.5 28.2 C72.8 29.8 70 29.4 66.5 27.8 C57 23.4 45 21.2 27.5 22.2 C25.5 22.3 24.8 21.2 25.5 20.2Z" />
          <circle cx="80.5" cy="31.5" r="6" fill="#ffffff" />
          <path fill="#dce3ec" opacity=".55" d="M75.4 33.4 A6 6 0 0 0 85.8 33.2 A6.8 6.8 0 0 1 75.4 33.4Z" />
          <g transform="translate(0 1.8)"><g className="winter-cat-snow">
            <path fill="#ffffff" d="M41.5 0.4 C41.2 -3.6 44.8 -6.6 49.2 -6.4 C51.6 -9.6 57.2 -10.0 60.2 -6.8 C62.8 -5.8 63.4 -2.8 61.6 -1.2 C57.2 -2.6 51.6 -2.6 46.6 -0.6 C44.0 0.4 41.9 1.4 41.5 0.4Z" />
            <path fill="#dfe7f0" opacity=".75" d="M42.2 0.2 C46.8 -2.2 53.8 -3.0 61.2 -1.4 C60.4 -0.4 58.6 -0.6 56.2 -1.2 C51.8 -2.2 46.8 -1.2 43.2 0.6 C42.4 0.9 42.0 0.6 42.2 0.2Z" />
          </g></g>
        </g>
      </g>

      {(['left', 'right'] as const).map(side => (
        <g key={side} className={`winter-cat-paw paw-${side}`}>
          <g transform={side === 'left' ? 'translate(18 82) rotate(13)' : 'translate(54 83) rotate(-9)'}>
            <path fill={fur} stroke={rim} strokeWidth="1.7" strokeLinejoin="round" d="M-7 -3 C-7.5 -8 -3.2 -11 1 -10.2 C6 -10 8 -6.5 8 -2.5 C9.8 1 9 5.1 6.1 6.1 C5 8.5 2.6 9.5 .3 8.8 C-2.2 10.1 -5.3 9.4 -6.5 7.5 C-10.6 7 -11.1 2.2 -9 .1 Q-8.4 -1.6 -7 -3Z" />
            <path className="winter-toe-lines" fill="none" stroke={rim} strokeWidth="1.3" strokeLinecap="round" d="M-6.5 7.4 Q-7.4 5.3 -6 3.8 M.3 8.7 Q-1.1 6.9 .1 4.9" />
            <g className="winter-paw-pads" fill="#c68e91">
              <path d="M-4.4 .1 C-4.7 -1.6 -2.5 -5.1 -.1 -5.3 C2.4 -5.7 4.6 -3.9 4.5 -1.7 C4.5 .8 2.6 1.3 .8 .8 C-1.8 .2 -3.4 2 -4.4 .1Z" />
              <ellipse cx="-6" cy="3.4" rx="1.7" ry="2.2" /><ellipse cx="-.8" cy="5.2" rx="2" ry="2.3" /><ellipse cx="4.6" cy="3.6" rx="1.8" ry="2.1" />
            </g>
          </g>
        </g>
      ))}
    </g>

    <g className="winter-toy-holder"><g className="winter-toy-feather">
      <path d="M2 18q-2 7 3 15t1.5 10" fill="none" stroke="#b69d83" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M6 41.5c-5 1.7-6.7 6-4.6 11.9 4.2-.9 8.8-6.5 6.8-11.3Z" fill="#d88077" />
      <path d="M7 41.4c1.9 2.4 5.5 3 5.6 8-4 0-7.6-4.1-6.5-7.4Z" fill="#86b2a2" />
      <circle cx="6.7" cy="41.6" r="2.1" fill="#ffdfa5" />
    </g></g>
    <g className="winter-thought" fill="#f6efdf" stroke="#887f82" strokeWidth="1.25">
      <circle cx="10" cy="17" r="1.5" /><circle cx="5.5" cy="11.5" r="2.5" />
      <ellipse cx="-1" cy="1" rx="10" ry="7.6" />
      <g fill="#63575d" stroke="none"><circle cx="-5.2" cy="1" r="1.35" /><circle cx="-1" cy="1" r="1.35" /><circle cx="3.2" cy="1" r="1.35" /></g>
    </g>
  </svg>;
}
