import { useId, type ReactNode } from 'react';
import { Animated, StyleSheet } from 'react-native';
import Svg, { Circle, ClipPath, Defs, Ellipse, G, Path, Rect } from 'react-native-svg';

export const winterCatSize = { width: 52, height: 44 };
const fur = '#1c1b21';
const snow = '#fbf9f4';
const earLeft = 'M12.4 34 C12 23 12.7 13.5 14.4 7.6 Q15.4 4.6 17.4 6.9 C20.6 11.4 24.2 17 27.8 23 L13 26Z';
const earRight = 'M61.6 34 C62 23 61.3 13.5 59.6 7.6 Q58.6 4.6 56.6 6.9 C53.4 11.4 49.8 17 46.2 23 L61 26Z';
const head = 'M12 41 C11.6 31 12.2 25.6 14.2 23.4 C20 21.6 29 21 37 21 C45 21 54 21.6 59.8 23.4 C61.8 25.6 62.4 31 62 41 C61.6 54.5 56 64.5 37 64.5 C18 64.5 12.4 54.5 12 41Z';
const back = 'M14 72 C14 58 26 50 44 50 C64 50 80 56 80 71 C80 81 74 86 64 86 L26 86 C18 86 14 81 14 72Z';
const tail = 'M67 63 C80 62 90 70 90 82 C90 95 81 104 69 105 C60 106 53 102 52 97 C51 93 54 90 58 91 C65 94 72 93 76 88 C80 82 77 75 69 75 C64 74 63 66 67 63Z';
const leftPaw = 'M16 76 C19 72 26 73 30 76 C34 79 39 79 39 82 C38 85 32 86 25 85 C18 85 13 83 16 76Z';
const rightPaw = 'M60 76 C56 73 50 74 46 77 C42 79 39 79 39 82 C39 85 46 86 53 85 C60 85 63 83 60 76Z';

type DrawingProps = {
  mode: 'light' | 'dark';
  eyes: 'open' | 'asleep' | 'smile' | 'yawn';
  gaze: { x: number; y: number };
  doze: Animated.Value;
  headSnow: Animated.Value;
  backSnow: Animated.Value;
  shake: Animated.Value;
  stretch: Animated.Value;
  leftEar: Animated.Value;
  rightEar: Animated.Value;
  paw: Animated.Value;
  powder: Animated.Value;
};

function Layer({ children }: { children: ReactNode }) {
  return <Svg {...winterCatSize} style={styles.layer} viewBox="0 0 93 90">{children}</Svg>;
}

export function ChatWinterCatArt({
  mode, eyes, gaze, doze, headSnow, backSnow, shake, stretch, leftEar, rightEar, paw, powder,
}: DrawingProps) {
  const clip = useId();
  const rim = mode === 'dark' ? '#869bb9' : '#7b879e';
  const outline = { fill: fur, stroke: rim, strokeWidth: 1.6, strokeLinejoin: 'round' as const };

  return (
    <Animated.View
      pointerEvents="none"
      style={[styles.layer, { transform: [{ scaleY: stretch.interpolate({ inputRange: [0, 1], outputRange: [1, 1.12] }) }] }]}
    >
      <Layer>
        <G transform="translate(38 20) scale(.55 .58)"><Path d={tail} {...outline} /></G>
        <Path d={back} {...outline} />
      </Layer>
      <Animated.View style={[styles.layer, { opacity: backSnow }]}>
        <Layer>
          <Path fill={snow} d="M54 52 Q54 48 59 48 C62 44 68 46 69 49 Q74 48 75 54 C80 56 79 62 76 62 C70 57 65 55 58 55 Q54 55 54 52Z" />
        </Layer>
      </Animated.View>
      <Animated.View style={[styles.layer, {
        transform: [
          { translateY: doze.interpolate({ inputRange: [0, 1], outputRange: [0, 5] }) },
          { translateX: shake },
          { rotate: shake.interpolate({ inputRange: [-2, 2], outputRange: ['-6deg', '6deg'] }) },
        ],
      }]}>
        <Animated.View style={[styles.layer, { transform: [{ translateX: leftEar }] }]}>
          <Layer><Path d={earLeft} {...outline} /></Layer>
        </Animated.View>
        <Animated.View style={[styles.layer, { transform: [{ translateX: rightEar }] }]}>
          <Layer><Path d={earRight} {...outline} /></Layer>
        </Animated.View>
        <Layer>
          <Path d={head} {...outline} />
          <Path fill="#d83a43" d="M16.5 57.5 Q37 67.5 57.5 57.5 L56.6 62.8 Q37 72.6 17.4 62.8Z" />
          <Circle cx={37} cy={68.2} r={3.6} fill="#e3e6ec" />
          <Circle cx={37} cy={69.2} r={0.95} fill="#6b7280" />
          {eyes === 'yawn' && <Ellipse cx={37} cy={51} rx={4.4} ry={5.8} fill="#84515b" />}
          {[25, 49].map((x) => (
            <G key={x} transform={`translate(${x} 38)`}>
              {eyes === 'open' ? (
                <>
                  <Defs>
                    <ClipPath id={`${clip}-${x}`}><Path d="M-6 -1.5 Q0 -7 6 -1.5 Q5 4 0 4.5 Q-5 4 -6 -1.5Z" /></ClipPath>
                  </Defs>
                  <G clipPath={`url(#${clip}-${x})`}>
                    <Rect x={-7} y={-7} width={14} height={14} fill={snow} />
                    <Ellipse cx={gaze.x} cy={gaze.y} rx={2.4} ry={3.8} fill={fur} />
                  </G>
                </>
              ) : (
                <Path d={eyes === 'smile' ? 'M-5.7 1.3 Q0 -2.8 5.7 1.3' : 'M-5.8 -0.8 Q0 4.1 5.8 -0.8'}
                  fill="none" stroke={snow} strokeWidth={1.45} strokeLinecap="round" />
              )}
            </G>
          ))}
        </Layer>
        <Animated.View style={[styles.layer, { opacity: headSnow }]}>
          <Layer>
            <Path fill={snow} d="M22 22 C22 19 24 17 27 17 Q30 12 35 14 C39 10 45 12 46 16 Q52 16 52 21 C52 24 48 23 44 23 Q38 25 32 23 C27 23 22 25 22 22Z" />
          </Layer>
        </Animated.View>
      </Animated.View>
      <Animated.View style={[styles.layer, { transform: [{ translateY: paw }] }]}>
        <Layer><Path d={leftPaw} {...outline} /></Layer>
      </Animated.View>
      <Layer><Path d={rightPaw} {...outline} /></Layer>
      <Animated.View style={[styles.layer, {
        opacity: powder.interpolate({ inputRange: [0, 0.12, 0.6, 1], outputRange: [0, 1, 0.8, 0] }),
        transform: [
          { translateY: powder.interpolate({ inputRange: [0, 0.28, 1], outputRange: [0, -7, 9] }) },
          { scaleX: powder.interpolate({ inputRange: [0, 1], outputRange: [0.85, 1.45] }) },
        ],
      }]}>
        <Layer>
          <G fill={snow} stroke={rim} strokeWidth={0.55}>
            <Circle cx={22} cy={24} r={2.2} /><Circle cx={30} cy={11} r={1.6} />
            <Circle cx={43} cy={17} r={1.9} /><Circle cx={50} cy={23} r={1.4} />
            <Circle cx={56} cy={35} r={2.3} /><Circle cx={70} cy={43} r={1.75} />
            <Circle cx={77} cy={50} r={2.2} /><Circle cx={82} cy={39} r={1.25} />
          </G>
        </Layer>
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({ layer: StyleSheet.absoluteFillObject });
