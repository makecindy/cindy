import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import {
  sendAutoDiagnosticsSnapshot,
  setAutoDiagnosticsEnabled,
  uploadStructuredDiagnosticRecord,
  useAutoDiagnosticsState,
} from '@/debug/mobileStructuredDiagnostics';
import type { DiagnosticActionResult } from '@/debug/structuredDiagnostics';
import { formatPresentationTime, formatShortDateTime } from '@/i18n/dateFormatters';
import {
  ActionInfoRow,
  SettingsGroup,
  SettingsSwitchRow,
  useSettingsRowStyles,
} from '@/session/SettingsGroupRows';
import {
  describeDiagnosticActionResult,
  formatAutoDiagnosticsStatus,
  formatDiagnosticsTime,
} from './autoDiagnosticsStatus';

type BusyAction = 'toggle' | 'snapshot' | 'upload';

export function AutoDiagnosticsGroup() {
  const { t, i18n } = useTranslation();
  const rowStyles = useSettingsRowStyles();
  const state = useAutoDiagnosticsState();
  const [busy, setBusy] = useState<BusyAction | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const lock = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(async (action: BusyAction, task: () => Promise<string>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(action);
    setMessage(null);
    try {
      const next = await task();
      if (mounted.current) setMessage(next);
    } catch {
      if (mounted.current) setMessage(t('settings.autoDiagnostics.result.failed'));
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(null);
    }
  }, [t]);

  const describe = useCallback(async (result: DiagnosticActionResult) => {
    let copied = false;
    if (result.kind === 'uploaded' && result.uploadCode) {
      try {
        await Clipboard.setStringAsync(result.uploadCode);
        copied = true;
      } catch {
        copied = false;
      }
    }
    return describeDiagnosticActionResult(result, t, copied);
  }, [t]);

  const toggle = useCallback((value: boolean) => {
    void run('toggle', async () => {
      const saved = await setAutoDiagnosticsEnabled(value);
      if (!saved) return t('settings.autoDiagnostics.saveFailed');
      return t(value ? 'settings.autoDiagnostics.enabledFeedback' : 'settings.autoDiagnostics.disabledFeedback');
    });
  }, [run, t]);

  const sendSnapshot = useCallback(() => {
    void run('snapshot', async () => describe(await sendAutoDiagnosticsSnapshot()));
  }, [describe, run]);

  const uploadRecord = useCallback(() => {
    void run('upload', async () => describe(await uploadStructuredDiagnosticRecord()));
  }, [describe, run]);

  const language = i18n.language;
  const statusLine = formatAutoDiagnosticsStatus(state, t, (timestamp) => formatDiagnosticsTime(
    timestamp,
    language,
    Date.now(),
    { time: formatPresentationTime, dateTime: formatShortDateTime },
  ));
  const footer = state.configured
    ? t('settings.autoDiagnostics.footer')
    : t('settings.autoDiagnostics.unconfigured');

  return (
    <SettingsGroup
      footer={footer}
      footerTestID="settings.autoDiagnostics.footer"
      messages={[message ? { text: message, testID: 'settings.autoDiagnostics.message' } : null]}
      testID="settings.autoDiagnostics"
      title={t('settings.autoDiagnostics.sectionTitle')}
    >
      <SettingsSwitchRow
        accessibilityLabel={t('settings.autoDiagnostics.toggle')}
        disabled={!state.ready || !state.configured || busy !== null}
        key="auto-diagnostics-toggle"
        label={t('settings.autoDiagnostics.toggle')}
        onValueChange={toggle}
        switchTestID="settings.autoDiagnostics.toggle"
        testID="settings.autoDiagnostics.toggleRow"
        value={state.enabled}
      />
      {state.enabled ? (
        <View key="auto-diagnostics-status" style={rowStyles.row}>
          <Text
            accessibilityLiveRegion="polite"
            numberOfLines={1}
            style={rowStyles.rowDetail}
            testID="settings.autoDiagnostics.status"
          >
            {statusLine}
          </Text>
        </View>
      ) : null}
      {state.enabled ? (
        <ActionInfoRow
          accessibilityLabel={t('settings.autoDiagnostics.snapshot')}
          chevron={false}
          disabled={busy !== null}
          key="auto-diagnostics-snapshot"
          label={t('settings.autoDiagnostics.snapshot')}
          onPress={sendSnapshot}
          testID="settings.autoDiagnostics.snapshot"
          value={busy === 'snapshot' ? t('settings.autoDiagnostics.sending') : ''}
        />
      ) : null}
      <ActionInfoRow
        accessibilityLabel={t('settings.autoDiagnostics.upload')}
        chevron={false}
        disabled={!state.configured || busy !== null}
        key="auto-diagnostics-upload"
        label={t('settings.autoDiagnostics.upload')}
        onPress={uploadRecord}
        testID="settings.autoDiagnostics.upload"
        value={busy === 'upload' ? t('settings.autoDiagnostics.sending') : ''}
      />
    </SettingsGroup>
  );
}
