import assert from "node:assert/strict";
import ts from "typescript";
const preload = "apps/desktop/src/preload/preload.ts";
const profile =
  "apps/desktop/src/renderer/components/settings/UserProfileCard.tsx";
const sidebar =
  "apps/desktop/src/renderer/components/sidebar/UserInfoSection.tsx";
export const targets = [preload, profile, sidebar];
const hint =
  "(window.electronAPI as typeof window.electronAPI & { cloudIdentityManaged?: boolean }).cloudIdentityManaged === true";
function once(code, before, after) {
  assert.equal(
    code.split(before).length,
    2,
    `Cloud identity integration changed: ${before}`,
  );
  return code.replace(before, after);
}
export function transformCloudIdentitySource(code, file) {
  if (!targets.includes(file)) return null;
  assert.ok(
    !code.includes("cloudIdentityManaged"),
    "Cloud identity overlay must not be injected twice",
  );
  if (file === preload)
    return once(
      code,
      "  platform: process.platform,",
      "  platform: process.platform,\n  cloudIdentityManaged: process.platform === 'linux' && process.argv.includes('--cindy-cloud-main-window'),",
    );
  code = `const cloudIdentityManaged = () => ${hint};\n${code}`;
  if (file === profile) {
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
    const guards = [];
    function visit(node) {
      const expr = ts.isJsxExpression(node) && node.expression;
      if (
        expr && ts.isBinaryExpression(expr) &&
        expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        /^mode\s*===\s*["']cloud["']$/.test(expr.left.getText(source))
      ) {
        const group = expr.right.getText(source);
        if (/\bhandleLogout\s*\(/.test(group) && /\bopenAddAccount\s*\(/.test(group))
          guards.push(expr.left.end);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    assert.equal(guards.length, 1, "Cloud identity integration changed: account actions");
    const [end] = guards;
    return code.slice(0, end) + " && !cloudIdentityManaged()" + code.slice(end);
  }
  code = once(
    code,
    "        {renderSavedAccountItems()}",
    "        {!cloudIdentityManaged() && renderSavedAccountItems()}",
  );
  code = once(
    code,
    "        {mode === 'cloud' &&\n        accountsReadyForOwner &&",
    "        {mode === 'cloud' && !cloudIdentityManaged() &&\n        accountsReadyForOwner &&",
  );
  return once(
    code,
    "        {mode === 'local' ? (",
    "        {mode === 'local' && !cloudIdentityManaged() ? (",
  );
}
