export const MAIN_PREFIX = 'apps/desktop/src/main/';
export const SOURCE_RE = /\.(ts|tsx|mts|cts)$/;
const TEST_RE = /(^|\/)(__tests__|__mocks__|__fixtures__)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.d\.ts$|(^|\/)test-utils?\//;

export const isTestPath = (rel) => TEST_RE.test(rel);
export const isMainSource = (rel) => rel.startsWith(MAIN_PREFIX) && SOURCE_RE.test(rel) && !isTestPath(rel);
