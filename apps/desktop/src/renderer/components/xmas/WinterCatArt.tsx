import { useId } from 'react';
import { useIsDarkMode } from '../markdown/useIsDarkMode';

function rimImage(cool: string, middle: string, warm: string) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="160">
    <linearGradient id="rim" gradientUnits="userSpaceOnUse" x1="12" y1="14" x2="80" y2="30">
      <stop stop-color="${cool}"/><stop offset="46%" stop-color="${middle}"/><stop offset="100%" stop-color="${warm}"/>
    </linearGradient>
    <rect width="120" height="160" fill="url(#rim)"/>
  </svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const lightRim = rimImage('#7891ad', '#5e555e', '#ac7b78');
const darkRim = rimImage('#91c5e3', '#847888', '#efa397');

export function WinterCatArt() {
  const uid = useId();
  const dark = useIsDarkMode();
  const outline = `${uid}-outline`;
  const fur = 'var(--cat-fur, #1c1b21)';
  const red = '#d83a43';
  const white = '#fbf9f4';
  const pink = '#e8838c';
  const restingTail = 'M67 63 C80 62 90 70 90 82 C90 95 81 104 69 105 C60 106 53 102 52 97 C51 93 54 90 58 91 C65 94 72 93 76 88 C80 82 77 75 69 75 C64 74 63 66 67 63Z';
  const paw = 'M-5.6 -8 C-5.6 -10.4 -3.2 -11.6 0 -11.6 C3.2 -11.6 5.6 -10.4 5.6 -8 L5.6 3.6 C5.6 6.9 3.2 8.6 0 8.6 C-3.2 8.6 -5.6 6.9 -5.6 3.6Z';

  return <svg className="winter-cat-art" width={38} height={37} viewBox="0 0 86 84" focusable="false">
    <defs>
      <filter id={outline} filterUnits="userSpaceOnUse" x="-10" y="-8" width="130" height="168">
        <feMorphology in="SourceAlpha" operator="dilate" radius="1.35" result="grown" />
        <feImage href={dark ? darkRim : lightRim} x="0" y="0" width="120" height="160" preserveAspectRatio="none" result="rimGradient" />
        <feComposite in="rimGradient" in2="grown" operator="in" result="rim" />
        <feMerge><feMergeNode in="rim" /><feMergeNode in="SourceGraphic" /></feMerge>
      </filter>
    </defs>

    <g filter={`url(#${outline})`}>
      <g className="winter-tail-sweep">
        <path className="winter-perch-tail" d={restingTail} fill={fur} />
      </g>

      <g className="winter-cat-perched">
        <path className="winter-cat-flank" fill={fur} d="M14 72 C14 58 26 50 44 50 C64 50 80 56 80 71 C80 81 74 86 64 86 L26 86 C18 86 14 81 14 72Z" />
        <path className="winter-cat-snow winter-back-snow" fill={white} d="M54 52 Q54 48 59 48 C62 44 68 46 69 49 Q74 48 75 54 C80 56 79 62 76 62 C70 57 65 55 58 55 Q54 55 54 52Z" />
        <g className="winter-hind-legs" fill={fur}>
          {(['left', 'right'] as const).map(side => (
            <g key={side} className={`winter-hind hind-${side}`}>
              <g transform={side === 'right' ? 'translate(90 0) scale(-1 1)' : undefined}>
                <path d="M24 72 L36.2 72 L36.2 104 C36.2 107.6 33.6 109.6 30.1 109.6 C26.6 109.6 24 107.6 24 104Z" />
                <g className="winter-hind-pads" fill={pink}>
                  <ellipse cx="30.1" cy="105.4" rx="3" ry="2.1" />
                  <circle cx="26.6" cy="101.6" r="1.2" /><circle cx="30.1" cy="100.7" r="1.3" /><circle cx="33.6" cy="101.6" r="1.2" />
                </g>
              </g>
            </g>
          ))}
        </g>
        <g fill={fur}>
          <path className="winter-foreleg leg-left" d="M22 66 Q14 69 12 81 Q14 87 21 82 Q26 78 29 71Z" />
          <path className="winter-foreleg leg-right" d="M54 65 Q61 68 58 80 Q54 86 49 81 Q49 74 47 69Z" />
        </g>

        <g className="winter-tucked-paws" fill={fur}>
          <path d="M16 76 C19 72 26 73 30 76 C34 79 39 79 39 82 C38 85 32 86 25 85 C18 85 13 83 16 76Z" />
          <path d="M60 76 C56 73 50 74 46 77 C42 79 36 79 35 82 C35 85 41 86 48 85 C56 85 63 83 60 76Z" />
        </g>
        <g className="winter-head">
          <g data-depth="1.1" fill={fur}>
            <path className="winter-cat-ear ear-left" d="M12.4 34 C12 23 12.7 13.5 14.4 7.6 Q15.4 4.6 17.4 6.9 C20.6 11.4 24.2 17 27.8 23 L13 26Z" />
            <path className="winter-cat-ear ear-right" d="M61.6 34 C62 23 61.3 13.5 59.6 7.6 Q58.6 4.6 56.6 6.9 C53.4 11.4 49.8 17 46.2 23 L61 26Z" />
          </g>

          <path data-depth="1.6" fill={fur} d="M12 41 C11.6 31 12.2 25.6 14.2 23.4 C20 21.6 29 21 37 21 C45 21 54 21.6 59.8 23.4 C61.8 25.6 62.4 31 62 41 C61.6 54.5 56 64.5 37 64.5 C18 64.5 12.4 54.5 12 41Z" />

          <path fill={red} d="M16.5 57.5 Q37 67.5 57.5 57.5 L56.6 62.8 Q37 72.6 17.4 62.8Z" />
          <circle cx="37" cy="68.2" r="3.6" fill="#e3e6ec" />
          <circle cx="37" cy="69.2" r=".95" fill="#6b7280" />

          {([-1, 1] as const).map(side => {
            const clip = `${uid}-eye-${side}`;
            return <g key={side} data-depth="5.8" data-side={side}>
              <g transform={side === -1 ? 'translate(25 38)' : 'translate(49 38)'}>
                <g className="winter-eye-expression" transform="scale(1.07)">
                  <g className="winter-eye-open">
                    <defs><clipPath id={clip}><path className="winter-lid" /></clipPath></defs>
                    <g clipPath={`url(#${clip})`}>
                      <rect x="-7" y="-7" width="14" height="14" fill={white} />
                      <g className="winter-iris"><ellipse className="winter-pupil" rx="2.4" ry="3.8" fill={fur} /></g>
                    </g>
                  </g>
                  <path className="winter-eye-rest" d="M-5.8 -0.8 Q0 4.1 5.8 -0.8" />
                  <path className="winter-eye-smile" d="M-5.7 1.3 Q0 -2.8 5.7 1.3" />
                </g>
              </g>
            </g>;
          })}

          <path className="winter-cat-snow" fill={white} d="M22 22 C22 19 24 17 27 17 Q30 12 35 14 C39 10 45 12 46 16 Q52 16 52 21 C52 24 48 23 44 23 Q38 25 32 23 C27 23 22 25 22 22Z" />
        </g>

        {(['left', 'right'] as const).map(side => (
          <g key={side} className={`winter-cat-paw paw-${side}`}>
            <g transform={side === 'left' ? 'translate(21 82)' : 'translate(53 82)'}>
              <path fill={fur} d={paw} />
              <g className="winter-paw-pads" fill={pink}>
                <ellipse cy="3.3" rx="2.9" ry="2.1" />
                <circle cx="-3" cy="-.6" r="1.15" /><circle cy="-1.6" r="1.25" /><circle cx="3" cy="-.6" r="1.15" />
              </g>
            </g>
          </g>
        ))}
      </g>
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
