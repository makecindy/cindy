import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, BackHandler, Pressable, StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { parseCaptchaWebViewMessage } from '@/auth/loginCaptchaMessage';
import {
  isAllowedLoginCaptchaNavigation,
  withLoginCaptchaTheme,
} from '@/auth/loginCaptchaUrl';
import { loginText } from '@/auth/loginMessages';
import { Text } from '@/components/AppText';
import { hasNativeLoginButtons, LoginNativeButton } from '@/components/LoginNativeButton';
import { useTheme } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

const CHALLENGE_TIMEOUT_MS = 120_000;

export function LoginCaptchaWebView({
  url,
  onResult,
}: {
  url: string;
  onResult: (token: string | null) => void;
}) {
  const { colors, mode } = useTheme();
  const login = colors.login;
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onResult(null);
      return true;
    });
    return () => sub.remove();
  }, [onResult]);

  const themedUrl = useMemo(() => withLoginCaptchaTheme(url, mode), [mode, url]);

  useEffect(() => {
    if (failed) return;
    const timeoutTimer = setTimeout(() => {
      setReady(false);
      setFailed(true);
    }, CHALLENGE_TIMEOUT_MS);
    return () => clearTimeout(timeoutTimer);
  }, [failed, generation, themedUrl]);

  const retry = () => {
    setReady(false);
    setFailed(false);
    setGeneration((value) => value + 1);
  };

  return (
    <View
      accessibilityViewIsModal
      style={[
        StyleSheet.absoluteFill,
        {
          alignItems: 'center',
          backgroundColor: login.consentOverlay,
          justifyContent: 'center',
          paddingHorizontal: spacing.lg,
          zIndex: 100,
        },
      ]}
      testID="login.captcha"
    >
      <View
        style={{
          alignItems: 'center',
          backgroundColor: login.panelBg,
          borderColor: login.panelBorder,
          borderRadius: radius.container,
          borderWidth: 1,
          paddingBottom: spacing.md,
          paddingHorizontal: spacing.lg,
          paddingTop: spacing.lg,
          maxWidth: 340,
          width: '100%',
        }}
      >
        <Text
          style={{
            color: login.titleText,
            fontSize: typeScale.body,
            fontWeight: fontWeight.semibold,
            lineHeight: lineHeight.body,
          }}
        >
          {loginText('captchaTitle')}
        </Text>
        {failed ? (
          <View
            style={{
              alignItems: 'center',
              alignSelf: 'stretch',
              height: 220,
              justifyContent: 'center',
            }}
          >
            <Text style={{ color: login.loginError, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, textAlign: 'center' }}>
              {loginText('captchaFailed')}
            </Text>
            {hasNativeLoginButtons ? <LoginNativeButton
              label={loginText('captchaRetry')} onPress={retry} variant="text"
              height={44} fontSize={typeScale.footnote} style={{ marginTop: spacing.md }}
              testID="login.captcha.retry" /> : (
            <Pressable
              accessibilityRole="button"
              onPress={retry}
              style={{
                alignItems: 'center',
                justifyContent: 'center',
                marginTop: spacing.md,
                minHeight: 44,
                minWidth: 44,
              }}
              testID="login.captcha.retry"
            >
              <Text style={{ color: login.linkText, fontSize: typeScale.footnote, lineHeight: lineHeight.caption }}>
                {loginText('captchaRetry')}
              </Text>
            </Pressable>
            )}
          </View>
        ) : (
          <View style={{ alignSelf: 'stretch', height: 220, marginTop: spacing.sm }}>
            <WebView
              key={generation}
              source={{ uri: themedUrl }}
              originWhitelist={['*']}
              setSupportMultipleWindows={false}
              onShouldStartLoadWithRequest={(request) =>
                isAllowedLoginCaptchaNavigation(request, themedUrl)
              }
              onMessage={(event) => {
                const result = parseCaptchaWebViewMessage(event.nativeEvent.data);
                if (!result) return;
                if (result.ok) {
                  onResult(result.token);
                  return;
                }
                setFailed(true);
              }}
              onLoadEnd={() => setReady(true)}
              onError={() => setFailed(true)}
              onHttpError={() => setFailed(true)}
              onContentProcessDidTerminate={() => setFailed(true)}
              onRenderProcessGone={() => setFailed(true)}
              style={{ backgroundColor: 'transparent', flex: 1 }}
            />
            {!ready ? (
              <View
                pointerEvents="none"
                style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}
              >
                <ActivityIndicator color={login.secondaryText} />
              </View>
            ) : null}
          </View>
        )}
        {hasNativeLoginButtons ? <LoginNativeButton
              label={loginText('captchaCancel')} onPress={() => onResult(null)} variant="text"
              height={44} fontSize={typeScale.footnote} style={{ marginTop: spacing.sm }}
              testID="login.captcha.cancel" /> : (
            <Pressable
          accessibilityRole="button"
          onPress={() => onResult(null)}
          style={{
            alignItems: 'center',
            justifyContent: 'center',
            marginTop: spacing.sm,
            minHeight: 44,
            minWidth: 44,
          }}
          testID="login.captcha.cancel"
        >
          <Text style={{ color: login.secondaryText, fontSize: typeScale.footnote, lineHeight: lineHeight.caption }}>
            {loginText('captchaCancel')}
          </Text>
        </Pressable>
            )}
      </View>
    </View>
  );
}
