export const THEME_COLOR_VALUE_MAX_LENGTH = 512;

const COLOR_NAMES = [
  'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood',
  'cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray',
  'darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen',
  'darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue',
  'firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew',
  'hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan',
  'lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray',
  'lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue',
  'mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred',
  'midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid',
  'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple',
  'rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue',
  'slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white',
  'whitesmoke yellow yellowgreen transparent currentcolor',
].join(' ').split(' ').join('|');

const ALLOWED_CHARACTERS = /^[a-zA-Z0-9#%.,/()+*_ \t\r\n-]+$/;
const NUMBER = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?`;
const COLOR = `(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|<color>|<var>|${COLOR_NAMES})`;
const PLAIN_COMPONENT = `(?:${NUMBER}(?:%|deg|rad|grad|turn)?|none|<math>|<var>)`;
const COMPONENT = `(?:${PLAIN_COMPONENT}|alpha|[abcghlrswxyz])`;
const COMPONENTS = `${COMPONENT}(?:[ ,]${COMPONENT}){0,3}(?:/${COMPONENT})?`;
const COLOR_SPACE = '(?:srgb|srgb-linear|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz|xyz-d50|xyz-d65|lab|oklab|hsl|hwb|lch|oklch)';
const MIX_SHARE = `(?:${NUMBER}%|<math>|<var>)`;
const MIX_COLOR = `(?:${MIX_SHARE} )?${COLOR}(?: ${MIX_SHARE})?`;
const SHADOW_LENGTH = String.raw`(?:[+-]?(?:\d{1,2}(?:\.\d+)?|\.\d+|100)px|[+-]?(?:[0-5]?\.\d+|[0-6])r?em|0)`;
const SHADOW = `(?:<var>|(?:inset )?(?:${COLOR} )?${SHADOW_LENGTH}(?: ${SHADOW_LENGTH}){1,3}(?: ${COLOR})?(?: inset)?)`;

const whole = (pattern: string) => new RegExp(`^(?:${pattern})$`);

const VALUES = [
  COLOR,
  `(?:${PLAIN_COMPONENT}[ ,]${PLAIN_COMPONENT}[ ,]${PLAIN_COMPONENT}|<var>)(?:[/,]${PLAIN_COMPONENT})?`,
  `${SHADOW}(?:,${SHADOW})*`,
  `${NUMBER}(?:%|px|r?em)?|<math>`,
  String.raw`\d{1,4}(?:\.\d+)?ms|(?:\d?\.\d+|\d)s`,
  '<easing>|linear|ease|ease-in|ease-out|ease-in-out',
  'none|inherit',
].map(whole);

const isValue = (value: string) => VALUES.some(pattern => pattern.test(value));

const COMPONENT_LIST = whole(COMPONENTS);
const COLOR_ARGUMENTS = whole(`(?:from ${COLOR} )?${COMPONENTS}`);
const COLOR_SPACE_ARGUMENTS = whole(`(?:from ${COLOR} )?${COLOR_SPACE} ${COMPONENTS}`);
const MIX_ARGUMENTS = whole(`in ${COLOR_SPACE}(?: (?:shorter|longer|increasing|decreasing) hue)?,${MIX_COLOR},${MIX_COLOR}`);
const COLOR_PAIR = whole(`${COLOR},${COLOR}`);
const MATH_OPERAND = `(?:${COMPONENT}|pi|e|[+-]?infinity|nan)`;
const MATH_ARGUMENTS = whole(`(?:(?:nearest|up|down|to-zero),)?${MATH_OPERAND}(?:(?: [+-] | ?\\* ?|[/,])${MATH_OPERAND})*`);
const EASING_ARGUMENTS = whole(`${NUMBER}(?:,${NUMBER}){3}`);
const VARIABLE_NAME = /^--[a-z0-9_-]{1,64}$/;

function isVariableReference(args: string): boolean {
  const comma = args.indexOf(',');
  if (comma < 0) return VARIABLE_NAME.test(args);
  const fallback = args.slice(comma + 1);
  return VARIABLE_NAME.test(args.slice(0, comma)) && (isValue(fallback) || COMPONENT_LIST.test(fallback));
}

function reduceFunction(name: string, args: string): string | null {
  switch (name) {
    case 'var':
      return isVariableReference(args) ? '<var>' : null;
    case 'rgb': case 'rgba': case 'hsl': case 'hsla': case 'hwb':
    case 'lab': case 'lch': case 'oklab': case 'oklch':
      return COLOR_ARGUMENTS.test(args) ? '<color>' : null;
    case 'color':
      return COLOR_SPACE_ARGUMENTS.test(args) ? '<color>' : null;
    case 'color-mix':
      return MIX_ARGUMENTS.test(args) ? '<color>' : null;
    case 'light-dark':
      return COLOR_PAIR.test(args) ? '<color>' : null;
    case '': case 'calc': case 'min': case 'max': case 'clamp': case 'round': case 'mod': case 'rem':
    case 'sin': case 'cos': case 'tan': case 'asin': case 'acos': case 'atan': case 'atan2':
    case 'pow': case 'sqrt': case 'hypot': case 'log': case 'exp': case 'abs': case 'sign':
      return MATH_ARGUMENTS.test(args) ? '<math>' : null;
    case 'cubic-bezier':
      return EASING_ARGUMENTS.test(args) ? '<easing>' : null;
    default:
      return null;
  }
}

const FUNCTION_NAME_WINDOW = 16;
const FUNCTION_NAME = /[^ ,/*()]*$/;

export function isThemeColorValue(value: string): boolean {
  if (value.length > THEME_COLOR_VALUE_MAX_LENGTH || !ALLOWED_CHARACTERS.test(value)) return false;
  let rest = value.toLowerCase()
    .replace(/[ \t\r\n]+/g, ' ')
    .replace(/ ?([,/]) ?/g, '$1')
    .replace(/\( /g, '(')
    .replace(/ \)/g, ')')
    .replace(/^ | $/g, '');
  for (let close = rest.indexOf(')'); close >= 0; close = rest.indexOf(')')) {
    const open = rest.lastIndexOf('(', close);
    if (open < 0) return false;
    const [name] = FUNCTION_NAME.exec(rest.slice(Math.max(0, open - FUNCTION_NAME_WINDOW), open))!;
    const reduced = reduceFunction(name, rest.slice(open + 1, close));
    if (!reduced) return false;
    rest = rest.slice(0, open - name.length) + reduced + rest.slice(close + 1);
  }
  return isValue(rest);
}
