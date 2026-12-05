import { useEffect, useRef, type ReactNode } from 'react';
import { AccessibilityInfo, ActivityIndicator, Animated, Pressable, StyleSheet, Switch, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  Bell,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleSlash,
  CircleX,
  Copy,
  ExternalLink,
  FileText,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Settings,
  type LucideIcon,
} from 'lucide-react-native';
import { Text } from '@/components/AppText';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';

/**
 * Generic structure hints a desktop host sends to phones that ask for `plugin-card-structured`
 * (see the desktop card projection). Plugins mark their own status, a segmented progress bar, a
 * callout and the expanded details region; the phone draws them with native parts. Nothing here
 * knows which plugin sent the card.
 */
const STATUSES = ['running', 'queued', 'success', 'failure', 'waiting', 'cancelled', 'skipped'] as const;
export type StructuredStatus = (typeof STATUSES)[number];
const ICON_NAMES = ['settings', 'copy', 'rotate-ccw', 'refresh-cw', 'bell', 'file-text', 'external-link'] as const;
export type StructuredIcon = (typeof ICON_NAMES)[number];
/** Resolved when drawn, so importing this module never reads icons a caller did not draw. */
function iconComponent(name: StructuredIcon): LucideIcon {
  switch (name) {
    case 'settings': return Settings;
    case 'copy': return Copy;
    case 'rotate-ccw': return RotateCcw;
    case 'refresh-cw': return RefreshCw;
    case 'bell': return Bell;
    case 'file-text': return FileText;
    case 'external-link': return ExternalLink;
  }
}

export interface StructuredRow {
  status?: StructuredStatus;
  lines: string[];
  end?: string;
  level: 1 | 2;
  action?: string;
  open?: boolean;
}
export type StructuredBlock = { row: StructuredRow } | { text: string } | { action: string };
export interface StructuredParts {
  status?: StructuredStatus;
  progress?: { segments: StructuredStatus[]; lines: string[]; end?: string };
  callout?: string[];
  details?: StructuredBlock[];
}
/** What the structured layout reads from a card action (the full action type has more). */
export interface StructuredAction {
  id: string;
  label: string;
  url?: string;
  disabled: boolean;
  primary?: boolean;
  selected?: boolean;
  toggle?: { on: boolean; title: string; hint?: string };
  displayParts?: string[];
  clearAction?: { id: string; label: string; selected: boolean };
  icon?: StructuredIcon;
  iconOnly?: boolean;
  disclosure?: 'open' | 'closed';
  zone?: 'details';
  modelSelect?: boolean;
}

const MAX_TEXT = 500;
const MAX_BLOCKS = 80;
const MAX_SEGMENTS = 60;
const MAX_PROGRESS_LINES = 4;

function isStatus(value: unknown): value is StructuredStatus {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value);
}
function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT;
}
function isTextList(value: unknown, max: number): value is string[] {
  return Array.isArray(value) && value.length <= max && value.every(isText);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isActionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_:-]{1,128}$/.test(value);
}
function parseRow(value: unknown): StructuredRow | undefined {
  if (!isRecord(value)) return undefined;
  const { status, lines, end, level, action, open } = value;
  if (!isTextList(lines, 4) || !lines.length || (level !== 1 && level !== 2)
    || (status !== undefined && !isStatus(status)) || (end !== undefined && !isText(end))
    || (action !== undefined && !isActionId(action)) || (open !== undefined && typeof open !== 'boolean')) return undefined;
  return {
    ...(status !== undefined ? { status } : {}),
    lines,
    ...(end !== undefined ? { end } : {}),
    level,
    ...(action !== undefined ? { action } : {}),
    ...(open !== undefined ? { open } : {}),
  };
}

/** Validates the host's structure hints; anything malformed is dropped, never guessed. */
export function parseStructuredParts(value: unknown): StructuredParts | undefined {
  if (!isRecord(value)) return undefined;
  const { status, progress, callout, details } = value;
  const parts: StructuredParts = {};
  if (status !== undefined) {
    if (!isStatus(status)) return undefined;
    parts.status = status;
  }
  if (progress !== undefined) {
    if (!isRecord(progress)) return undefined;
    const { segments, lines, end } = progress;
    if (!Array.isArray(segments) || !segments.length || segments.length > MAX_SEGMENTS || !segments.every(isStatus)
      || !isTextList(lines, MAX_PROGRESS_LINES) || (end !== undefined && !isText(end))) return undefined;
    parts.progress = { segments, lines, ...(end !== undefined ? { end } : {}) };
  }
  if (callout !== undefined) {
    if (!isTextList(callout, 6) || !callout.length) return undefined;
    parts.callout = callout;
  }
  if (details !== undefined) {
    if (!Array.isArray(details) || !details.length || details.length > MAX_BLOCKS) return undefined;
    const blocks: StructuredBlock[] = [];
    for (const block of details) {
      if (!isRecord(block) || ['row', 'text', 'action'].filter(key => key in block).length !== 1) return undefined;
      if ('row' in block) {
        const row = parseRow(block.row);
        if (!row) return undefined;
        blocks.push({ row });
      } else if (isText(block.text)) {
        blocks.push({ text: block.text });
      } else if (isActionId(block.action)) {
        blocks.push({ action: block.action });
      } else {
        return undefined;
      }
    }
    parts.details = blocks;
  }
  return Object.keys(parts).length ? parts : undefined;
}

/** The structured-card hints of one action; unknown values are dropped. */
export function parseStructuredActionHints(item: Record<string, unknown>): Pick<StructuredAction, 'icon' | 'iconOnly' | 'disclosure' | 'zone' | 'modelSelect'> {
  const icon = typeof item.icon === 'string' && (ICON_NAMES as readonly string[]).includes(item.icon) ? (item.icon as StructuredIcon) : undefined;
  return {
    ...(icon ? { icon } : {}),
    ...(icon && item.iconOnly === true ? { iconOnly: true } : {}),
    ...(item.disclosure === 'open' || item.disclosure === 'closed' ? { disclosure: item.disclosure } : {}),
    ...(item.zone === 'details' ? { zone: 'details' as const } : {}),
    ...(item.modelSelect === true ? { modelSelect: true } : {}),
  };
}

type Unit<A extends StructuredAction> =
  | { kind: 'row'; row: StructuredRow; children: StructuredRow[] }
  | { kind: 'text'; text: string }
  | { kind: 'inline'; text: string; action: A }
  | { kind: 'buttons'; actions: A[] }
  | { kind: 'segment'; label?: string; actions: A[]; accessory?: A }
  | { kind: 'toggle'; action: A; accessory?: A }
  | { kind: 'picker'; label?: string; action: A; accessory?: A };

function idGroup(id: string): string {
  const at = id.lastIndexOf(':');
  return at > 0 ? id.slice(0, at) : id;
}

/** Splits one run of controls into switches, pickers, segmented choices and plain buttons. */
function controlUnits<A extends StructuredAction>(actions: A[]): Unit<A>[] {
  const units: Unit<A>[] = [];
  let buttons: A[] = [];
  const flush = () => {
    if (buttons.length) units.push({ kind: 'buttons', actions: buttons });
    buttons = [];
  };
  // An icon-only control right after a setting (e.g. its reset) stays in that setting's row.
  const accessory = (at: number): A | undefined => actions[at]?.iconOnly && !actions[at].toggle ? actions[at] : undefined;
  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i];
    if (action.toggle || action.modelSelect) {
      flush();
      const extra = accessory(i + 1);
      units.push(action.toggle ? { kind: 'toggle', action, accessory: extra } : { kind: 'picker', action, accessory: extra });
      if (extra) i += 1;
      continue;
    }
    // Neighbouring choices from one group with one of them selected read as a segmented control.
    let j = i;
    while (j + 1 < actions.length && !actions[j + 1].toggle && !actions[j + 1].modelSelect
      && idGroup(actions[j + 1].id) === idGroup(action.id)) j += 1;
    const run = actions.slice(i, j + 1);
    if (run.length > 1 && run.some(choice => choice.selected)) {
      flush();
      const extra = accessory(j + 1);
      units.push({ kind: 'segment', actions: run, accessory: extra });
      i = extra ? j + 1 : j;
      continue;
    }
    buttons.push(action);
  }
  flush();
  return units;
}

/** The details region in document order, with text joined to the control it introduces. */
function detailUnits<A extends StructuredAction>(blocks: StructuredBlock[], byId: Map<string, A>): Unit<A>[] {
  const units: Unit<A>[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if ('row' in block) {
      const last = units[units.length - 1];
      if (block.row.level === 2 && last?.kind === 'row') last.children.push(block.row);
      else units.push({ kind: 'row', row: block.row, children: [] });
      continue;
    }
    if ('text' in block) { units.push({ kind: 'text', text: block.text }); continue; }
    const run: A[] = [];
    for (; i < blocks.length && 'action' in blocks[i]; i += 1) {
      const action = byId.get((blocks[i] as { action: string }).action);
      if (action) run.push(action);
    }
    i -= 1;
    const controls = controlUnits(run);
    const last = units[units.length - 1];
    const first = controls[0];
    if (last?.kind === 'text' && first) {
      if (first.kind === 'segment' || first.kind === 'picker') {
        units.pop();
        first.label = last.text;
      } else if (first.kind === 'buttons' && first.actions.length === 1 && controls.length === 1) {
        units.pop();
        units.push({ kind: 'inline', text: last.text, action: first.actions[0] });
        continue;
      }
    }
    units.push(...controls);
  }
  return units;
}

function isSetting<A extends StructuredAction>(unit: Unit<A>): boolean {
  return unit.kind === 'toggle' || unit.kind === 'picker' || (unit.kind === 'segment' && !!unit.label);
}

/** The external-link mark reads as "opens elsewhere" after the label; other icons lead. Links inside the app get none. */
function trailingIcon(action: StructuredAction): boolean {
  return action.icon === 'external-link' || (!!action.url && !action.icon && !!linkHost(action.url));
}

export function linkHost(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.host.replace(/^www\./, '') : undefined;
  } catch {
    return undefined;
  }
}

export function findCardTitleLink<A extends StructuredAction>(actions: readonly A[], title: string | undefined): { action: A; host: string } | undefined {
  if (!title) return undefined;
  for (const action of actions) {
    if (!action.url || action.disabled || (action.displayParts?.[0] ?? action.label) !== title) continue;
    const host = linkHost(action.url);
    if (host) return { action, host };
  }
  return undefined;
}

export function PluginStructuredCard<A extends StructuredAction>({
  lines,
  structured,
  items,
  liveStatus,
  busyAction,
  locked,
  choose,
}: {
  /** The card's remaining text lines: title first, then its subtitle and any other lines. */
  lines: string[];
  structured: StructuredParts;
  items: A[];
  /** The card's live indicator (drawn by the caller, shared with other cards). */
  liveStatus?: ReactNode;
  busyAction?: string;
  /** No action can be sent right now (one is in flight, unconfirmed, or the desktop is away). */
  locked: boolean;
  choose: (action: StructuredAction) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const byId = new Map(items.map(action => [action.id, action]));
  const placed = new Set<string>();
  for (const block of structured.details ?? []) {
    if ('action' in block) placed.add(block.action);
    if ('row' in block && block.row.action) placed.add(block.row.action);
  }
  const outsideDetails = items.filter(action => action.zone !== 'details' && !placed.has(action.id));
  const titleLink = findCardTitleLink(outsideDetails, lines[0]);
  const outside = outsideDetails.filter(action => action !== titleLink?.action);
  const settings = outside.find(action => action.iconOnly && action.icon === 'settings');
  const disclosure = outside.find(action => action.disclosure && !action.iconOnly);
  const loose = outside.filter(action => action !== settings && action !== disclosure);
  const iconButtons = loose.filter(action => action.iconOnly && !action.toggle && !action.modelSelect);
  const looseSettings = loose.filter(action => action.toggle || action.modelSelect);
  const buttons = loose
    .filter(action => !action.iconOnly && !action.toggle && !action.modelSelect)
    .sort((a, b) => Number(!!a.primary) - Number(!!b.primary));
  const units = structured.details ? detailUnits(structured.details, byId) : [];
  // Controls of the details that no block places (e.g. a button inside a row) still show, after the details.
  const unplaced = items.filter(action => action.zone === 'details' && !placed.has(action.id));
  if (unplaced.length) units.push(...controlUnits(unplaced));
  const isDisabled = (action: StructuredAction) => action.disabled || (!action.url && locked);
  const statusLabel = (status: StructuredStatus) => t(`plugins.structuredStatus${status.charAt(0).toUpperCase()}${status.slice(1)}`);
  const busyMark = (action: A, color: string) => busyAction === action.id ? <ActivityIndicator size="small" color={color} /> : null;

  const actionIcon = (action: StructuredAction, color: string, size: number = iconSize.md) => {
    if (busyAction === action.id) return <ActivityIndicator size="small" color={color} />;
    const Icon = action.icon ? iconComponent(action.icon) : undefined;
    return Icon ? <Icon size={size} strokeWidth={iconStroke.regular} color={color} /> : null;
  };

  const footerButton = (action: A) => {
    const disabled = isDisabled(action);
    const primary = !!action.primary;
    const color = primary ? colors.ctaText : colors.textPrimary;
    return (
      <Pressable
        key={action.id}
        accessibilityRole={action.url ? 'link' : 'button'}
        accessibilityLabel={action.label}
        accessibilityState={{ busy: busyAction === action.id, disabled }}
        disabled={disabled}
        hitSlop={3}
        onPress={() => choose(action)}
        style={({ pressed }) => [styles.button, primary && styles.primaryButton, disabled && styles.disabled, pressed && !disabled && styles.pressed]}
      >
        {trailingIcon(action) ? null : actionIcon(action, color)}
        <Text numberOfLines={1} style={[styles.buttonLabel, primary && styles.primaryLabel]}>{action.displayParts?.[0] ?? action.label}</Text>
        {trailingIcon(action)
          ? (busyAction === action.id ? <ActivityIndicator size="small" color={color} /> : <ExternalLink size={iconSize.sm} strokeWidth={iconStroke.regular} color={color} />)
          : null}
      </Pressable>
    );
  };

  const quietButton = (action: StructuredAction) => {
    const disabled = isDisabled(action);
    if (action.iconOnly) return accessoryButton(action);
    return (
      <Pressable
        key={action.id}
        accessibilityRole={action.url ? 'link' : 'button'}
        accessibilityLabel={action.label}
        accessibilityState={{ busy: busyAction === action.id, disabled }}
        disabled={disabled}
        hitSlop={6}
        onPress={() => choose(action)}
        style={({ pressed }) => [styles.quietButton, disabled && styles.disabled, pressed && !disabled && styles.pressed]}
      >
        {actionIcon(action, colors.textPrimary, iconSize.sm)}
        <Text numberOfLines={1} style={styles.quietLabel}>{action.displayParts?.[0] ?? action.label}</Text>
      </Pressable>
    );
  };

  const accessoryButton = (action: StructuredAction) => {
    const disabled = isDisabled(action);
    return (
      <Pressable
        key={action.id}
        accessibilityRole={action.url ? 'link' : 'button'}
        accessibilityLabel={action.label}
        accessibilityState={{ busy: busyAction === action.id, disabled }}
        disabled={disabled}
        hitSlop={6}
        onPress={() => choose(action)}
        style={({ pressed }) => [styles.accessory, disabled && styles.disabled, pressed && !disabled && styles.pressed]}
      >
        {actionIcon(action, colors.textTertiary, iconSize.sm)}
      </Pressable>
    );
  };

  const toggleRow = (action: A, accessory?: A) => (
    <View key={action.id} style={styles.settingRow}>
      <View style={styles.settingText}>
        <Text style={styles.settingTitle}>{action.toggle!.title}</Text>
        {action.toggle!.hint ? <Text style={styles.note}>{action.toggle!.hint}</Text> : null}
      </View>
      {accessory ? accessoryButton(accessory) : null}
      {busyMark(action, colors.textPrimary)}
      <Switch
        accessibilityLabel={action.toggle!.title}
        accessibilityState={{ busy: busyAction === action.id }}
        value={action.toggle!.on}
        disabled={isDisabled(action)}
        onValueChange={() => choose(action)}
      />
    </View>
  );

  const segmented = (unit: Extract<Unit<A>, { kind: 'segment' }>, key: string) => {
    const choices = (
      <View style={[styles.segments, !unit.label && styles.segmentsWide]}>
        {unit.actions.map(choice => {
          const selected = !!choice.selected;
          const disabled = isDisabled(choice);
          return (
            <Pressable
              key={choice.id}
              accessibilityRole="radio"
              accessibilityLabel={choice.label}
              accessibilityState={{ checked: selected, busy: busyAction === choice.id, disabled }}
              disabled={disabled}
              hitSlop={{ top: 5, bottom: 5 }}
              onPress={() => choose(choice)}
              style={({ pressed }) => [styles.segment, !unit.label && styles.segmentWide, selected && styles.segmentSelected, disabled && styles.disabled, pressed && !disabled && styles.pressed]}
            >
              {busyMark(choice, colors.textPrimary)}
              <Text numberOfLines={1} style={[styles.segmentLabel, !selected && styles.segmentLabelQuiet]}>{choice.displayParts?.[0] ?? choice.label}</Text>
            </Pressable>
          );
        })}
      </View>
    );
    return unit.label ? (
      <View key={key} style={[styles.settingRow, styles.settingRowWrap]}>
        <Text style={[styles.settingTitle, styles.settingText]}>{unit.label}</Text>
        {choices}
        {unit.accessory ? accessoryButton(unit.accessory) : null}
      </View>
    ) : (
      <View key={key} style={styles.segmentLine}>
        {choices}
        {unit.accessory ? accessoryButton(unit.accessory) : null}
      </View>
    );
  };

  const pickerRow = (unit: Extract<Unit<A>, { kind: 'picker' }>) => {
    const { action } = unit;
    const disabled = isDisabled(action);
    const value = unit.label ? (action.displayParts?.join(' · ') || action.label) : action.displayParts?.join(' · ');
    const picker = (
      <Pressable
        key={action.id}
        accessibilityRole="button"
        accessibilityLabel={action.label}
        accessibilityState={{ busy: busyAction === action.id, disabled }}
        disabled={disabled}
        onPress={() => choose(action)}
        style={({ pressed }) => [styles.settingRow, disabled && styles.disabled, pressed && !disabled && styles.pressed]}
      >
        <Text numberOfLines={1} style={[styles.settingTitle, styles.settingText]}>{unit.label ?? action.label}</Text>
        {value ? <Text numberOfLines={1} style={styles.settingValue}>{value}</Text> : null}
        {busyAction === action.id
          ? <ActivityIndicator size="small" color={colors.textPrimary} />
          : <ChevronRight size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textTertiary} />}
      </Pressable>
    );
    const clear = action.clearAction;
    const showClear = clear && !clear.selected && !byId.has(clear.id);
    return (
      <View key={action.id}>
        {unit.accessory ? <View style={styles.pickerLine}>
          <View style={styles.pickerMain}>{picker}</View>
          <View style={styles.pickerAccessory}>{accessoryButton(unit.accessory)}</View>
        </View> : picker}
        {showClear ? quietButton({ id: clear.id, label: clear.label, disabled: false }) : null}
      </View>
    );
  };

  const row = (item: StructuredRow, key: string) => {
    const action = item.action ? byId.get(item.action) : undefined;
    const nested = item.level === 2;
    const size = nested ? iconSize.sm : iconSize.md;
    const titleStyle = nested ? styles.stepTitle : styles.rowTitle;
    const content = (
      <>
        <View style={{ marginTop: ((nested ? lineHeight.caption : lineHeight.bodySmall) - size) / 2 }}>
          <StatusIcon status={item.status ?? 'queued'} size={size} label={action ? undefined : statusLabel(item.status ?? 'queued')} />
        </View>
        <View style={styles.rowText}>
          <Text numberOfLines={2} style={[titleStyle, nested && item.status !== 'running' && styles.stepTitleQuiet]}>{item.lines[0]}</Text>
          {item.lines.slice(1).map((line, index) => <Text key={index} numberOfLines={2} style={styles.note}>{line}</Text>)}
        </View>
        {item.end ? <Text numberOfLines={1} style={styles.rowEnd}>{item.end}</Text> : null}
        {action ? (busyAction === action.id
          ? <ActivityIndicator size="small" color={colors.textPrimary} />
          : <ChevronDown size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textTertiary}
            style={item.open ? styles.chevronOpen : undefined} />) : null}
      </>
    );
    if (!action) return <View key={key} style={[styles.row, nested && styles.stepRow]}>{content}</View>;
    const disabled = isDisabled(action);
    return (
      <Pressable
        key={key}
        accessibilityRole="button"
        accessibilityLabel={action.label}
        accessibilityState={{ expanded: !!item.open, busy: busyAction === action.id, disabled }}
        disabled={disabled}
        onPress={() => choose(action)}
        style={({ pressed }) => [styles.row, nested && styles.stepRow, disabled && styles.disabled, pressed && !disabled && styles.pressed]}
      >
        {content}
      </Pressable>
    );
  };

  const renderUnit = (unit: Unit<A>, index: number) => {
    const key = `${unit.kind}:${index}`;
    switch (unit.kind) {
      case 'row':
        return (
          <View key={key} style={styles.rowGroup}>
            {row(unit.row, 'parent')}
            {unit.children.length ? (
              <View style={styles.steps}>{unit.children.map((child, at) => row(child, String(at)))}</View>
            ) : null}
          </View>
        );
      case 'text':
        return <Text key={key} style={styles.note}>{unit.text}</Text>;
      case 'inline':
        return (
          <View key={key} style={styles.inlineRow}>
            <Text style={[styles.meta, styles.inlineText]}>{unit.text}</Text>
            {quietButton(unit.action)}
          </View>
        );
      case 'buttons': {
        const quiet = unit.actions.filter(action => !action.primary);
        const strong = unit.actions.filter(action => action.primary);
        return (
          <View key={key} style={styles.detailButtons}>
            {quiet.map(quietButton)}
            {strong.length ? <View style={styles.detailButtonsEnd}>{strong.map(action => {
              const disabled = isDisabled(action);
              return (
                <Pressable
                  key={action.id}
                  accessibilityRole={action.url ? 'link' : 'button'}
                  accessibilityLabel={action.label}
                  accessibilityState={{ busy: busyAction === action.id, disabled }}
                  disabled={disabled}
                  hitSlop={3}
                  onPress={() => choose(action)}
                  style={({ pressed }) => [styles.button, disabled && styles.disabled, pressed && !disabled && styles.pressed]}
                >
                  {actionIcon(action, colors.textPrimary)}
                  <Text numberOfLines={1} style={styles.buttonLabel}>{action.displayParts?.[0] ?? action.label}</Text>
                </Pressable>
              );
            })}</View> : null}
          </View>
        );
      }
      case 'segment':
        return segmented(unit, key);
      case 'toggle':
        return toggleRow(unit.action, unit.accessory);
      case 'picker':
        return pickerRow(unit);
    }
  };

  // Settings-like units next to each other share one grouped box, like a settings list.
  const detailNodes: ReactNode[] = [];
  for (let i = 0; i < units.length; i += 1) {
    if (!isSetting(units[i])) { detailNodes.push(renderUnit(units[i], i)); continue; }
    const start = i;
    const group: ReactNode[] = [];
    for (; i < units.length && isSetting(units[i]); i += 1) {
      group.push(<View key={i} style={i > start && styles.settingDivider}>{renderUnit(units[i], i)}</View>);
    }
    i -= 1;
    detailNodes.push(<View key={`group:${start}`} style={styles.settingGroup}>{group}</View>);
  }

  const progress = structured.progress;
  const disclosureOpen = disclosure?.disclosure === 'open';
  const disclosureDisabled = disclosure ? isDisabled(disclosure) : true;
  const progressBody = progress ? (
    <>
      <View
        style={[styles.segmentsBar, progress.segments.length > 24 && styles.segmentsBarDense]}
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={progress.lines[0]}
        accessibilityValue={{ min: 0, max: progress.segments.length, now: progress.segments.filter(state => state === 'success' || state === 'skipped').length }}
      >
        {progress.segments.map((state, index) => <View key={index} style={[styles.progressSegment, segmentColor(state, styles)]} />)}
      </View>
      {progress.lines.length || progress.end || disclosure ? (
        <View style={styles.captionRow}>
          <Text numberOfLines={2} style={[styles.note, styles.captionMain]}>{progress.lines[0] ?? ''}</Text>
          {progress.end ? <Text numberOfLines={1} style={styles.captionEnd}>{progress.end}</Text> : null}
          {disclosure ? (busyAction === disclosure.id
            ? <ActivityIndicator size="small" color={colors.textPrimary} />
            : <ChevronDown size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textTertiary}
              style={[disclosureOpen && styles.chevronOpen, disclosureDisabled && styles.disabled]} />) : null}
        </View>
      ) : null}
      {progress.lines.slice(1).map((line, index) => <Text key={index} numberOfLines={2} style={styles.note}>{line}</Text>)}
    </>
  ) : null;

  const settingsDisabled = settings ? isDisabled(settings) : true;
  const settingsOpen = settings?.disclosure === 'open';
  const hasFooter = iconButtons.length > 0 || buttons.length > 0 || !!liveStatus || (!!disclosure && !progress);

  return (
    <View style={styles.root}>
      {structured.status || lines.length > 0 || settings ? (
        <View style={styles.header}>
          {structured.status ? (
            <View style={styles.headerStatus}><StatusIcon status={structured.status} size={iconSize.action} label={statusLabel(structured.status)} /></View>
          ) : null}
          <View style={styles.headerText}>
            {titleLink ? (
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={`${lines[0]}: ${t('plugins.openLinkHost', { host: titleLink.host })}`}
                hitSlop={{ top: spacing.xs, bottom: spacing.xs }}
                onPress={() => choose(titleLink.action)}
                style={({ pressed }) => [styles.titleRow, pressed && styles.pressed]}
              >
                <Text style={[styles.title, styles.titleText]}>{lines[0]}</Text>
                <ExternalLink size={iconSize.sm} strokeWidth={iconStroke.thin} color={colors.textTertiary} style={styles.titleIcon} />
              </Pressable>
            ) : lines[0] ? <Text selectable style={styles.title}>{lines[0]}</Text> : null}
            {lines.slice(1).map((line, index) => <Text key={index} selectable style={styles.note}>{line}</Text>)}
          </View>
          {settings ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={settings.label}
              accessibilityState={{ expanded: settingsOpen, busy: busyAction === settings.id, disabled: settingsDisabled }}
              disabled={settingsDisabled}
              hitSlop={6}
              onPress={() => choose(settings)}
              style={({ pressed }) => [styles.headerButton, settingsOpen && styles.headerButtonOpen, settingsDisabled && styles.disabled, pressed && !settingsDisabled && styles.pressed]}
            >
              {actionIcon(settings, settingsOpen ? colors.textPrimary : colors.textTertiary)}
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {progress ? (disclosure ? (
        // The progress stays readable while the desktop is away; only the press (and its chevron) waits.
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[...progress.lines, progress.end].filter(Boolean).join(', ') || disclosure.label}
          accessibilityHint={disclosure.label}
          accessibilityState={{ expanded: disclosureOpen, busy: busyAction === disclosure.id, disabled: disclosureDisabled }}
          disabled={disclosureDisabled}
          onPress={() => choose(disclosure)}
          style={({ pressed }) => [styles.progress, pressed && !disclosureDisabled && styles.pressed]}
        >
          {progressBody}
        </Pressable>
      ) : <View style={styles.progress}>{progressBody}</View>) : null}
      {structured.callout ? (
        <View style={styles.callout}>
          <Text style={styles.calloutTitle}>{structured.callout[0]}</Text>
          {structured.callout.slice(1).map((line, index) => <Text key={index} style={styles.note}>{line}</Text>)}
        </View>
      ) : null}
      {looseSettings.length ? <View style={styles.settingGroup}>{looseSettings.map((action, index) => (
        <View key={action.id} style={index > 0 && styles.settingDivider}>{action.toggle ? toggleRow(action) : pickerRow({ kind: 'picker', action })}</View>
      ))}</View> : null}
      {detailNodes.length ? <View style={styles.details}>{detailNodes}</View> : null}
      {hasFooter ? (
        <View style={styles.footer}>
          <View style={styles.footerStart}>
            {iconButtons.map(action => {
              const disabled = isDisabled(action);
              return (
                <Pressable
                  key={action.id}
                  accessibilityRole={action.url ? 'link' : 'button'}
                  accessibilityLabel={action.label}
                  accessibilityState={{ busy: busyAction === action.id, disabled }}
                  disabled={disabled}
                  hitSlop={3}
                  onPress={() => choose(action)}
                  style={({ pressed }) => [styles.iconButton, disabled && styles.disabled, pressed && !disabled && styles.pressed]}
                >
                  {actionIcon(action, colors.textPrimary, iconSize.lg)}
                </Pressable>
              );
            })}
            {disclosure && !progress ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={disclosure.label}
                accessibilityState={{ expanded: disclosureOpen, busy: busyAction === disclosure.id, disabled: disclosureDisabled }}
                disabled={disclosureDisabled}
                hitSlop={6}
                onPress={() => choose(disclosure)}
                style={({ pressed }) => [styles.quietButton, disclosureDisabled && styles.disabled, pressed && !disclosureDisabled && styles.pressed]}
              >
                <Text numberOfLines={1} style={styles.quietLabel}>{disclosure.displayParts?.[0] ?? disclosure.label}</Text>
                <ChevronDown size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textTertiary}
                  style={disclosureOpen ? styles.chevronOpen : undefined} />
              </Pressable>
            ) : null}
            {liveStatus}
          </View>
          {buttons.length ? <View style={styles.footerEnd}>{buttons.map(footerButton)}</View> : null}
        </View>
      ) : null}
    </View>
  );
}

function segmentColor(state: StructuredStatus, styles: ReturnType<typeof makeStyles>) {
  switch (state) {
    case 'success': return styles.segmentSuccess;
    case 'failure': return styles.segmentFailure;
    case 'running': return styles.segmentRunning;
    case 'waiting': return styles.segmentWaiting;
    case 'cancelled':
    case 'skipped': return styles.segmentSkipped;
    default: return styles.segmentQueued;
  }
}

/** A status mark in the app's status colours; the running mark turns unless motion is reduced. */
function StatusIcon({ status, size, label }: { status: StructuredStatus; size: number; label?: string }) {
  const { colors } = useTheme();
  const spin = useRef(new Animated.Value(0)).current;
  const running = status === 'running';
  useEffect(() => {
    if (!running) return;
    let loop: Animated.CompositeAnimation | undefined;
    let cancelled = false;
    void AccessibilityInfo.isReduceMotionEnabled().then((reduced) => {
      if (cancelled || reduced) return;
      loop = Animated.loop(Animated.timing(spin, { toValue: 1, duration: 1100, easing: (x: number) => x, useNativeDriver: true }));
      loop.start();
    });
    return () => { cancelled = true; loop?.stop(); };
  }, [running, spin]);
  const [Icon, color] = ((): [LucideIcon, string] => {
    switch (status) {
      case 'success': return [CircleCheck, colors.statusDone];
      case 'failure': return [CircleX, colors.statusError];
      case 'running': return [LoaderCircle, colors.statusAccent];
      case 'waiting': return [CirclePause, colors.statusAwaiting];
      case 'cancelled':
      case 'skipped': return [CircleSlash, colors.textTertiary];
      default: return [CircleDashed, colors.textTertiary];
    }
  })();
  const glyph = <Icon size={size} strokeWidth={iconStroke.regular} color={color} />;
  // Labelled where the state is not already in a control's name (the header, plain rows).
  const a11y = label
    ? { accessible: true, accessibilityRole: 'image' as const, accessibilityLabel: label }
    : { accessible: false, importantForAccessibility: 'no-hide-descendants' as const };
  if (!running) return <View {...a11y}>{glyph}</View>;
  return (
    <Animated.View {...a11y}
      style={{ transform: [{ rotate: spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] }}>
      {glyph}
    </Animated.View>
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    root: { gap: spacing.md },
    header: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
    headerStatus: { marginTop: (lineHeight.body - iconSize.action) / 2 },
    headerText: { flex: 1, minWidth: 0, gap: 2 },
    titleRow: { flexDirection: 'row', alignItems: 'flex-start', alignSelf: 'flex-start', maxWidth: '100%', gap: 6 },
    title: { color: c.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.semibold },
    titleText: { flexShrink: 1 },
    titleIcon: { marginTop: (lineHeight.body - iconSize.sm) / 2 },
    // Desktop's 32px gear frame; hitSlop keeps a 44px touch target.
    headerButton: { width: 32, height: 32, marginTop: -5, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
    headerButtonOpen: { backgroundColor: c.surfaceChip },
    note: { color: c.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
    meta: { color: c.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
    progress: { gap: spacing.sm },
    segmentsBar: { flexDirection: 'row', gap: 3, height: 4 },
    segmentsBarDense: { gap: 1 },
    progressSegment: { flex: 1, borderRadius: radius.pill },
    segmentSuccess: { backgroundColor: c.statusDone },
    segmentFailure: { backgroundColor: c.statusError },
    segmentRunning: { backgroundColor: c.statusAccent },
    segmentWaiting: { backgroundColor: c.statusAwaiting },
    segmentSkipped: { backgroundColor: c.borderStrong },
    segmentQueued: { backgroundColor: c.surfaceChip },
    captionRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    captionMain: { flex: 1, minWidth: 0 },
    captionEnd: { color: c.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, fontVariant: ['tabular-nums'] },
    chevronOpen: { transform: [{ rotate: '180deg' }] },
    callout: { gap: 2, paddingVertical: spacing.sm, paddingHorizontal: spacing.md, borderRadius: radius.control, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, backgroundColor: c.surface },
    calloutTitle: { color: c.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
    // The details region spans the card frame (its padding is spacing.md) under one divider.
    details: { gap: spacing.sm, marginHorizontal: -spacing.md, paddingHorizontal: spacing.md, paddingTop: spacing.md, borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.border },
    rowGroup: { gap: spacing.xs },
    row: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.md, minHeight: 36, paddingVertical: spacing.xs },
    stepRow: { gap: spacing.sm, minHeight: 0, paddingVertical: 2 },
    rowText: { flex: 1, minWidth: 0, gap: 2 },
    rowTitle: { color: c.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular },
    stepTitle: { color: c.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
    stepTitleQuiet: { color: c.textSecondary },
    rowEnd: { color: c.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, fontVariant: ['tabular-nums'], marginTop: 1 },
    steps: { marginLeft: iconSize.md / 2, paddingLeft: spacing.md + iconSize.md / 2, borderLeftWidth: StyleSheet.hairlineWidth, borderColor: c.border, gap: 2, paddingVertical: 2 },
    inlineRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
    inlineText: { flex: 1, minWidth: 0 },
    detailButtons: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.sm },
    detailButtonsEnd: { flexDirection: 'row', gap: spacing.sm, marginLeft: 'auto' },
    settingGroup: { borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, borderRadius: radius.container, backgroundColor: c.surfaceElevated, overflow: 'hidden' },
    settingDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.border },
    settingRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 48, paddingVertical: spacing.sm, paddingHorizontal: spacing.md },
    settingRowWrap: { flexWrap: 'wrap' },
    settingText: { flex: 1, minWidth: 0, gap: 2 },
    accessory: { width: 32, height: 32, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
    segmentLine: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    pickerLine: { flexDirection: 'row', alignItems: 'center' },
    pickerMain: { flex: 1, minWidth: 0 },
    pickerAccessory: { paddingRight: spacing.sm },
    settingTitle: { color: c.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
    settingValue: { flexShrink: 1, color: c.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular },
    segments: { flexDirection: 'row', padding: 2, gap: 2, backgroundColor: c.surfaceChip, borderRadius: radius.pill, flexShrink: 1 },
    segmentsWide: { flex: 1, padding: spacing.xs, gap: spacing.xs },
    // Visible height stays compact inside chat cards; hitSlop restores the 44pt touch target.
    segment: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.xs, minHeight: 30, paddingHorizontal: spacing.md, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: 'transparent' },
    segmentWide: { flex: 1, minWidth: 0, minHeight: 34 },
    segmentSelected: { backgroundColor: c.sheetActionSurface, borderColor: c.border },
    segmentLabel: { color: c.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
    segmentLabelQuiet: { color: c.textSecondary },
    footer: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.sm },
    footerStart: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexShrink: 1 },
    footerEnd: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end', gap: spacing.sm, marginLeft: 'auto' },
    // 38pt buttons; hitSlop restores the 44pt touch target.
    button: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm, minHeight: 38, paddingHorizontal: spacing.lg, borderRadius: radius.pill, backgroundColor: c.surfaceChip },
    primaryButton: { backgroundColor: c.cta },
    buttonLabel: { flexShrink: 1, color: c.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
    primaryLabel: { color: c.ctaText },
    iconButton: { width: 38, height: 38, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: c.surfaceChip },
    quietButton: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, minHeight: 32, paddingHorizontal: spacing.xs },
    quietLabel: { color: c.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
    pressed: { opacity: 0.72 },
    disabled: { opacity: 0.45 },
  });
