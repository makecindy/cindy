import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { IMPORT_SOURCE_NAMES } from '@cindy/maker-shared/import-source-marks';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { fontWeight, lineHeight, spacing, typeScale, useThemedStyles, type ThemeColors } from '@/theme';

interface Project { id: string; name: string }
interface Session { id: string; source: 'claude' | 'codex'; title: string; updatedAt: number }
interface Preview {
  kind: 'preview';
  id: string;
  revision: string;
  messages: { role: 'user' | 'assistant'; text: string }[];
  changed: boolean;
  sessionId: string | null;
}
type Page = { kind: 'projects'; projects: Project[] }
  | { kind: 'terminal'; sessions: Session[]; name: string; total: number }
  | (Preview & { session: Session });

export function TerminalRelay({ scope, get, onContinue, onOpen, onBack }: {
  scope: string;
  get(id: string): Promise<unknown>;
  onContinue(id: string, revision: string): Promise<void>;
  onOpen(sessionId: string): void;
  onBack(): void;
}) {
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const tr = (key: string) => t(`devices.sessionImport.${key}`);
  const storageKey = 'cindy.terminalRelay.v1.' + scope;
  const [project, setProject] = useState<string | null>();
  const [page, setPage] = useState<Page>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const serial = useRef(0);

  async function run(work: (current: () => boolean) => Promise<void>) {
    const operation = ++serial.current;
    const current = () => operation === serial.current;
    setBusy(true);
    setFailed(false);
    setConfirming(false);
    try {
      await work(current);
    } catch {
      if (current()) { setFailed(true); setPage(undefined); }
    } finally {
      if (current()) setBusy(false);
    }
  }

  function load(choice?: string | null) {
    void run(async current => {
      const id = choice === undefined ? await AsyncStorage.getItem(storageKey) : choice;
      if (!current()) return;
      if (choice !== undefined) {
        if (choice) await AsyncStorage.setItem(storageKey, choice);
        else await AsyncStorage.removeItem(storageKey);
      }
      if (!current()) return;
      setProject(id);
      const data = await get(id ? 'terminal:list:' + id : 'terminal:projects') as Page;
      if (data.kind !== (id ? 'terminal' : 'projects')) throw Error('Invalid terminal list');
      if (current()) setPage(data);
    });
  }

  useEffect(() => {
    load();
    return () => { serial.current++; };
  }, [storageKey]);

  function preview(session: Session) {
    void run(async current => {
      const data = await get('terminal:preview:' + session.id) as Preview;
      if (data.kind !== 'preview' || data.id !== session.id) throw Error('Invalid terminal preview');
      if (current()) setPage({ ...data, session });
    });
  }

  const back = () => {
    if (page?.kind === 'preview') load();
    else onBack();
  };
  const label = (session: Session) => [
    IMPORT_SOURCE_NAMES[session.source], new Date(session.updatedAt).toLocaleString(i18n.language),
  ].join(' · ');

  return <>
    <View style={styles.bar}>
      <MainWindowActionButton action={{ label: tr('relayBack'), onPress: back, disabled: busy }} />
      <MainWindowActionButton action={{ label: tr('rescan'), onPress: () => load(), busy, disabled: busy }} />
    </View>
    {failed ? <Text accessibilityRole="alert" style={styles.warning}>{tr('relayFailed')}</Text> : null}
    {project && page?.kind !== 'preview' ? <View style={styles.bar}>
      <Text style={styles.title} numberOfLines={2}>{page?.kind === 'terminal' ? page.name : ''}</Text>
      <MainWindowActionButton action={{ label: tr('relayDisconnect'), disabled: busy, onPress: () => load(null), testID: 'relay.unlink' }} />
    </View> : null}
    {page?.kind === 'projects' ? <>
      <Text style={styles.note}>{tr('relayChoose')}</Text>
      {page.projects.length === 0 ? <Text style={styles.note}>{tr('noMatch')}</Text> : null}
      {page.projects.map(p => <Pressable accessibilityRole="button" key={p.id} disabled={busy} onPress={() => load(p.id)} style={styles.row} testID={`relay.project.${p.id}`}>
        <Text style={styles.title}>{p.name}</Text>
      </Pressable>)}
    </> : null}
    {page?.kind === 'terminal' ? <>
      {page.total > page.sessions.length ? <Text style={styles.note}>{tr('relayLimit')}</Text> : null}
      {!page.total ? <Text style={styles.note}>{tr('noMatch')}</Text> : null}
      {page.sessions.map(item => <Pressable accessibilityRole="button" key={item.id} disabled={busy} onPress={() => preview(item)} style={styles.row} testID={`relay.session.${item.id}`}>
        <Text style={styles.title} numberOfLines={2}>{item.title}</Text>
        <Text style={styles.note}>{label(item)}</Text>
      </Pressable>)}
    </> : null}
    {page?.kind === 'preview' ? <>
      <Text style={styles.title}>{page.session.title}</Text>
      <Text style={styles.note}>{label(page.session)}</Text>
      {page.changed ? <Text style={styles.warning}>{tr('relayChanged')}</Text> : null}
      {page.sessionId ? <MainWindowActionButton action={{ label: tr('relayOpen'), onPress: () => onOpen(page.sessionId!), disabled: busy, testID: 'relay.open' }} /> : null}
      <Text style={styles.note}>{tr('relayRecent')}</Text>
      {page.messages.map((message, index) => <View key={index} style={styles.row}>
        <Text style={styles.note}>{message.role === 'user' ? tr('relayYou') : IMPORT_SOURCE_NAMES[page.session.source]}</Text>
        <Text style={styles.body}>{message.text}</Text>
      </View>)}
      {!page.messages.length ? <Text style={styles.note}>{tr('noMatch')}</Text> : null}
      {(!page.sessionId || page.changed) && page.messages.length > 0 ? <>
        {confirming ? <Text accessibilityRole="alert" style={styles.warning}>{tr('relayWarning')}</Text> : null}
        <MainWindowActionButton action={{
          label: tr(confirming ? 'relayConfirm' : 'relayContinue'), tone: 'primary', busy, disabled: busy, testID: 'relay.continue',
          onPress: () => {
            if (!confirming) setConfirming(true);
            else void run(() => onContinue(page.id, page.revision));
          },
        }} />
      </> : null}
    </> : null}
  </>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  bar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  row: { minHeight: 48, gap: spacing.xs, paddingVertical: spacing.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  title: { flexShrink: 1, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.semibold, color: colors.textPrimary },
  body: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, color: colors.textPrimary },
  note: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  warning: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium, color: colors.textPrimary },
});
