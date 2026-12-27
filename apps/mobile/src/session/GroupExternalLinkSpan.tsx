import { useEffect, useRef, type ComponentProps } from 'react';
import { Linking, type GestureResponderEvent } from 'react-native';
import { Text } from '@/components/AppText';

export function GroupExternalLinkSpan({ url, style, SpanText = Text, stopPropagation = false, onLongPress, children }: {
  url: string; style?: ComponentProps<typeof Text>['style']; SpanText?: typeof Text; stopPropagation?: boolean;
  onLongPress?: ComponentProps<typeof Text>['onLongPress']; children: string;
}) {
  const open = useOpenExternalLink(url);
  const onPress = stopPropagation
    ? (event: GestureResponderEvent) => { event.stopPropagation(); open(); }
    : open;
  return <SpanText style={style} onPress={onPress} onLongPress={onLongPress}>{children}</SpanText>;
}

export function useOpenExternalLink(url: string): () => void {
  const busy = useRef(false);
  useEffect(() => () => { busy.current = false; }, []);
  return () => {
    if (busy.current) return;
    busy.current = true;
    void Linking.openURL(url).catch(() => undefined).finally(() => { busy.current = false; });
  };
}
