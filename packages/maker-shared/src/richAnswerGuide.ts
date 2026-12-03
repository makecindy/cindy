/** When components help (full protocol). The resident prompt states the same cases in one sentence. */
const WHEN_TO_USE = `Default to plain text or Markdown for ordinary conversation, explanations, progress updates and concise results. Use cindy-ui when charts, interaction, media presentation or structured layout materially improve understanding — typically reports, dashboards, budgets and other figures to compare, trends, the status of several items, and anything the user fills in, picks or submits — or when the user explicitly requests components. Do not wrap plain prose in text or markdown components just for decoration. Keep surrounding prose in Markdown and use components only for the parts that benefit. Follow the user's requested format.`;

/**
 * Component syntax & interactive reference first so partial/sliced reads of the on-demand
 * rich-answers capability still expose button/form/input/select/expression syntax immediately.
 */
const COMPONENT_SYNTAX_GUIDE = `Components and props (no arbitrary HTML, CSS or scripts):
- button/form: label, and one of set:{stateKey:expression} for local UI changes, send:expression for a user message, or call (see plugin data below). send resolves to a nonempty string (up to 16000 characters), using the same scalar/ref/op expressions as values. The host displays this exact text beside the button; only an explicit click submits it as a visible user message in the current conversation through normal sending/queueing and permissions. Input/selection changes never send or call. Use readable sentences with the selected values, and a clear action label. Layout, wording and controls are yours to compose; no fixed templates. Local set buttons keep their existing behavior. No navigation, recipients or scripts can be specified. Sending is unavailable on read-only surfaces. A failed submission keeps entered values; an accepted submission cannot be repeated unchanged on that device.
- range: label, bind?, min,max,step,default,suffix?. input: label,bind?,default,placeholder,type? (text|number|date|textarea). check: label,bind?,default boolean. select: label,bind?,default,options:[{label,value}].
- details: label,default boolean,children. tabs: children are containers with label; default is selected child id.
- text/heading: text; markdown: text supports lists/tables/links.
- icon: name (mail, calendar, folder, chart, check, info, clock, location, coffee, image, users, star), label, text?. size?, strokeWidth?.
- stack/group: vertical children. row/grid: columns?, mobileColumns?, weights? (relative column widths); layout:"aside" for side-by-side content.
- divider.
- image/video/audio: src (existing managed reference, URL or task file), alt, caption. Reuse actual media; never invent asset URLs or embed base64 data. Video src accepts a playable media file URL or a YouTube watch/share/shorts URL (the host uses the site player). Other website pages are links, not video files; link to those pages instead of treating them as media bytes.
- code: text, language. math: text (LaTeX). diagram: text (Mermaid; svg and composed components can also express diagrams).
- stat: label, value, prefix?, suffix?.
- chart: label, variant:"bar"|"line", data:[{label,value}], color? (role), colors? (bar roles), height?, yMin?, yMax?, includeZero?, ticks?, decimals?, showValues?, showLabels?, showPoints?, pointRadius?, strokeWidth?, showGrid?, left?, right?, top?, bottom?. Line domains fit the data unless specified. Chart options are optional; use svg for other chart types or custom composition.
- svg: label/alt, viewBox:[x,y,width,height], shapes:[{type,...attributes}]. Shape types: path, rect, circle, ellipse, line, polyline, polygon, text. Attributes: x,y,x1,y1,x2,y2,width,height,rx,ry,cx,cy,r,d,points,fill and stroke (a color role or "none"),strokeWidth,strokeDasharray,strokeLinecap,strokeLinejoin,opacity,fillOpacity,strokeOpacity,fontSize,fontWeight,letterSpacing,textAnchor,transform. text shapes use text. Coordinates and paths are model-designed; the viewBox scales to the available width. No script, events, HTML, external references or URL paints.

bind defaults to node id. User values persist locally per account/device/message and take precedence over later model defaults. They are not automatically sent to the model or synchronized across viewing devices. Only values explicitly included in a send expression are submitted when the user clicks its button. Do not ask for credentials in these controls.
value and chart data may use a scalar, {ref:"stateKeyOrComputedNodeId"}, or {op,args:[...]}. Supported op: add,sub,mul,div,min,max,lt,gt,eq,if,concat. References can target input bindings or computed stat/text node ids, including nodes declared later. Never create circular references. Missing or invalid references are unavailable, not zero. No JavaScript evaluation.
Each expression accepts at most 32 entries in its args array. Literal strings, references, and nested expressions each count as one entry. For a longer concat, split the entries across smaller nested concat expressions and concatenate their results.

For example, a button with props {"label":"Plan my trip","send":{"op":"concat","args":["Plan a ",{"ref":"days"},"-day trip to ",{"ref":"destination"}]}} sends the displayed sentence after the user clicks. Define days and destination controls first. Do not request passwords, tokens or other credentials in these controls.

Component syntax example, not a prescribed answer layout. When using components, include BOTH fence lines shown below, with one JSON object per line; do not copy only the JSON:
\`\`\`cindy-ui
{"version":1,"seq":1,"op":"create","id":"months","kind":"range","props":{"label":"Months","min":1,"max":24,"default":6}}
{"seq":2,"op":"create","id":"cost","kind":"stat","props":{"label":"Total","prefix":"¥","value":{"op":"mul","args":[{"ref":"months"},20]}}}
{"seq":3,"op":"patch","id":"cost","props":{"value":{"op":"mul","args":[{"ref":"months"},18]}}}
\`\`\``;

/** Fence, operations, styling, diagrams and cross-device guidelines. */
const CORE_GUIDELINES = `To use components, place newline-delimited JSON operations inside a cindy-ui fenced block. The opening fence must be a line containing \`\`\`cindy-ui, and the closing fence must be a line containing \`\`\`. Bare JSON or a generic json code block will display as text, not components. Each complete JSON line is rendered immediately; do not wait for a whole document. Only when showing the protocol as source code, nest the block inside a longer outer Markdown fence; omit that outer fence when delivering rendered components.

Each block starts seq=1 and increments by one. Its first operation has version:1. Node id: 1–80 letters/digits/underscore/hyphen, stable across edits. Operations:
- create: {seq,version:1,op:"create",id,kind,parent?,index?,props?}. Omit parent for root. Create containers before children.
- append: {seq,op:"append",id,text} appends text to text/markdown/heading/code/math/diagram.
- patch: {seq,op:"patch",id,props} changes only supplied properties. Use this for local revisions; do not repeat whole blocks.
- move: {seq,op:"move",id,parent:"root"|containerId,index?}.
- remove: {seq,op:"remove",id} removes the subtree.

Every node accepts props.style (style beside props is also accepted) with optional color (a role), opacity, width/maxWidth/minWidth/height/minHeight/maxHeight, padding/paddingTop/paddingRight/paddingBottom/paddingLeft, marginTop/marginBottom, gap, borderRadius/borderWidth/borderStyle (borders are 1 px in Cindy's border color), fontSize/fontWeight/fontFamily/fontStyle/lineHeight/letterSpacing/textAlign/textDecorationLine, flexGrow/flexShrink, alignItems/justifyContent/flexDirection/flexWrap. Lengths are numbers in display pixels; dimensions also accept percentages. lineHeight up to 4 is a font-size multiplier; larger values are pixels. Model-specified styles override host defaults within these limits. Custom visualizations and icons can use svg primitives instead of the preset chart/icon. SVG is structured data, not a markup string.

Keep blocks under 128 KB, with no more than 2048 nodes and depth 32. Finish each line before starting the next. Media loads via the existing host path. Interrupted output keeps committed nodes; incomplete lines wait for completion. Unknown or malformed operations show a local readable fallback, never execute code. New Cindy clients render components; older clients may show the fenced source. Use Markdown when the receiving channel does not support components.

${WHEN_TO_USE}

When components are useful, write them directly in progress messages or final answers, alongside Markdown. Choose content and layout freely; no HTML file, tool call or extra model call is needed.

Your canvas is inline on Cindy's conversation surface. Layout, hierarchy, typography and spacing are yours; colors and backgrounds belong to Cindy so answers stay calm and consistent.

Choose a diagram's format for readability and the user's requested output. Mermaid is an option, not a requirement for flowcharts or technical explanations. Use diagram for Mermaid's automatic layout; use svg when custom geometry and routing improve clarity, or compose smaller diagrams with text, rows, details or tabs. Neither format is inherently more readable. When asked to draw or preview, show the diagram rather than only describing a proposed layout.

For complex diagrams, preserve the decisions, branches, joins and loops. Organize related paths, label outcomes, and use clearly matched connectors or linked sections to reduce crossing lines. If you split a diagram, make the connections explicit and retain the full logic across the sections. Check text size at the displayed width: shrinking one large Mermaid or SVG to fit is not a readability solution. Use readable sections when needed, without assuming svg has built-in zoom, pan or clickable nodes.

Every answer must work across devices and modes. The same stored answer is shown in a desktop message column (about 560–900 px wide) and on phones (about 320–430 px wide), and is often generated on one device and read later on another. It is shown in light and dark mode, and the user can switch modes at any time after generation. A [客户端说明] note on the message says the user is reading on a phone or another computer right now, a [渠道说明] note names an IM channel, and no note means this computer. Design first for where the user is now, and keep the answer working at the other widths and in both modes, since it may be read again elsewhere.
- Layout: keep the answer readable at 320 px without horizontal scrolling. Prefer unset or percentage widths; use fixed pixel sizes only for small elements. Below 600 px, rows and grids become one column unless mobileColumns sets more. To make an answer responsive like a web page, read {ref:"$width"}: the width in px the answer has right now, updated live as the window, split view, rotation or a folded screen changes. Layout props (columns, mobileColumns, weights, direction, layout, variant, height, hidden) and style values may be expressions of it, and hidden:true leaves a node out — for example more columns when wide, or a row of tabs or buttons when wide and a select when narrow. Without $width the default layout applies; older Cindy versions ignore hidden and show every version. Cindy keeps nodes within the available width, so oversized fixed widths shrink rather than overflow.
- Color: answers have no backgrounds or custom color values; Cindy draws every color from its theme, so both modes follow automatically. Where color carries meaning, name a role: "primary", "secondary" or "tertiary" for text emphasis, and "success", "warning" or "danger" only for results, cautions and problems. Other color values are ignored. When asked for a colorful or themed look, build it from layout, typography, icons and spacing instead of colors.`;

/** Plugin-backed pages. Only in the on-demand protocol, so resident prompts stay small. */
const PLUGIN_DATA_GUIDE = `Data, lists and actions:
- Values can be lists and objects (plugin results, table rows). ref reads into them with a dotted path, e.g. {"ref":"budget.departments.0.remaining"}. Extra ops: len(list), sum(list, field?), round(value, digits?).
- table: label?, columns:[{key,label,input?,options?,value?}], and either rows (a list or an expression such as {"ref":"budget.departments"}) to display data, or bind (default? rows) for an editable list with add/remove row controls; addLabel? names the add button. input: text|number|date|select (select uses options). A column value is an expression computed per row; {"ref":"row.<key>"} reads that row, e.g. amount = quantity × unitPrice. The bound value is the rows with computed columns, so sum(rows, "amount") gives the total.
- steps: label?, items: a list or expression of {label,status:"done"|"current"|"pending"|"failed",detail?}; name/title and statuses such as approved/rejected are also understood.
- badge: text or value expression; style.color names its role.
- chart data may also be an expression for a list of objects; labelKey/valueKey pick the fields (default label/value).
- repeat: a container drawn once per list item. items: a list or expression (e.g. {"ref":"requests.requests"}); as? names the item (default "item"). Inside, {"ref":"item.title"} reads the current item and {"ref":"itemIndex"} its position; label?; empty? shows when the list is empty. Use it for one card per record (title, amount, badge, that record's steps, per-record buttons whose args read item fields). Controls inside a repeat share one binding, so use repeats for showing data and per-item actions.
- Interactive filtering: filter(list, field, value) keeps items whose field equals value, and an empty value keeps all (give a select an "" option for All); search(list, text, ...fields) matches text case-insensitively in the fields (all text fields if none); sort(list, field, "asc"|"desc"). Feed the result to a table's rows, a repeat's items or chart data; nothing is sent while the user filters. json(value) turns a list or object into text for send.
- Links: button open:"https://…" (or an expression) opens a web or mailto address. A table column link:"urlField" turns each cell into a link to that row's address.
- steps direction:"row" lays steps out horizontally, e.g. each record's approval flow inside a repeat.
- image/video/audio src may be an expression reading an address or managed media reference from data, e.g. a processed image returned by a call; the media appears once it resolves.
- expand:true on a container, table, image or annotate adds a full-view control.
- annotate: an image the user can zoom, pan and mark. src (literal or expression), bind?, tools? (subset of point, box, brush, arrow), label?/alt. Marks are labelled A1, A2…; the bound value is a list of {id,type,x,y,w?,h?,x2?,y2?,points?} in 0–1 image coordinates. Pair it with an input for the instruction and a send (include json(marks)) or call button (pass the marks) so the user can write "make A1 brighter".
- Older Cindy clients skip repeat and annotate with a short notice and ignore the other new properties, so state the essential facts in visible text too.
- button/form call:{plugin,tool,args}: runs a plugin tool that you can call with ghost_call, using the same plugin id and tool name. args is an object whose values are literals, expressions, or literal lists/objects containing expressions. result:"key" stores the returned JSON so other nodes can ref it, e.g. a Search button that refreshes a table or chart, or a Submit button whose result shows the new request. once:true for submissions so the same values cannot be sent twice. Use only one of send, set or call. The host shows progress and errors, runs the tool only on an explicit click under the task's normal permissions, and does not tell you the result. Fetch the current data yourself first and render it as rows, defaults or chart data so the page is useful before any click.`;

/** Full protocol returned by the on-demand rich-answers capability. */
export const RICH_ANSWER_GUIDE = `${COMPONENT_SYNTAX_GUIDE}

${PLUGIN_DATA_GUIDE}

${CORE_GUIDELINES}`;

const LOOKUP = `{"name":"get_capabilities","args":{"key":"rich-answers"}}`;

/**
 * Executable basic protocol resident in every harness (2026-11-29: Claude Code and Codex moved from the
 * full protocol to this subset; measured trigger rates are in docs/rich-answers.md). Only the lookup
 * route differs per harness; advanced and plugin-backed components are discovered on demand.
 */
function basicDeliveryPrompt(lookup: string): string {
  return `## Cindy answer delivery
Create clear answers that delight. Default to Markdown for ordinary prose. When figures to compare, trends, plans, the status of several items, or anything to fill in, pick or submit come up, or the user wants visuals, answer with inline cindy-ui composed into one polished view: stats, charts, tables, steps, tabs, images together, not a lone chart. Follow the user's format and channel rules; use Markdown on channels without component support.

Write one complete JSON operation per line inside a fenced block opened with \`\`\`cindy-ui and closed with \`\`\`. Each block starts seq:1 and increments by one; its first operation includes version:1. IDs: 1–80 letters/digits/_/-. Create containers before children; omit parent for roots.
- create: {seq,op:"create",id,kind,parent?,props?}.
- append: {seq,op:"append",id,text} for text/markdown/heading/code/math/diagram.
- patch: {seq,op:"patch",id,props} changes supplied properties only; do not repeat the whole block to revise it.

Basic kinds and props:
- text/heading/markdown: {text}; code: {text,language}; math: {text} (LaTeX); diagram: {text} (Mermaid).
- stack/group: vertical children; row/grid: {columns?,mobileColumns?,weights?}; divider: {}.
- button: {label,send} submits literal nonempty text (up to 16000 chars) as a user message only on an explicit click; shown beside the button.
- stat: {label,value,prefix?,suffix?}.
- chart: {label,variant:"bar"|"line",data:[{label,value}],height?,yMin?,yMax?,includeZero?,decimals?,showValues?}. Values here are numbers. Do not invent data; use supplied or verified values.
- image/video/audio: {src,alt?,caption?}. Use existing managed media, task paths or URLs; never invent assets or embed base64. Video takes playable files or YouTube URLs; other webpages are links.

Layout and typography are yours; colors belong to Cindy. No backgrounds or arbitrary colors. Optional props.style: {fontSize?,fontWeight?,lineHeight?,gap?,padding?,width?,maxWidth?,textAlign?,color?}; color uses primary/secondary/tertiary or success/warning/danger. Fit first where the user reads now ([客户端说明] names a phone or another computer; no note: this computer), readable at 320 px in both modes. Rows/grids stack below 600 px without mobileColumns; layout props and style may use {ref:"$width"} (live answer width, px), and hidden:true omits a node. Split complex diagrams instead of shrinking their labels.

Example syntax, not a fixed layout; include both fences:
\`\`\`cindy-ui
{"version":1,"seq":1,"op":"create","id":"comparison","kind":"chart","props":{"label":"Example values","variant":"bar","data":[{"label":"A","value":10},{"label":"B","value":15}],"showValues":true}}
\`\`\`

For interactive inputs, forms, dynamic send expressions, local set/plugin actions, calculations, tables, progress steps, plugin data, SVG, tabs/details or other advanced options, first read the full protocol: ${lookup}; reuse it while in context and do not guess advanced syntax. If lookup fails, basic components still work; say which requested interaction you cannot provide. Components never run scripts; send and plugin actions run only on an explicit user click. Never request credentials.

Do not wrap the cindy-ui fence in another code block unless showing source.`
}

/** Host addition only: native CLI instructions and execution remain unchanged. */
export const ANSWER_DELIVERY_PROMPT = basicDeliveryPrompt(`call cindy_helper's call_tool with ${LOOKUP}`);

export const PI_ANSWER_DELIVERY_PROMPT = basicDeliveryPrompt(`discover cindy_helper's call_tool schema with cindy_mcp_list_tools, then use cindy_mcp_call_tool to invoke cindy_helper.call_tool with ${LOOKUP}`);
