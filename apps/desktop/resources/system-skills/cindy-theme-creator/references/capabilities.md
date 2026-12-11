# Theme capabilities

V2 data-only theme packages use one Host appearance service for all defaults.
Existing settings controls and approved plugin fixed operations write explicit
overrides through that same owner. Plugins do not register or supply themes.

| Result | Theme field | Boundaries and checks |
| --- | --- | --- |
| Global app colors | `colors` | Existing tokens, aliases and values; missing values use normal defaults. No arbitrary CSS or layout injection. |
| Light/dark pairing | `family`, `type` | Separate IDs, same family, at most one variant per mode. Single-mode themes remain valid. |
| Control artwork | `decorations.controls` | Choose one or more of the fixed roles below. |
| Chat frames | `decorations.chat` | `userBubble`, `attachmentChip`, `messageEdit`, `planCard`, `planStep`, `planPill` and `effortPopover` take the same nine-slice art as `composer.rest`. |
| Running indicator | `appearance.runningIndicatorStyle` | Choose `sparkle`, `orb`, `matrix`, `cat` or `ink`. The setting **Theme default** follows the active variant. |
| In-app brand artwork | `brand.icon`, `brand.logo` | Package-root-relative image paths. Icon display area 50×50, logo 110×37.5; rendering trims transparent margins. These are not native app icons. |
| UI/code/body fonts | `appearance.uiFont`, `.codeFont`, `.bodyFont` | A system `family` or bundled font `resource`, optional size/weight/style. Preserve Chinese and missing-glyph fallbacks. |
| Terminal font | `appearance.terminalFont` | Family or TTF/OTF resource and size. Weight/style are not supported here; the client rejects them. Does not change terminal color palettes or shell/session state. |
| Wallpaper/background | `appearance.wallpaper` | PNG/JPEG/WebP or MP4, visibility, blur, static/dynamic playback and optional static fallback. This is Cindy's canvas, not OS wallpaper. |
| Reading layout | `appearance.reading` | Body/code line height and maximum reading width, constrained by the containing panel. |
| Message geometry | `appearance.contentStyle` | Gap, padding and radius inside the Host's existing message regions. No unrestricted component layout. |
| Density | `appearance.density` | 0.75–1.25 multiplier for existing spacing tokens; 1 preserves default geometry. Fixed platform/editor measurements remain independent. |
| Motion | `appearance.motion` | 0–2 duration multiplier; 1 preserves defaults, 0 reduces motion. System “Reduce motion” always wins. Wallpaper playback also follows its own static/dynamic field. |
| Row hover/selected ornaments | `decorations.row` | Vector underline or frame on sidebar and settings navigation rows, with optional draw-in or fade; the selected ornament can glide between rows. Path data, numbers and colors only. |
| Composer frame | `decorations.composer` | 9-slice vector border around the message composer, at rest and focused. |
| Text selection style | `decorations.selection` | Wavy/straight underline or highlight for selected text; input fields keep the palette highlight. |
| Written signature | `decorations.signature` | Vector wordmark written once on the startup brand stage, static in the new task page lockup. Replaces those brand images where shown. |

Fonts are TTF/OTF, up to 10 MiB each. Wallpaper images are up to 20 MiB / 40
megapixels and are decoded, oriented and stripped of metadata by Cindy; MP4 is up
to 100 MiB. Check actual browser font loading and video playback as well as files.
Full limits, field names and examples are in [package format](package-format.md).

## Color and identity document

```json
{
  "id": "ce83c87b38a04d9fac05f07fefce6253",
  "name": "Mist",
  "type": "dark",
  "family": "ce660015a4dc4f0ba70cd63888b2b6db",
  "colors": {
    "surface": "#181b20",
    "text-primary": "#edf0f5",
    "text-secondary": "#b8c0cc",
    "border-default": "#424953"
  },
  "appearance": {
    "bodyFont": { "size": 16 },
    "reading": { "bodyLineHeight": 1.8 },
    "density": 0.9,
    "motion": 0.5
  }
}
```

Generate fresh IDs rather than copying these example IDs. Keep authored IDs free
of the runtime `-local` suffix. Use one shared family and another ID for light.
Brand paths and manifest resources follow the package reference.

## Control and activity decorations

Each drawing takes a numeric `viewBox`, SVG path-data strings in `paths` or
`fills`, and optional `strokeWidth` and `color` (hex or palette token). Package
authors supply artwork. Desktop controls hit testing, keyboard navigation,
confirmation, geometry and animation. Omit any role to keep its native art.

| Group | Drawing roles |
|---|---|
| `controls` inputs | `checkboxCheck`, `checkboxMixed`, `checkboxCircle`, `circleCheck`, `switchThumb`, `switchFill`, `sliderThumb`, `sliderTrack`, `sliderFill`, `sliderTick` |
| `controls` navigation and buttons | `railSelection`, `tabUnderline`, `segmentedSelection`, `primaryButton`, `sendButton`, `sendRing`, `sendStop`, `sendPlane` |
| `controls` composer | `toolbarCircle`, `toolbarFrame`, `toolbarHover`, `effortDot`, `workingDirectoryIcon`, `toolbarPlus`, `toolbarMic`, `voiceOutline`, `toolbarChevron`, `permissionAsk`, `permissionBypass`, `permissionPlan`, `permissionEdit`, `permissionAuto`, `permissionFollow` |
| `marks` | `navTick`, `planDivider`, `planProgress`, `quotaSeparator`, `planActive`, `planDone`, `planPending`, `planList`, `planExpand`, `planCollapse`, `workGroup` |
| `usage` | `statWash`, `heatmapDay`, `tokenBar`. Set `usage.style` to `watercolor` for the built-in paper textures. |
| `progress` | `plan` and `capacity` take stroked paths. The host reveals the path proportionally to the measured value. |

These groups live under `decorations`. Mark drawings may use
`texture: "watercolor"` and up to two additional drawings in `redraw` for active
gestures. The send ring accepts up to five additional drawings. Progress paths
and nine-slice frames have separate contracts.

Selected teammate cards, groups and menu options reuse `row.selected`.
For a title-width hover underline, set `row.hover.extent` to `label`. Rows with
no separate title use the full row. `devicePanel: "flat"` selects a flat device
list. `statusFont` selects `handwriting`, `ui` or `body` for Ink's fallback text.
Localized text outside the host's stroke alphabet is displayed as one complete
text run. `appearance.runningIndicatorStyle: "ink"` recommends Ink while
respecting an explicit indicator preference.

## Existing boundaries

The current Desktop loader reads loose `~/.cindy/themes/*.json` and installed
packages. Loose files are left unchanged and ignore unknown `appearance` fields;
use a v2 package for the extended appearance. A shareable result should include its
resources in a package rather than depend on absolute paths on one computer.
Discover the actual target folder through Cindy before writing user themes there.
Create editable source files in the task folder first.

Use **Create local copy**, **Open themes folder**, **Refresh** and selection when
host tools are unavailable. VS Code/Obsidian color import does not execute source
CSS or import all appearance settings. Embedded code/editor/terminal colors retain
their existing behavior; Desktop JSON is not a Mobile theme format.

Native Dock/running-window icon presets remain a separate existing setting.
V2 packages do not accept `appIcon`, region visibility, interactive plugin views,
raw SVG/CSS, or decorations outside the slots above. Temporary visibility belongs to the existing window capability, not a
theme. Do not manufacture a companion plugin to claim unsupported theme fields.
