import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SCAN_DIRS = ['src', 'app'];
const EXEMPT = [
  /__tests__/,
  /\.test\./,
  /src\/theme\/tokens\.ts$/,
  /^app\/listperf\.tsx$/,
  /^src\/debug\//,
  /^src\/auth\/loginSkinLayout\.ts$/,
  /richContentAssets\.generated\.ts$/,
];
const LOGIN_CANVAS_FILES = [/^app\/\(auth\)\/login\.tsx$/, /^src\/components\/LoginSkinControls\.tsx$/];

function collectFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name)) {
        const rel = relative(ROOT, p).split(sep).join('/');
        if (!EXEMPT.some((re) => re.test(rel))) files.push(rel);
      }
    }
  };
  SCAN_DIRS.forEach((d) => walk(join(ROOT, d)));
  return files;
}
const files = collectFiles();

const NEUTRAL_TEXT_COLORS = ['textPrimary', 'textSecondary', 'textTertiary', 'textPlaceholder', 'ctaText'];
const SEMANTIC_TEXT_COLORS = [
  'errorText', 'destructive', 'statusDone', 'statusAccent', 'swipeActionText',
  'chatInlineCodeText', 'betaChannelBadgeForeground', 'sharedTaskConfirmForeground',
  'taskTagWhite', 'taskTagWhiteCheck',
];
const REGISTERED_TEXT_COLOR_USES = new Set([
  'src/session/BotGroupChatScreen.tsx unreadLabel botUnread',
  'src/plugins/PluginCardActions.tsx statusMergedText prMerged',
  'src/session/McpAppCard.tsx inline warningFg',
  'src/widgets/UsageQuotaColumns.tsx quotaResetSpare quotaBarSpare',
  'src/session/UnifiedModelPickerView.tsx quotaResetSpare quotaBarSpare',
  'src/session/UnifiedModelPickerView.ios.tsx foregroundStyle quotaBarSpare',
  'src/session/SessionUsageSummary.tsx quotaSpare quotaBarSpare',
  'src/session/UnifiedModelPickerView.tsx quotaResetWarn quotaBarWarn',
  'src/session/UnifiedModelPickerView.tsx quotaResetCrit quotaBarCrit',
  'src/session/UnifiedModelPickerView.ios.tsx foregroundStyle quotaBarWarn',
  'src/session/UnifiedModelPickerView.ios.tsx foregroundStyle quotaBarCrit',
  'src/session/BotGroupMessageText.tsx mention groupMentionText',
  'src/session/BotGroupMessageText.tsx mentionAll groupMentionText',
  'src/session/BotGroupMessageText.tsx mentionSelf groupMentionSelfForeground',
  'src/session/CompanionListRow.tsx unreadCountMentioned groupMentionText',
  'src/session/BotGroupExternalBadge.tsx label groupMentionText',
  'src/session/BotGroupReactions.tsx countMine groupMentionText',
  'src/session/ChatThreadSummary.tsx topicExcerpt groupMentionText',
]);
const isAllowedTextColor = (rel: string, token: string) =>
  NEUTRAL_TEXT_COLORS.includes(token) || SEMANTIC_TEXT_COLORS.includes(token)
  || (token.startsWith('login.') && LOGIN_CANVAS_FILES.some((re) => re.test(rel)))
  || /^syntax[A-Z]/.test(token);

const KNOWN_TEXT_COLOR_DEBT = new Map<string, number>([
  ['src/components/MobilePrimitives.tsx mainOptionBadgeTextSelected cta', 1],
  ['src/plugins/PluginDetailView.tsx toolsToggleText inputCaret', 1],
  ['src/plugins/PluginDetailView.ios.tsx foregroundStyle inputCaret', 2],
  ['src/remote-desktop/RemoteDesktopSecuritySettings.tsx inline inputCaret', 1],
  ['src/session/SharedTaskScreen.tsx dangerText sharedTaskConfirmBackground', 1],
  ['src/session/SessionUsageSummary.tsx quotaWarn quotaBarWarn', 1],
  ['src/session/SessionUsageSummary.tsx quotaCrit quotaBarCrit', 1],
  ['src/session/BotGroupCreateSheet.tsx nameError statusError', 1],
  ['src/session/ContextSheetGoalView.tsx textColor prop statusRecording', 1],
  ['src/session/InteractionPanel.tsx inline statusReady', 1],
  ['src/session/SessionImportSheet.tsx warn warningFg', 1],
]);
const KNOWN_PLACEHOLDER_DEBT = new Map<string, number>([
  ['src/session/ContextSheet.tsx textTertiary', 1],
  ['src/session/SessionPrLinks.tsx textSecondary', 1],
  ['src/session/TextDocumentPreview.tsx textTertiary', 1],
]);

const THEME_TOKEN = /\b(?:colors|c)\.([A-Za-z_][\w.]*)/g;
const tokensIn = (expr: string) => [...expr.matchAll(THEME_TOKEN)].map((m) => m[1].replace(/\.$/, ''));
const balancedFrom = (src: string, start: number) => {
  let depth = 1;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i);
  }
  return src.slice(start);
};
const enclosingTag = (src: string, index: number) =>
  [...src.slice(Math.max(0, index - 1500), index).matchAll(/<([A-Z][\w.]*)\b/g)].pop()?.[1];
const isTextTag = (tag?: string) => !!tag && /(?:^|\.)\w*Text(?:Input)?$/.test(tag);
const SWIFTUI_NON_TEXT = new Set(['Circle', 'Rectangle', 'RoundedRectangle', 'Capsule', 'Ellipse', 'UnevenRoundedRectangle', 'Image', 'Divider', 'Spacer', 'ProgressView', 'Gauge']);
const TEXT_STYLE_PROPS = /fontSize|fontWeight|lineHeight|textStyles\./;

function namedStylesUsedOnText(source: string): Set<string> {
  const used = new Set<string>();
  for (const attr of source.matchAll(/\b(style|textStyle)=\{/g)) {
    if (attr[1] === 'style' && !isTextTag(enclosingTag(source, attr.index!))) continue;
    for (const ref of balancedFrom(source, attr.index! + attr[0].length).matchAll(/\b(?:styles|s)\.(\w+)/g)) used.add(ref[1]);
  }
  return used;
}

function braceBlocks(source: string): Array<[number, number]> {
  const blocks: Array<[number, number]> = [];
  const stack: number[] = [];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '{') stack.push(i);
    else if (source[i] === '}' && stack.length) blocks.push([stack.pop()!, i]);
  }
  return blocks;
}

function makeColorResolver(source: string): (expr: string, at: number) => string[] {
  const blocks = braceBlocks(source);
  const innermost = (index: number): [number, number] =>
    blocks.filter(([from, to]) => from < index && index < to).sort((x, y) => (x[1] - x[0]) - (y[1] - y[0]))[0] ?? [0, source.length];
  const decls: Array<{ name: string; index: number; scope: [number, number]; tokens: string[] }> = [];
  const resolve = (expr: string, at: number): string[] => {
    const via = [...expr.matchAll(/(?<![.\w])([A-Za-z_]\w*)\b(?!\s*\.)/g)].flatMap((id) => {
      const visible = decls
        .filter((d) => d.name === id[1] && d.index < at && d.scope[0] <= at && at <= d.scope[1])
        .sort((x, y) => (x.scope[1] - x.scope[0]) - (y.scope[1] - y.scope[0]) || y.index - x.index);
      return visible[0]?.tokens ?? [];
    });
    return [...new Set([...tokensIn(expr), ...via])];
  };
  for (const m of source.matchAll(/\b(?:const|let)\s+(\w+)\s*(?::[^=\n]+)?=\s*([^;]{1,400})/g)) {
    const tokens = resolve(m[2], m.index!).filter((t) => t !== 'login');
    if (tokens.length) decls.push({ name: m[1], index: m.index!, scope: innermost(m.index!), tokens });
  }
  return resolve;
}
const colorExprs = (body: string): string[] => [
  ...[...body.matchAll(/\bcolor:\s*([^,}]+)/g)].map((m) => m[1]),
  ...[...body.matchAll(/(?:^|[{,])\s*color\s*(?=[,}]|$)/g)].map(() => 'color'),
];

function scanTextColors(source: string): Array<{ where: string; token: string }> {
  const found: Array<{ where: string; token: string }> = [];
  const resolve = makeColorResolver(source);
  const onText = namedStylesUsedOnText(source);
  for (const block of source.matchAll(/\b(?:const\s+)?(\w+)(?::|\s*=)\s*\{([^{}]*)\}/g)) {
    const [, key, body] = block;
    if (!TEXT_STYLE_PROPS.test(body) && !/Text$|Label$|Title$|^text|^label|^title/i.test(key) && !onText.has(key)) continue;
    for (const expr of colorExprs(body)) for (const token of resolve(expr, block.index!)) found.push({ where: key, token });
  }
  for (const attr of source.matchAll(/\b(?:style|textStyle)=\{/g)) {
    const span = balancedFrom(source, attr.index! + attr[0].length);
    for (const expr of colorExprs(span)) for (const token of resolve(expr, attr.index!)) found.push({ where: 'inline', token });
  }
  for (const prop of source.matchAll(/\b(text|label|title|subtitle|value|foreground)Color=\{([^}]*)\}/g)) {
    for (const token of resolve(prop[2], prop.index!)) found.push({ where: `${prop[1]}Color prop`, token });
  }
  for (const key of source.matchAll(/\b(?!placeholder)(\w*[Tt]ext|label|title|subtitle|value|foreground)Color\s*:\s*([^,}]+)/g)) {
    for (const token of resolve(key[2], key.index!)) found.push({ where: `${key[1]}Color key`, token });
  }
  for (const key of source.matchAll(/(?<![\w.])(textPrimary|textSecondary|textTertiary|textPlaceholder|ctaText)\s*:\s*([^,}]+)/g)) {
    for (const token of resolve(key[2], key.index!)) found.push({ where: `${key[1]} key`, token });
  }
  for (const { body, at } of themeObjectSpans(source)) {
    for (const key of body.matchAll(/(?<![\w.])text\s*:\s*([^,}]+)/g)) {
      for (const token of resolve(key[1], at + key.index!)) found.push({ where: 'theme.text key', token });
    }
  }
  for (const call of source.matchAll(/foregroundStyle\(([^)]*)\)/g)) {
    const owner = enclosingTag(source, call.index!);
    if (owner && SWIFTUI_NON_TEXT.has(owner)) continue;
    for (const token of resolve(call[1], call.index!)) found.push({ where: 'foregroundStyle', token });
  }
  return found;
}
const themeObjectSpans = (source: string): Array<{ body: string; at: number }> =>
  [...source.matchAll(/\btheme=\{\{/g)].map((m) => ({ body: balancedFrom(source, m.index! + m[0].length), at: m.index! + m[0].length }));
const scanPlaceholderColors = (source: string): string[] => {
  const resolve = makeColorResolver(source);
  return [
    ...[...source.matchAll(/placeholder(?:Text)?Color=\{([^}]*)\}/g)].flatMap((m) => resolve(m[1], m.index!)),
    ...[...source.matchAll(/(?<![\w.])placeholder(?:Text)?Color\s*:\s*([^,}]+)/g)].flatMap((m) => resolve(m[1], m.index!)),
    ...themeObjectSpans(source).flatMap(({ body, at }) =>
      [...body.matchAll(/(?<![\w.])placeholder\s*:\s*([^,}]+)/g)].flatMap((m) => resolve(m[1], at + m.index!))),
  ];
};

function reconcile(found: Map<string, number>, debt: Map<string, number>, fix: string) {
  const violations: string[] = [];
  for (const [id, count] of found) {
    const allowed = debt.get(id) ?? 0;
    if (count > allowed) violations.push(`${id} (x${count}${allowed ? `, registered x${allowed}` : ''}) -> ${fix}`);
  }
  const stale = [...debt]
    .filter(([id, allowed]) => (found.get(id) ?? 0) < allowed)
    .map(([id, allowed]) => `${id}: registered x${allowed}, found x${found.get(id) ?? 0}`);
  return { violations, stale };
}

describe('text color discipline', () => {
  it('scans text colors after a long encoded asset within the normal guard deadline', () => {
    const source = `const asset = "${'A'.repeat(160_000)}";\nconst ink = colors.border;\n<Text style={{ color: ink }} />`;
    expect(scanTextColors(source)).toEqual([{ where: 'inline', token: 'border' }]);
  });

  it('scans style arrays, conditional branches, bare theme paths and named styles used on <Text>', () => {
    const tokens = (src: string) => scanTextColors(src).map((f) => f.token);
    expect(tokens('<Text style={[styles.label, { color: colors.border }]} />')).toEqual(['border']);
    expect(tokens('<Text style={{ color: active ? colors.textPrimary : colors.border }} />')).toEqual(['textPrimary', 'border']);
    expect(tokens('<Text style={[a, cond && { color: theme.colors.statusDone }]} />')).toEqual(['statusDone']);
    expect(tokens('const x = { fontSize: typeScale.body, color: c.inputCaret }')).toEqual(['inputCaret']);
    expect(tokens('<Text modifiers={[foregroundStyle(ok ? colors.textSecondary : colors.cta)]} />')).toEqual(['textSecondary', 'cta']);
    expect(tokens('<Circle modifiers={[foregroundStyle(colors.statusReady)]} />')).toEqual([]);
    expect(tokens('<Menu elementColors={{ textColor: colors.border, disabledTextColor: on ? colors.textTertiary : colors.statusError }} />')).toEqual(['border', 'textTertiary', 'statusError']);
    expect(tokens('const c2 = colors.border;\nconst o = { labelColor: c2 };')).toEqual(['border']);
    expect(scanPlaceholderColors('<TextInput placeholderTextColor={colors.textPlaceholder} />')).toEqual(['textPlaceholder']);
    expect(tokens('const o = { placeholderTextColor: colors.border };')).toEqual([]);
    expect(tokens('const palette = { textPrimary: colors.border, textSecondary: colors.textSecondary };')).toEqual(['border', 'textSecondary']);
    expect(tokens('const theme = { text: colors.textPrimary, textTertiary: on ? colors.border : colors.textTertiary };')).toEqual(['border', 'textTertiary']);
    expect(scanPlaceholderColors('<ComposerNativeInput placeholderColor={colors.textTertiary} />')).toEqual(['textTertiary']);
    expect(scanPlaceholderColors('<Input theme={{ placeholder: colors.textTertiary, chip: colors.surfaceChip }} />')).toEqual(['textTertiary']);
    expect(scanPlaceholderColors('const img = { placeholder: colors.surfaceChip };')).toEqual([]);
    expect(tokens('<Input theme={{ background: colors.chatCodeSurface, text: colors.border, textSecondary: colors.textSecondary }} />').sort()).toEqual(['border', 'textSecondary']);
    expect(scanPlaceholderColors('const t = { placeholderColor: colors.textPlaceholder };')).toEqual(['textPlaceholder']);
    expect(scanTextColors('<MarkdownSelectableText style={styles.danger}>x</MarkdownSelectableText>\nconst styles = { danger: { color: c.border } }').map((f) => f.token)).toEqual(['border']);
    expect(scanTextColors('<NativeText style={[styles.a, styles.danger]} />\nconst styles = { danger: { color: c.border } }').map((f) => f.token)).toEqual(['border']);
    expect(tokens('<Row textColor={colors.border} />')).toEqual(['border']);
    expect(tokens('<Row textColor={on ? colors.textPrimary : colors.border} labelColor={colors.textSecondary} />')).toEqual(['textPrimary', 'border', 'textSecondary']);
    expect(tokens('const fg = on ? colors.ctaText : colors.border;\n<Text modifiers={[foregroundStyle(fg)]} />')).toEqual(['ctaText', 'border']);
    expect(scanPlaceholderColors('<TextInput placeholderTextColor={colors.textPlaceholder} />')).toEqual(['textPlaceholder']);
    expect(tokens('<TextField modifiers={[foregroundStyle(colors.border)]} />')).toEqual(['border']);
    expect(tokens('const color = on ? colors.destructive : colors.border;\n<Text style={{ color }} />')).toEqual(['destructive', 'border']);
    expect(tokens('const phaseColor = colors.border;\nconst x = { fontSize: typeScale.body, color: phaseColor }')).toEqual(['border']);
    expect(tokens('const base = colors.border;\nconst tone = base;\n<Text style={[a, { color: tone }]} />')).toEqual(['border']);
    expect(tokens('function A() { const color = colors.border; return <Text style={{ color }} />; }\nfunction B() { const color = colors.textPrimary; return <Text style={{ color }} />; }')).toEqual(['border', 'textPrimary']);
    expect(tokens('function B() { const color = colors.textPrimary; return <Text style={{ color }} />; }\nfunction A() { const color = colors.border; return <Text style={{ color }} />; }')).toEqual(['textPrimary', 'border']);
    expect(tokens('const color = colors.textPrimary;\nfunction A() { const color = colors.border; return <Text style={{ color }} />; }')).toEqual(['border']);
    expect(scanPlaceholderColors('const placeholderColor = colors.textTertiary;\n<TextInput placeholderTextColor={placeholderColor} />')).toEqual(['textTertiary']);
    expect(scanPlaceholderColors('function A() { const p = colors.textTertiary; return <TextInput placeholderTextColor={p} />; }\nfunction B() { const p = colors.textPlaceholder; return <TextInput placeholderTextColor={p} />; }')).toEqual(['textTertiary', 'textPlaceholder']);
    expect(tokens('const other = 1;\n<Text style={{ color: other }} />')).toEqual([]);
    expect(tokens('<Image modifiers={[foregroundStyle(colors.border)]} />')).toEqual([]);
    expect(tokens('export const glass = (colors) => [foregroundStyle(colors.border)];')).toEqual(['border']);
    expect(tokens('<NativeText textStyle={{ color: colors.border }} />')).toEqual(['border']);
    expect(scanTextColors('<NativeText textStyle={styles.row}>x</NativeText>\nconst styles = { row: { color: c.border } }').map((f) => f.token)).toEqual(['border']);
    expect(scanTextColors('<Text style={styles.danger}>x</Text>\nconst styles = { danger: { color: c.border } }').map((f) => f.token)).toEqual(['border']);
    expect(scanTextColors('<Text style={[styles.base, styles.danger]}>x</Text>\nconst styles = { danger: { color: c.border } }').map((f) => f.token)).toEqual(['border']);
    expect(scanTextColors('<View style={styles.box} />\nconst styles = { box: { color: c.border } }').map((f) => f.token)).toEqual([]);
    expect(tokens('<Animated.Text style={styles.x} />\nconst styles = { x: { color: c.border } }')).toEqual(['border']);
    expect(scanPlaceholderColors('<TextInput placeholderTextColor={disabled ? colors.textTertiary : colors.textPlaceholder} />')).toEqual(['textTertiary', 'textPlaceholder']);
    expect(scanPlaceholderColors('<TextInput placeholderTextColor={theme.colors.textTertiary} />')).toEqual(['textTertiary']);
    expect(isAllowedTextColor('src/session/Other.tsx', 'login.controlText')).toBe(false);
    expect(isAllowedTextColor('src/components/LoginSkinControls.tsx', 'login.controlText')).toBe(true);
  });

  it('keeps text colors on the five neutral tiers or registered semantic text tokens', () => {
    const found = new Map<string, number>();
    for (const rel of files) {
      const source = readFileSync(join(ROOT, rel), 'utf8');
      for (const { where, token } of scanTextColors(source)) {
        if (isAllowedTextColor(rel, token)) continue;
        const id = `${rel} ${where} ${token}`;
        if (REGISTERED_TEXT_COLOR_USES.has(id)) continue;
        found.set(id, (found.get(id) ?? 0) + 1);
      }
    }
    const { violations, stale } = reconcile(found, KNOWN_TEXT_COLOR_DEBT, `use one of ${NEUTRAL_TEXT_COLORS.join(' / ')} or a registered semantic text token`);
    expect(violations).toEqual([]);
    expect(stale, '已修复的存量请从 KNOWN_TEXT_COLOR_DEBT 删除或调低次数').toEqual([]);
  }, 30_000);

  it('uses textPlaceholder for input placeholders (DESIGN.md §4 Inputs)', () => {
    const found = new Map<string, number>();
    for (const rel of files) {
      if (!rel.endsWith('.tsx')) continue;
      const source = readFileSync(join(ROOT, rel), 'utf8');
      for (const token of scanPlaceholderColors(source)) {
        if (token === 'textPlaceholder' || (token === 'login.controlPlaceholder' && LOGIN_CANVAS_FILES.some((re) => re.test(rel)))) continue;
        const id = `${rel} ${token}`;
        found.set(id, (found.get(id) ?? 0) + 1);
      }
    }
    const { violations, stale } = reconcile(found, KNOWN_PLACEHOLDER_DEBT, 'placeholderTextColor must be colors.textPlaceholder');
    expect(violations).toEqual([]);
    expect(stale, '已修复的存量请从 KNOWN_PLACEHOLDER_DEBT 删除或调低次数').toEqual([]);
  });
});

it('connects the new-task wallpaper controls to the active device and wallpaper', () => {
  const route = readFileSync(join(ROOT, 'app/sessions/new.tsx'), 'utf8');
  expect(route).toMatch(/testID="newSession\.deviceSelector"\s+label=\{selectedDeviceLabel\}\s+disclosure=\{deviceHasChoices\}/);
  expect(route).toMatch(/<ScreenBackButton[^>]*style=\{\[styles\.backButton, readingSurface\]\}[^>]*testID="newSession\.backButton"/);
});
