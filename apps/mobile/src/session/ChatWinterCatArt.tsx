import { useId, type ReactNode } from 'react';
import { Animated, StyleSheet, View } from 'react-native';
import Reanimated, { useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import Svg, { Circle, ClipPath, Defs, Ellipse, G, LinearGradient, Path, Rect, Stop } from 'react-native-svg';

const unit = 38 / 86;
const left = -4;
const top = -7;
const viewWidth = 99;
const viewHeight = 133;
export const winterCatSize = { width: viewWidth * unit, height: viewHeight * unit };
export const winterCatPerchHeight = (84 - top) * unit;

export function winterCatFacePoint(x: number, y: number, doze: number) {
  'worklet';
  const pivotX = 39;
  const pivotY = 65;
  const dx = x / unit + left + 2 * doze - pivotX;
  const dy = y / unit + top - 13.5 * doze - pivotY;
  const angle = doze * Math.PI / 45;
  return {
    x: pivotX + dx * Math.cos(angle) - dy * Math.sin(angle),
    y: pivotY + (dx * Math.sin(angle) + dy * Math.cos(angle)) / (1 - 0.07 * doze),
  };
}

export function hitsWinterCatFace(x: number, y: number) {
  'worklet';
  const oval = ((x - 37) / 26) ** 2 + ((y - 42) / 24) ** 2 <= 1;
  const ears = y >= 5 && y < 29 && (x >= 12 && x <= 25 || x >= 49 && x <= 62);
  return oval || ears;
}

export function hitsWinterCatChest(x: number, y: number) {
  'worklet';
  return ((x / unit + left - 44) / 23) ** 2 + ((y / unit + top - 73) / 13) ** 2 <= 1;
}

const fur = '#1c1b21';
const snow = '#fbf9f4';
const winterCatStroke = {
  silhouette: 2.7,
  expression: 1.8,
  powder: 0.55,
} as const;
const earLeft = 'M12.4 34 C12 23 12.7 13.5 14.4 7.6 Q15.4 4.6 17.4 6.9 C20.6 11.4 24.2 17 27.8 23 L13 26Z';
const earRight = 'M61.6 34 C62 23 61.3 13.5 59.6 7.6 Q58.6 4.6 56.6 6.9 C53.4 11.4 49.8 17 46.2 23 L61 26Z';
const head = 'M12 41 C11.6 31 12.2 25.6 14.2 23.4 C20 21.6 29 21 37 21 C45 21 54 21.6 59.8 23.4 C61.8 25.6 62.4 31 62 41 C61.6 54.5 56 64.5 37 64.5 C18 64.5 12.4 54.5 12 41Z';
const flank = 'M14 72 C14 58 26 50 44 50 C64 50 80 56 80 71 C80 81 74 86 64 86 L26 86 C18 86 14 81 14 72Z';
const restingTail = 'M67 63 C80 62 90 70 90 82 C90 95 81 104 69 105 C60 106 53 102 52 97 C51 93 54 90 58 91 C65 94 72 93 76 88 C80 82 77 75 69 75 C64 74 63 66 67 63Z';
const sleepingTail = 'M67 63 C81 62 91 72 90 86 C89 99 84 111 73 115 C65 118 57 115 56 110 C55 105 59 102 63 104 C70 107 75 101 77 94 C81 84 78 75 69 75 C64 74 63 66 67 63Z';
const forelegLeft = 'M22 66 Q14 69 12 81 Q14 87 21 82 Q26 78 29 71Z';
const forelegRight = 'M54 65 Q61 68 58 80 Q54 86 49 81 Q49 74 47 69Z';
const tuckedLeft = 'M16 76 C19 72 26 73 30 76 C34 79 39 79 39 82 C38 85 32 86 25 85 C18 85 13 83 16 76Z';
const tuckedRight = 'M60 76 C56 73 50 74 46 77 C42 79 36 79 35 82 C35 85 41 86 48 85 C56 85 63 83 60 76Z';
const paw = 'M-5.6 -8 C-5.6 -10.4 -3.2 -11.6 0 -11.6 C3.2 -11.6 5.6 -10.4 5.6 -8 L5.6 3.6 C5.6 6.9 3.2 8.6 0 8.6 C-3.2 8.6 -5.6 6.9 -5.6 3.6Z';
const relaxedEye = 'M-6.2 0 C-6.2 -6.9 6.2 -6.9 6.2 0 C6.2 8 -6.2 8 -6.2 0Z';
const droopyEye = 'M-6.3 0 C-2 1.5 2 1.5 6.3 0 C5 6.4 -5 6.4 -6.3 0Z';
const boredEye = 'M-6.1 0 C-5 -3.2 5 -3.2 6.1 0 C6.1 7.6 -6.1 7.6 -6.1 0Z';
const eyesClosed = 'M-5.8 -0.8 Q0 4.1 5.8 -0.8';
const eyesSmile = 'M-5.7 1.3 Q0 -2.8 5.7 1.3';
const snowHead = 'M22 22 C22 19 24 17 27 17 Q30 12 35 14 C39 10 45 12 46 16 Q52 16 52 21 C52 24 48 23 44 23 Q38 25 32 23 C27 23 22 25 22 22Z';
const snowBack = 'M54 52 Q54 48 59 48 C62 44 68 46 69 49 Q74 48 75 54 C80 56 79 62 76 62 C70 57 65 55 58 55 Q54 55 54 52Z';

export type WinterCatExpression = 'open' | 'bored' | 'asleep' | 'smile' | 'yawn';
export type WinterCatGaze = { x: number; y: number; turn: number };

type DrawingProps = {
  mode: 'light' | 'dark';
  eyes: WinterCatExpression;
  gaze: WinterCatGaze;
  doze: SharedValue<number>;
  headSnow: Animated.Value;
  headSnowSize: Animated.Value;
  backSnow: Animated.Value;
  backSnowSize: Animated.Value;
  shake: Animated.Value;
  stretch: Animated.Value;
  breath: Animated.Value;
  tailSway: Animated.Value;
  leftEar: Animated.Value;
  rightEar: Animated.Value;
  pawTap: Animated.Value;
  powder: Animated.Value;
};

const origin = (x: number, y: number) => [(x - left) * unit, (y - top) * unit, 0];
const degrees = (value: Animated.Value, min: number, max: number) =>
  value.interpolate({ inputRange: [min, max], outputRange: [min + 'deg', max + 'deg'], extrapolate: 'clamp' });

function Layer({ children, outline }: { children: ReactNode; outline?: readonly [string, string, string] }) {
  const id = useId();
  return (
    <Svg {...winterCatSize} style={layer} viewBox={`${left} ${top} ${viewWidth} ${viewHeight}`}>
      {outline ? (
        <>
          <Defs>
            <LinearGradient id={id} gradientUnits="userSpaceOnUse" x1={12} y1={14} x2={80} y2={30}>
              <Stop offset={0} stopColor={outline[0]} />
              <Stop offset={0.46} stopColor={outline[1]} />
              <Stop offset={1} stopColor={outline[2]} />
            </LinearGradient>
          </Defs>
          <G fill={`url(#${id})`} stroke={`url(#${id})`} strokeWidth={winterCatStroke.silhouette} strokeLinejoin="round">{children}</G>
        </>
      ) : <G fill={fur}>{children}</G>}
    </Svg>
  );
}

export function ChatWinterCatArt({
  mode, eyes, gaze, doze, headSnow, headSnowSize, backSnow, backSnowSize, shake, stretch, breath,
  tailSway, leftEar, rightEar, pawTap, powder,
}: DrawingProps) {
  const clip = useId();
  const rim = mode === 'dark' ? ['#add8ed', '#a69aab', '#f6b6aa'] as const : ['#7891ad', '#5e555e', '#ac7b78'] as const;

  const snowRim = mode === 'light' ? ['#827e80', '#867779', '#a78683'] as const : rim;
  const resting = eyes === 'asleep';
  const headPose = useAnimatedStyle(() => {
    const amount = doze.value;
    return {
      transform: [
        { translateX: -2 * unit * amount }, { translateY: 13.5 * unit * amount },
        { rotate: `${-4 * amount}deg` }, { scaleY: 1 - 0.07 * amount },
      ],
    };
  });
  const perchedPose = [
    { translateY: stretch.interpolate({ inputRange: [0, 0.28, 0.55, 1], outputRange: [0, -unit, unit, 0] }) },
    { scaleX: stretch.interpolate({ inputRange: [0, 0.28, 0.55, 1], outputRange: [1, 1.02, 0.98, 1] }) },
    { scaleY: stretch.interpolate({ inputRange: [0, 0.28, 0.55, 1], outputRange: [1, 0.98, 1.02, 1] }) },
  ];
  const tail = degrees(tailSway, -5, 8);
  const body = [{ scaleY: breath.interpolate({ inputRange: [0, 1], outputRange: [1, 1.045] }) }];
  const ears = (outline?: typeof rim) => (
    <>
      <Animated.View style={[layer, { transformOrigin: origin(21, 32), transform: [{ rotate: degrees(leftEar, -12, 12) }] }]}>
        <Layer outline={outline}><Path d={earLeft} /></Layer>
      </Animated.View>
      <Animated.View style={[layer, { transformOrigin: origin(53, 32), transform: [{ rotate: degrees(rightEar, -12, 12) }] }]}>
        <Layer outline={outline}><Path d={earRight} /></Layer>
      </Animated.View>
    </>
  );

  function paint(outline?: typeof rim) {
    return (
      <View style={layer}>
        <Animated.View style={[layer, { transformOrigin: origin(68, 74), transform: [{ rotate: tail }] }]}>
          <Layer outline={outline}><Path d={resting ? sleepingTail : restingTail} /></Layer>
        </Animated.View>
        <Animated.View style={[layer, { transformOrigin: origin(41, 79), transform: perchedPose }]}>
          <Animated.View style={[layer, { transformOrigin: origin(56, 83), transform: body }]}>
            <Layer outline={outline}><Path d={flank} /></Layer>
          </Animated.View>
          <Animated.View style={[layer, {
            opacity: backSnow,
            transformOrigin: origin(64, 60),
            transform: [{ scaleX: backSnowSize.interpolate({ inputRange: [0, 1], outputRange: [0.25, 1] }) }, { scaleY: backSnowSize }],
          }]}>
            <Layer outline={outline && snowRim}><Path fill={outline ? undefined : snow} d={snowBack} /></Layer>
          </Animated.View>
          <Layer outline={outline}>
            <Path d={resting ? tuckedLeft : forelegLeft} />
            <Path d={resting ? tuckedRight : forelegRight} />
          </Layer>
          <Animated.View style={[layer, { transformOrigin: origin(39, 65), transform: [{ rotate: degrees(shake, -4, 4) }] }]}>
            <Reanimated.View style={[layer, { transformOrigin: origin(39, 65) }, headPose]}>
              {ears(outline)}
              <Layer outline={outline}>
                <Path d={head} />
                <Path fill={outline ? undefined : '#d83a43'} d="M16.5 57.5 Q37 67.5 57.5 57.5 L56.6 62.8 Q37 72.6 17.4 62.8Z" />
                <Circle cx={37} cy={68.2} r={3.6} fill={outline ? undefined : '#e3e6ec'} />
                {!outline && (
                  <>
                    <Circle cx={37} cy={69.2} r={0.95} fill="#6b7280" />
                    {([-1, 1] as const).map((side) => {
                      const x = side === -1 ? 25 : 49;
                      const offset = 5.8 * gaze.turn - side * 2 * gaze.turn ** 2;
                      const squash = 1 - Math.max(0, side * gaze.turn) * 0.26;
                      const eyeId = `${clip}-${side}`;
                      return (
                        <G key={side} transform={`translate(${x + offset} 38) scale(${1.07 * squash} 1.07)`}>
                          {eyes === 'smile' || resting ? (
                            <Path d={eyes === 'smile' ? eyesSmile : eyesClosed} fill="none"
                              stroke={snow} strokeWidth={winterCatStroke.expression} strokeLinecap="round" />
                          ) : (
                            <>
                              <Defs>
                                <ClipPath id={eyeId}>
                                  <Path d={eyes === 'yawn' ? droopyEye : eyes === 'bored' ? boredEye : relaxedEye} />
                                </ClipPath>
                              </Defs>
                              <G clipPath={`url(#${eyeId})`}>
                                <Rect x={-7} y={-7} width={14} height={14} fill={snow} />
                                <Ellipse cx={gaze.x} cy={gaze.y} rx={2.4} ry={3.8} fill={fur} />
                              </G>
                            </>
                          )}
                        </G>
                      );
                    })}
                  </>
                )}
              </Layer>
              <Animated.View style={[layer, {
                opacity: headSnow,
                transformOrigin: origin(37, 23),
                transform: [{ scaleX: headSnowSize.interpolate({ inputRange: [0, 1], outputRange: [0.25, 1] }) }, { scaleY: headSnowSize }],
              }]}>
                <Layer outline={outline && snowRim}><Path fill={outline ? undefined : snow} d={snowHead} /></Layer>
              </Animated.View>
            </Reanimated.View>
          </Animated.View>
          {!resting && (
            <>
              <Animated.View style={[layer, {
                transformOrigin: origin(21, 88),
                transform: [
                  { translateX: pawTap.interpolate({ inputRange: [0, 1], outputRange: [0, -2 * unit] }) },
                  { translateY: pawTap.interpolate({ inputRange: [0, 1], outputRange: [0, -3 * unit] }) },
                  { rotate: pawTap.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '8deg'] }) },
                ],
              }]}>
                <Layer outline={outline}><Path transform="translate(21 82)" d={paw} /></Layer>
              </Animated.View>
              <Layer outline={outline}><Path transform="translate(53 82)" d={paw} /></Layer>
            </>
          )}
        </Animated.View>
      </View>
    );
  }

  return (
    <View pointerEvents="none" style={layer}>
      {paint(rim)}
      {paint()}
      <Animated.View style={[layer, {
        opacity: powder.interpolate({ inputRange: [0, 0.12, 0.6, 1], outputRange: [0, 1, 0.8, 0] }),
        transform: [
          { translateY: powder.interpolate({ inputRange: [0, 0.28, 1], outputRange: [0, -7, 9] }) },
          { scaleX: powder.interpolate({ inputRange: [0, 1], outputRange: [0.85, 1.45] }) },
        ],
      }]}>
        <Layer>
          <G fill={snow} stroke={rim[0]} strokeWidth={winterCatStroke.powder}>
            <Circle cx={22} cy={24} r={2.2} /><Circle cx={30} cy={11} r={1.6} />
            <Circle cx={43} cy={17} r={1.9} /><Circle cx={50} cy={23} r={1.4} />
            <Circle cx={56} cy={35} r={2.3} /><Circle cx={70} cy={43} r={1.75} />
            <Circle cx={77} cy={50} r={2.2} /><Circle cx={82} cy={39} r={1.25} />
          </G>
        </Layer>
      </Animated.View>
    </View>
  );
}

const layer = StyleSheet.absoluteFill;
