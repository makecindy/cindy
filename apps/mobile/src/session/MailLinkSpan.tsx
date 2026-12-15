import { useContext, useEffect, useRef } from 'react';
import { Linking, type StyleProp, type TextStyle } from 'react-native';
import { Text } from '@/components/AppText';
import { useNavigation, useRouter } from 'expo-router';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { getRemoteResource } from '@/device-link/remoteResources';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { ChatFilePathContext, MarkdownLinkActivationContext } from './chatFilePathContext';
import { BotGroupLinkLongPressContext } from './botGroupMessageGestureContext';

export function MailLinkSpan({ url, children, style, SpanText }: {
  url: string; children: string; style: StyleProp<TextStyle>; SpanText: typeof Text;
}) {
  const open = useOpenMailLink(url);
  const onGroupLinkLongPress = useContext(BotGroupLinkLongPressContext);
  return (
    <SpanText
      onPress={(event) => {
        event?.stopPropagation?.();
        open();
      }}
      onLongPress={onGroupLinkLongPress ? (event) => {
        event.stopPropagation();
        onGroupLinkLongPress(url);
      } : undefined}
      style={style}
    >
      {children}
    </SpanText>
  );
}

export function useOpenMailLink(url: string): () => void {
  const context = useContext(ChatFilePathContext);
  const activation = useContext(MarkdownLinkActivationContext);
  const { invoke } = useDeviceLinkActions();
  const router = useRouter();
  const navigation = useNavigation();
  const busy = useRef(false);
  const current = useRef(context); current.current = context;
  useEffect(() => () => { current.current = null; }, []);
  const open = async () => {
    if (activation ? !activation.active || activation.pendingMail.has(url) : busy.current) return;
    if (activation) activation.pendingMail.add(url);
    else busy.current = true;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    const release = () => {
      if (!active) return;
      active = false;
      unsubscribe?.();
      if (activation) activation.pendingMail.delete(url);
      else busy.current = false;
    };
    const owner = getMobileAuthOwner(), source = context;
    try {
      if (source && url.startsWith('https://')) {
        if (!navigation.isFocused()) return;
        unsubscribe = navigation.addListener('blur', release);
        let supported = false;
        try {
          const resource = await getRemoteResource(invoke, { deviceId: source.deviceId, deviceName: source.deviceId },
            { collectionId: 'mail-messages', kind: 'message', id: JSON.stringify([source.sessionId, url, false]) }, undefined, ['mail-message']);
          supported = (resource.blocks?.[0]?.data as { supported?: unknown })?.supported === true;
        } catch { }
        if (!active || !navigation.isFocused()) return;
        if (!(activation ? activation.active : current.current === source) || !isMobileAuthOwnerCurrent(owner)) return;
        if (supported) {
          router.push({ pathname: '/mail-preview', params: { deviceId: source.deviceId, sessionId: source.sessionId, url } });
          return;
        }
      }
      await Linking.openURL(url);
    } finally {
      release();
    }
  };
  return () => { void open().catch(() => undefined); };
}
