import { HighlightStyle } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

const CODE_FONT_STACK = 'var(--app-font-code, var(--app-font-code-default))';
const UI_FONT_STACK = 'var(--app-font-ui, var(--app-font-ui-default))';
const CODE_FONT_SIZE = 'var(--app-code-font-size)';
const scaled = (size: string) => `calc(${size} * var(--reader-scale, 1))`;
const leading = (ratio: number) => `calc(${ratio} * var(--reader-leading, 1))`;

const githubLightColors = {
  bg: 'transparent',
  text: '#24292e',
  comment: '#6a737d',
  keyword: '#d73a49',
  literal: '#005cc5',
  string: '#032f62',
  variable: '#e36209',
  function: '#6f42c1',
  tag: '#22863a',
};

const githubDarkColors = {
  bg: 'transparent',
  text: '#c9d1d9',
  comment: '#8b949e',
  keyword: '#ff7b72',
  literal: '#79c0ff',
  string: '#a5d6ff',
  variable: '#ffa657',
  function: '#d2a8ff',
  tag: '#7ee787',
};

const readerText = (c: typeof githubLightColors) => `var(--reader-fg, ${c.text})`;

function makeHighlightStyle(c: typeof githubLightColors) {
  return HighlightStyle.define([
    {
      tag: [
        t.keyword,
        t.controlKeyword,
        t.operatorKeyword,
        t.definitionKeyword,
        t.modifier,
        t.typeName,
        t.standard(t.tagName),
      ],
      color: c.keyword,
    },
    {
      tag: [
        t.function(t.variableName),
        t.function(t.propertyName),
        t.className,
        t.namespace,
      ],
      color: c.function,
    },
    {
      tag: [t.string, t.special(t.string), t.regexp],
      color: c.string,
    },
    {
      tag: [t.number, t.bool, t.null, t.atom, t.literal],
      color: c.literal,
    },
    {
      tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
      color: c.comment,
      fontStyle: 'italic',
    },
    {
      tag: [t.standard(t.variableName), t.special(t.variableName)],
      color: c.variable,
    },
    {
      tag: [t.tagName, t.angleBracket],
      color: c.tag,
    },
    {
      tag: [t.propertyName, t.attributeName],
      color: c.literal,
    },
    {
      tag: [t.heading, t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6],
      color: readerText(c),
      fontWeight: '500',
    },
    { tag: t.quote, color: `var(--reader-muted, ${c.comment})` },
    { tag: t.monospace, color: readerText(c) },
    { tag: [t.link, t.url], color: readerText(c), textDecoration: 'underline' },
    { tag: t.emphasis, fontStyle: 'italic' },
    { tag: t.strong, fontWeight: 'bold' },
    { tag: [t.punctuation, t.bracket, t.derefOperator], color: readerText(c) },
  ]);
}

export const githubLightHighlight = makeHighlightStyle(githubLightColors);
export const githubDarkHighlight = makeHighlightStyle(githubDarkColors);

function makeEditorTheme(c: typeof githubLightColors, isDark: boolean) {
  return EditorView.theme(
    {
      '&': {
        fontSize: scaled(CODE_FONT_SIZE),
        backgroundColor: c.bg,
        height: '100%',
        color: readerText(c),
      },
      '.cm-scroller': {
        lineHeight: leading(1.5),
        overflowX: 'hidden',
      },
      '.cm-content': {
        fontFamily: CODE_FONT_STACK,
        lineHeight: leading(1.5),
        padding: '28px 30px 28px 14px',
      },
      '.cm-focused': { outline: 'none' },
      '.cm-line': {
        padding: '0',
        fontFamily: CODE_FONT_STACK,
        lineHeight: leading(1.5),
      },
      '.cm-selectionBackground, ::selection': {
        background: 'var(--text-selection-bg) !important',
      },
      '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
        background: 'var(--text-selection-bg)',
      },
      '.cm-activeLine, .cm-activeLineGutter': { background: 'transparent' },
      '.cm-gutters': {
        backgroundColor: 'transparent',
        border: 'none',
        paddingLeft: '30px',
        color: c.comment,
        fontFamily: CODE_FONT_STACK,
        userSelect: 'none',
      },
      '.cm-lineNumbers .cm-gutterElement': {
        padding: '0 var(--space-4) 0 0',
        minWidth: '2ch',
        textAlign: 'right',
        color: c.comment,
      },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: readerText(c) },
    },
    { dark: isDark },
  );
}

export const githubLightEditorTheme = makeEditorTheme(githubLightColors, false);
export const githubDarkEditorTheme = makeEditorTheme(githubDarkColors, true);

const PLAIN_FONT_STACK = UI_FONT_STACK;

function makePlainEditorTheme(isDark: boolean) {
  const text = 'var(--msg-assistant-text)';
  return EditorView.theme(
    {
      '&': {
        fontSize: scaled('15px'),
        backgroundColor: 'transparent',
        height: '100%',
        color: text,
      },
      '.cm-scroller': {
        lineHeight: leading(1.6),
        overflowX: 'hidden',
      },
      '.cm-content': {
        fontFamily: PLAIN_FONT_STACK,
        lineHeight: leading(1.6),
        padding: 'var(--space-7) var(--space-10)',
      },
      '.cm-focused': { outline: 'none' },
      '.cm-line': {
        padding: '0',
        fontFamily: PLAIN_FONT_STACK,
        lineHeight: leading(1.6),
      },
      '.cm-selectionBackground, ::selection': {
        background: 'var(--text-selection-bg) !important',
      },
      '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
        background: 'var(--text-selection-bg)',
      },
      '.cm-activeLine, .cm-activeLineGutter': { background: 'transparent' },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: text },
    },
    { dark: isDark },
  );
}

export const plainLightEditorTheme = makePlainEditorTheme(false);
export const plainDarkEditorTheme = makePlainEditorTheme(true);

function makeMarkdownEditorTheme(isDark: boolean) {
  const text = 'var(--msg-assistant-text)';
  const muted = 'var(--text-secondary)';
  const board = 'var(--border-default)';
  const tableBg = 'var(--md-table-bg)';

  return EditorView.theme(
    {
      '&': {
        fontSize: scaled('16px'),
        backgroundColor: 'transparent',
        height: '100%',
        color: text,
      },
      '.cm-scroller': {
        lineHeight: leading(1.68),
        overflowX: 'hidden',
      },
      '.cm-content': {
        fontFamily: PLAIN_FONT_STACK,
        lineHeight: leading(1.68),
        padding: '34px 72px 48px',
        maxWidth: '920px',
        margin: '0 auto',
        width: '100%',
      },
      '.cm-focused': { outline: 'none' },
      '.cm-line': {
        padding: '0',
        fontFamily: PLAIN_FONT_STACK,
        lineHeight: leading(1.68),
      },
      '.cm-md-heading-line': {
        color: text,
        fontWeight: '500',
        paddingTop: '0.72em',
        paddingBottom: '0.18em',
      },
      '.cm-md-heading-1': { fontSize: '2.15em', lineHeight: '1.12' },
      '.cm-md-heading-2': { fontSize: '1.62em', lineHeight: '1.18' },
      '.cm-md-heading-3': { fontSize: '1.28em', lineHeight: '1.24' },
      '.cm-md-heading-4, .cm-md-heading-5, .cm-md-heading-6': {
        fontSize: '1.06em',
        lineHeight: '1.32',
      },
      '.cm-md-quote-line': {
        color: muted,
        borderLeft: `3px solid ${board}`,
        paddingLeft: 'var(--space-3_5)',
      },
      '.cm-md-list-line': {
        paddingLeft: 'var(--space-1)',
      },
      '.cm-md-task-line': {
        color: text,
      },
      '.cm-md-marker': {
        color: muted,
      },
      '.cm-md-marker-bullet': {
        display: 'inline-block',
        minWidth: '1.45em',
        textAlign: 'center',
      },
      '.cm-md-marker-ordered': {
        display: 'inline-block',
        minWidth: '1.7em',
        paddingRight: '0.25em',
        textAlign: 'right',
      },
      '.cm-md-marker-checked, .cm-md-marker-unchecked': {
        display: 'inline-block',
        minWidth: '1.35em',
        color: muted,
      },
      '.cm-md-horizontal-rule': {
        display: 'block',
        boxSizing: 'content-box',
        height: '1px',
        padding: '0.75em 0',
        backgroundClip: 'content-box',
        backgroundColor: board,
      },
      '.cm-md-table-line': {
        backgroundColor: tableBg,
        fontFamily: CODE_FONT_STACK,
        fontSize: '0.92em',
        lineHeight: leading(1.65),
      },
      '.cm-md-table-widget': {
        overflow: 'visible',
        padding: '0.65em 0',
        position: 'relative',
      },
      '.cm-md-table-controls': {
        position: 'absolute',
        inset: '0',
        pointerEvents: 'none',
        zIndex: '3',
      },
      '.cm-md-table-menu': {
        position: 'absolute',
        display: 'none',
        width: '168px',
        padding: 'var(--space-1_5)',
        borderRadius: 'var(--radius-xl)',
        border: `1px solid ${board}`,
        backgroundColor: 'var(--cmd-palette-bg)',
        zIndex: '4',
        pointerEvents: 'auto',
        boxShadow: 'var(--shadow-menu)',
      },
      '.cm-md-table-widget[data-open-menu="context"] .cm-md-table-menu': {
        display: 'block',
      },
      '.cm-md-table-menu-separator': {
        height: '1px',
        margin: '5px 4px',
        backgroundColor: board,
      },
      '.cm-md-table-menu-item': {
        display: 'block',
        width: '100%',
        border: '0',
        borderRadius: 'var(--radius-full)',
        backgroundColor: 'transparent',
        color: text,
        cursor: 'pointer',
        font: 'inherit',
        fontSize: '13px',
        lineHeight: '1.35',
        padding: '7px 10px',
        textAlign: 'left',
      },
      '.cm-md-table-menu-item:hover': {
        backgroundColor: 'var(--cmd-palette-item-hover)',
      },
      '.cm-md-table-menu-item:disabled': {
        color: 'var(--text-disabled)',
        cursor: 'default',
      },
      '.cm-md-table-menu-item:disabled:hover': {
        backgroundColor: 'transparent',
      },
      '.cm-md-table-widget table': {
        minWidth: '100%',
        borderCollapse: 'collapse',
        tableLayout: 'fixed',
        fontSize: '0.95em',
        lineHeight: leading(1.5),
      },
      '.cm-md-table-widget th, .cm-md-table-widget td': {
        border: `1px solid ${board}`,
        padding: 'var(--space-2) var(--space-2_5)',
        textAlign: 'left',
        verticalAlign: 'top',
        wordBreak: 'break-word',
        overflowWrap: 'anywhere',
        outline: 'none',
      },
      '.cm-md-table-widget th': {
        fontWeight: '500',
        backgroundColor: tableBg,
        position: 'relative',
      },
      '.cm-md-table-resize-handle': {
        position: 'absolute',
        top: '0',
        right: '-3px',
        width: '6px',
        height: '100%',
        cursor: 'col-resize',
        userSelect: 'none',
        zIndex: '1',
      },
      '.cm-md-table-resize-handle:hover': {
        backgroundColor: board,
      },
      '.cm-md-table-widget td:focus, .cm-md-table-widget th:focus': {
        boxShadow: `inset 0 0 0 1px ${muted}`,
      },
      '.cm-md-fence-line': {
        color: muted,
        fontFamily: CODE_FONT_STACK,
        fontSize: '0.875em',
        lineHeight: leading(1.7),
        backgroundColor: 'var(--msg-code-block-bg)',
        paddingLeft: 'var(--space-4)',
        paddingRight: 'var(--space-4)',
      },
      '.cm-md-fence-body': {
        color: text,
      },
      '.cm-md-fence-first': {
        paddingTop: 'var(--space-2_5)',
        borderTop: '0.65em solid transparent',
        backgroundClip: 'padding-box',
        borderTopLeftRadius: '12px calc(12px + 0.65em)',
        borderTopRightRadius: '12px calc(12px + 0.65em)',
      },
      '.cm-md-fence-last': {
        paddingBottom: 'var(--space-2_5)',
        borderBottom: '0.65em solid transparent',
        backgroundClip: 'padding-box',
        borderBottomLeftRadius: '12px calc(12px + 0.65em)',
        borderBottomRightRadius: '12px calc(12px + 0.65em)',
      },
      '.cm-md-image-widget': {
        padding: '0.65em 0',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: 'var(--space-2_5)',
      },
      '.cm-md-image-widget.cm-md-image-center': {
        alignItems: 'center',
      },
      '.cm-md-image-item': {
        maxWidth: '100%',
      },
      '.cm-md-image-widget img': {
        display: 'block',
        maxWidth: '100%',
        maxHeight: '60vh',
        height: 'auto',
        width: 'auto',
        borderRadius: 'var(--radius)',
      },
      '.cm-md-image-item.cm-md-image-clickable': {
        cursor: 'zoom-in',
      },
      '.cm-md-image-item.cm-md-image-clickable:focus-visible': {
        outline: `2px solid var(--focus-ring)`,
        outlineOffset: '2px',
      },
      '.cm-md-image-unloaded': {
        cursor: 'pointer',
        textDecoration: 'underline',
        textUnderlineOffset: '2px',
        overflowWrap: 'anywhere',
      },
      '.cm-md-image-unloaded:focus-visible': {
        outline: `2px solid var(--focus-ring)`,
        outlineOffset: '2px',
      },
      '.cm-md-image-error': {
        padding: 'var(--space-2_5) var(--space-3_5)',
        borderRadius: 'var(--radius)',
        border: `1px dashed ${board}`,
        color: muted,
        fontSize: '13px',
        lineHeight: '1.5',
        maxWidth: '100%',
      },
      '.cm-md-image-error-path': {
        fontFamily: CODE_FONT_STACK,
        fontSize: '12px',
        wordBreak: 'break-all',
        opacity: '0.8',
      },
      '.cm-md-carousel-card': {
        width: '100%',
        borderRadius: 'var(--radius-xl)',
        border: '1px solid var(--msg-code-block-border)',
        backgroundColor: 'var(--msg-code-block-bg)',
        overflow: 'hidden',
      },
      '.cm-md-carousel-stage': {
        padding: 'var(--space-4)',
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
        minHeight: '120px',
      },
      '.cm-md-carousel-caption': {
        padding: '0 var(--space-4) var(--space-3)',
        textAlign: 'center',
        color: muted,
        fontSize: 'var(--text-13)',
        lineHeight: '1.45',
      },
      '.cm-md-carousel-bar': {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 'var(--space-3)',
        padding: 'var(--space-2) var(--space-3)',
        borderTop: '1px solid var(--msg-code-block-border)',
        backgroundColor: 'var(--surface-base)',
      },
      '.cm-md-carousel-meta': {
        display: 'flex',
        alignItems: 'center',
        gap: 'var(--space-2)',
      },
      '.cm-md-carousel-dots': {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
      },
      '.cm-md-carousel-dot': {
        width: '8px',
        height: '8px',
        padding: '0',
        border: '0',
        borderRadius: 'var(--radius-full)',
        backgroundColor: board,
        cursor: 'pointer',
        transition: 'width var(--motion-fast) var(--motion-ease-out), background-color var(--motion-fast) var(--motion-ease-out)',
      },
      '.cm-md-carousel-dot:hover': {
        backgroundColor: muted,
      },
      '.cm-md-carousel-dot.cm-md-carousel-dot-active': {
        width: '20px',
        backgroundColor: text,
      },
      '.cm-md-carousel-counter': {
        fontSize: 'var(--text-12)',
        fontVariantNumeric: 'tabular-nums',
        color: muted,
      },
      '.cm-md-carousel-btn': {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '28px',
        height: '28px',
        padding: '0',
        borderRadius: 'var(--radius)',
        border: `1px solid ${board}`,
        backgroundColor: 'var(--surface-elevated)',
        color: muted,
        fontSize: 'var(--text-18)',
        lineHeight: '1',
        cursor: 'pointer',
        transition: 'background-color var(--motion-fast) var(--motion-ease-out), color var(--motion-fast) var(--motion-ease-out)',
      },
      '.cm-md-carousel-btn:hover': {
        backgroundColor: 'var(--cmd-palette-item-hover)',
        color: text,
      },
      '.cm-md-carousel-btn:focus-visible, .cm-md-carousel-dot:focus-visible': {
        outline: '2px solid var(--focus-ring)',
        outlineOffset: '1px',
      },
      '.cm-md-mermaid-widget': {
        padding: '0.65em 0',
      },
      '.cm-md-mermaid-card': {
        position: 'relative',
        padding: 'var(--space-4)',
        minHeight: '40px',
        borderRadius: 'var(--radius-xl)',
        border: `1px solid var(--msg-code-block-border)`,
        backgroundColor: 'var(--msg-code-block-bg)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        overflowX: 'auto',
      },
      '.cm-md-mermaid-card.cm-md-mermaid-clickable': {
        cursor: 'zoom-in',
      },
      '.cm-md-mermaid-card.cm-md-mermaid-clickable:focus-visible': {
        outline: `2px solid var(--focus-ring)`,
        outlineOffset: '2px',
      },
      '.cm-md-mermaid-toolbar': {
        position: 'absolute',
        top: '8px',
        right: '8px',
        display: 'flex',
        padding: '2px',
        borderRadius: '9999px',
        border: '1px solid var(--msg-code-block-border)',
        backgroundColor: 'var(--msg-code-block-bg)',
        opacity: '0',
        transition: 'opacity 150ms ease',
        zIndex: '1',
      },
      '.cm-md-mermaid-card:hover .cm-md-mermaid-toolbar, .cm-md-mermaid-card:focus-within .cm-md-mermaid-toolbar': {
        opacity: '1',
      },
      '.cm-md-mermaid-toolbar-btn': {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '28px',
        height: '28px',
        padding: '0',
        borderRadius: '50%',
        border: 'none',
        backgroundColor: 'transparent',
        color: muted,
        cursor: 'pointer',
        transition: 'background-color 120ms ease, color 120ms ease',
      },
      '.cm-md-mermaid-toolbar-btn:hover': {
        backgroundColor: 'var(--cmd-palette-item-hover)',
        color: text,
      },
      '.cm-md-mermaid-toolbar-btn:focus-visible': {
        outline: `2px solid var(--focus-ring)`,
        outlineOffset: '1px',
      },
      '.cm-md-mermaid-card > svg': {
        maxWidth: '100%',
        maxHeight: '60vh',
        height: 'auto',
        width: 'auto',
      },
      '.cm-md-mermaid-card > svg.flowchart': {
        maxHeight: 'clamp(600px, 72vh, 840px)',
      },
      '.cm-md-mermaid-card.cm-md-mermaid-loading, .cm-md-mermaid-card.cm-md-mermaid-error': {
        justifyContent: 'flex-start',
        flexDirection: 'column',
        alignItems: 'stretch',
      },
      '.cm-md-mermaid-card.cm-md-mermaid-loading': {
        opacity: '0.6',
      },
      '.cm-md-mermaid-error-banner': {
        marginBottom: 'var(--space-2_5)',
        padding: 'var(--space-2) var(--space-3)',
        borderRadius: 'var(--radius)',
        border: `1px solid ${board}`,
        backgroundColor: tableBg,
        color: muted,
        fontSize: '12px',
        lineHeight: '1.5',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      },
      '.cm-md-mermaid-fallback': {
        margin: '0',
        padding: '0',
        background: 'transparent',
        color: text,
        fontFamily: CODE_FONT_STACK,
        fontSize: CODE_FONT_SIZE,
        lineHeight: '1.5',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      },
      '.cm-selectionBackground, ::selection': {
        background: 'var(--text-selection-bg) !important',
      },
      '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
        background: 'var(--text-selection-bg)',
      },
      '.cm-activeLine, .cm-activeLineGutter': { background: 'transparent' },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: text },
    },
    { dark: isDark },
  );
}

export const markdownLightEditorTheme = makeMarkdownEditorTheme(false);
export const markdownDarkEditorTheme = makeMarkdownEditorTheme(true);
