import { useState } from 'react';
import { Image } from 'expo-image';
import { StyleSheet, View } from 'react-native';
import Svg, { G, Path } from 'react-native-svg';
import type { GiftCardFaceStyle } from '@cindy/maker-shared/gift-card';
import {
  GIFT_CARD_VIEW_BOX,
  bundledGiftCardAmountLayout,
  giftCardAmountArtForLayout,
  giftCardAmountLabel,
  type GiftCardAmountLayout,
} from '@cindy/maker-shared/gift-card-amount';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { radius } from '@/theme/tokens';

const BUNDLED_FACES: Record<string, number> = {
  cindy: require('../../assets/gift-cards/cindy.webp'),
  cat: require('../../assets/gift-cards/cat.webp'),
  bell: require('../../assets/gift-cards/bell.webp'),
  leap: require('../../assets/gift-cards/leap.webp'),
};
const DEFAULT_FACE = 'cindy';

function bundledFace(faceCode: string): { image: number; layout: GiftCardAmountLayout } {
  const code = Object.hasOwn(BUNDLED_FACES, faceCode) ? faceCode : DEFAULT_FACE;
  return { image: BUNDLED_FACES[code], layout: bundledGiftCardAmountLayout(code)! };
}

function serverFace(faceCode: string, face: GiftCardFaceStyle | null | undefined) {
  return face && face.code === faceCode ? face : null;
}

export function giftCardFaceShowsAmount(
  faceCode: string,
  amount: string,
  currency: string,
  face?: GiftCardFaceStyle | null,
): boolean {
  const label = giftCardAmountLabel(amount, currency);
  const layout = serverFace(faceCode, face)?.amount ?? bundledFace(faceCode).layout;
  return Boolean(label && giftCardAmountArtForLayout(layout, label));
}

export function GiftCardFace({ faceCode, face, amount, currency, label, testID }: {
  faceCode: string;
  face?: GiftCardFaceStyle | null;
  amount?: string;
  currency?: string;
  label: string;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const remote = serverFace(faceCode, face);
  const [image, setImage] = useState<{ url: string; state: 'loaded' | 'failed' } | null>(null);
  const remoteState = remote ? (image?.url === remote.imageUrl ? image.state : 'loading') : 'failed';
  const fallback = bundledFace(faceCode);
  const showFallback =
    remoteState === 'failed' || (remoteState === 'loading' && Object.hasOwn(BUNDLED_FACES, faceCode));
  const layout = remoteState === 'loaded' ? remote!.amount : showFallback ? fallback.layout : null;
  const amountLabel = amount && currency ? giftCardAmountLabel(amount, currency) : null;
  const art = amountLabel && layout ? giftCardAmountArtForLayout(layout, amountLabel) : null;
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
      style={[styles.card, !showFallback && remoteState !== 'loaded' && styles.loading]}
      testID={testID}
    >
      {showFallback ? <Image source={fallback.image} contentFit="cover" style={StyleSheet.absoluteFill} /> : null}
      {remote && remoteState !== 'failed' ? (
        <Image
          source={{ uri: remote.imageUrl }}
          contentFit="cover"
          style={[StyleSheet.absoluteFill, remoteState !== 'loaded' && styles.hidden]}
          onLoad={() => setImage({ url: remote.imageUrl, state: 'loaded' })}
          onError={() => setImage({ url: remote.imageUrl, state: 'failed' })}
          testID={testID ? `${testID}.remote` : undefined}
        />
      ) : null}
      {art ? (
        <Svg viewBox={GIFT_CARD_VIEW_BOX} style={StyleSheet.absoluteFill} testID={testID ? `${testID}.amount` : undefined}>
          <G transform={art.transform} fill={art.fill}>
            {art.glyphs.map((glyph, index) => <Path key={index} d={glyph.d} transform={`translate(${glyph.x} 0)`} />)}
          </G>
        </Svg>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  card: { width: '100%', maxWidth: 420, alignSelf: 'center', aspectRatio: 1200 / 757, borderRadius: radius.container, borderWidth: 1, borderColor: colors.border, overflow: 'hidden' },
  loading: { backgroundColor: colors.surfaceChip },
  hidden: { opacity: 0 },
});
