import { useRef, useState, useSyncExternalStore, type Ref } from 'react';
import { Alert, Platform, Pressable, Share, StyleSheet, View, type ViewProps } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';
import * as Clipboard from 'expo-clipboard';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useTheme } from '@/theme';
import { HtmlBrowserChrome } from './HtmlBrowserChrome';
import type { HtmlBrowserChromeProps } from './HtmlBrowserChrome.types';
import { allowWebsiteNavigation, normalizeBrowserAddress } from './browserAddress';
import type { BrowserInsets } from './htmlBrowserViewport';
import { useHtmlBrowserViewport } from './useHtmlBrowserViewport';

type Navigation = { url: string; loading: boolean; canGoBack: boolean; canGoForward: boolean };
type BrowserViewHandle = {
  open(url: string): Promise<boolean>;
  back(): Promise<void>;
  forward(): Promise<void>;
  reload(): Promise<void>;
};
type NativeProps = ViewProps & {
  ref: Ref<BrowserViewHandle>;
  accountScope: string;
  startAddress: string;
  onNavigation(event: { nativeEvent: Navigation }): void;
  onLoadFailed(): void;
  onRendererGone(): void;
  onUnavailable(): void;
};

const nativeName = 'CindyIsolatedBrowser';
const NativeBrowser = Platform.OS === 'android' && requireOptionalNativeModule(nativeName)
  ? requireNativeViewManager<NativeProps>(nativeName) : null;

export function AndroidStandaloneBrowser({ initialUrl, insets, chrome }: {
  initialUrl: string;
  insets: BrowserInsets;
  chrome: Pick<HtmlBrowserChromeProps, 'top' | 'bottom' | 'left' | 'right' | 'onClose'>;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const owner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner, getMobileAuthOwner);
  const originalOwner = useRef(owner);
  const sameOwner = !!owner.accountKey && !owner.switching && owner.generation === originalOwner.current.generation
    && owner.accountKey === originalOwner.current.accountKey;
  const scope = sameOwner ? bytesToHex(sha256(utf8ToBytes(owner.accountKey))) : '';
  const nativeView = useRef<BrowserViewHandle>(null);
  const { viewRef, measure, viewportStyle } = useHtmlBrowserViewport(insets);
  const [navigation, setNavigation] = useState<Navigation>({ url: initialUrl, loading: true, canGoBack: false, canGoForward: false });
  const [initial, setInitial] = useState(initialUrl);
  const [rendererEpoch, setRendererEpoch] = useState(0);
  const [stuck, setStuck] = useState<'load' | 'renderer' | 'unavailable' | null>(null);
  const unavailable = !NativeBrowser || !scope || stuck === 'unavailable';
  const address = navigation.url;
  const restart = (url: string) => {
    setInitial(url);
    setNavigation({ url, loading: true, canGoBack: false, canGoForward: false });
    setStuck(null);
    setRendererEpoch(epoch => epoch + 1);
  };
  const reload = () => {
    if (unavailable) return;
    if (stuck === 'renderer') restart(address);
    else {
      setStuck(null);
      void nativeView.current?.reload().catch(() => setStuck('load'));
    }
  };
  const visit = (input: string) => {
    if (unavailable) return false;
    const next = normalizeBrowserAddress(input);
    if (!next) {
      Alert.alert(t('files.preview.browserInvalidAddress'));
      return false;
    }
    if (stuck === 'renderer' || !nativeView.current) {
      restart(next);
    } else if (next === address) {
      reload();
    } else {
      setStuck(null);
      void nativeView.current.open(next).then(ok => {
        if (!ok) setStuck('load');
      }, () => setStuck('load'));
    }
    return true;
  };
  if (!sameOwner) return (
    <View style={[styles.fill, { backgroundColor: colors.surface, paddingTop: insets.top, paddingLeft: insets.left }]}>
      <Pressable accessibilityRole="button" onPress={chrome.onClose} style={styles.exit}>
        <Text style={{ color: colors.textPrimary }}>{t('files.preview.done')}</Text>
      </Pressable>
    </View>
  );
  return (
    <View style={[styles.fill, { backgroundColor: colors.surface }]}>
      <View ref={viewRef} onLayout={measure} collapsable={false} style={[styles.fill, viewportStyle]}>
        {!unavailable && NativeBrowser && (
          <NativeBrowser key={rendererEpoch} ref={nativeView} style={styles.fill}
            accountScope={scope} startAddress={initial}
            onNavigation={({ nativeEvent }) => {
              if (allowWebsiteNavigation(nativeEvent.url)) setNavigation(nativeEvent);
            }}
            onLoadFailed={() => setStuck('load')}
            onRendererGone={() => setStuck('renderer')}
            onUnavailable={() => setStuck('unavailable')}
          />
        )}
        {(unavailable || stuck) && (
          <View style={[styles.center, { backgroundColor: colors.surface }]}>
            <Text accessibilityRole="alert" style={{ color: colors.errorText }}>
              {unavailable ? t('files.preview.browserIsolatedUnavailable') : t('files.preview.browserWebsiteFailed')}
            </Text>
          </View>
        )}
      </View>
      <HtmlBrowserChrome {...chrome} website title={address} path={address} address={address} source={false}
        busy={false} loading={!unavailable && !stuck && navigation.loading} canGoBack
        canGoForward={!unavailable && !stuck && navigation.canGoForward} onNavigate={visit} onReload={reload}
        onBack={() => {
          if (unavailable || stuck === 'renderer' || !navigation.canGoBack) chrome.onClose();
          else void nativeView.current?.back().catch(() => setStuck('load'));
        }}
        onForward={() => {
          if (!unavailable && !stuck) void nativeView.current?.forward().catch(() => setStuck('load'));
        }}
        onCopyPath={() => { void Clipboard.setStringAsync(address).catch(() => {}); }}
        onShare={() => { void Share.share({ message: address }).catch(() => {}); }}
        onAddToTask={() => {}}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  exit: { minHeight: 44, minWidth: 44, alignSelf: 'flex-start', justifyContent: 'center' },
  center: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center' },
});
