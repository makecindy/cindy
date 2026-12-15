const BARE_INVOKE_LINE_RE = /^invoke[ \t]+name="[^"\n]{1,128}"[ \t]*>/m;
const PARAMETER_LINE_RE = /^<?parameter[ \t]+name="[^"\n]{1,128}"[ \t]*>/m;

const DSML_OPEN = '<\uFF5C{1,2}DSML\uFF5C{1,2}[ \t]?';
const DSML_CLOSE = '</\uFF5C{1,2}DSML\uFF5C{1,2}[ \t]?';
const DSML_INVOKE_RE = new RegExp(`${DSML_OPEN}invoke[ \t]+name="[^"\n]{1,128}"[^\n>]{0,256}>`);
const DSML_PARAMETER_RE = new RegExp(`${DSML_OPEN}parameter[ \t]+name="[^"\n]{1,128}"[^\n>]{0,256}>`);
const DSML_PARAMETER_CLOSE_RE = new RegExp(`${DSML_CLOSE}parameter>`);
const DSML_INVOKE_CLOSE_RE = new RegExp(`${DSML_CLOSE}invoke>`);

export interface LeakedToolMarkupHit {
  category: 'invoke-with-parameter' | 'dsml-invoke-with-parameter' | 'dsml-closing-tail';
}

export function detectLeakedToolCallMarkup(rawText: string): LeakedToolMarkupHit | null {
  if (!rawText || rawText.length < 16) return null;
  const invoke = BARE_INVOKE_LINE_RE.exec(rawText);
  if (invoke && PARAMETER_LINE_RE.test(rawText.slice(invoke.index + invoke[0].length))) {
    return { category: 'invoke-with-parameter' };
  }
  const dsmlInvoke = DSML_INVOKE_RE.exec(rawText);
  if (dsmlInvoke && DSML_PARAMETER_RE.test(rawText.slice(dsmlInvoke.index + dsmlInvoke[0].length))) {
    return { category: 'dsml-invoke-with-parameter' };
  }
  const dsmlParameterClose = DSML_PARAMETER_CLOSE_RE.exec(rawText);
  if (
    dsmlParameterClose &&
    DSML_INVOKE_CLOSE_RE.test(rawText.slice(dsmlParameterClose.index + dsmlParameterClose[0].length))
  ) {
    return { category: 'dsml-closing-tail' };
  }
  return null;
}
