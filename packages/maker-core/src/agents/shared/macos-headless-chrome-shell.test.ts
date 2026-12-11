import { describe, expect, it } from "vitest";

import { classifyShellCommand } from "./auto-review.js";
import {
  isMacosHeadlessChromeBundleCommand,
  SHELL_MACOS_HEADLESS_CHROME_DENIAL_CODE,
  SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON,
} from "./macos-headless-chrome-shell.js";

describe("isMacosHeadlessChromeBundleCommand", () => {
  it.each([
    `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png file:///tmp/page.html`,
    `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --disable-gpu --window-size=1280,800 --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `/Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --headless=old --print-to-pdf=/tmp/out.pdf file:///tmp/doc.html`,
    `'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' --headless --dump-dom http://localhost:5173`,
    `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --screenshot=/tmp/out.png http://127.0.0.1:8080`,
    `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --print-to-pdf=/tmp/out.pdf file:///tmp/a.html`,
    `"/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary" --headless=new --screenshot=/tmp/c.png https://example.com`,
    `"/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta" --headless --dump-dom http://127.0.0.1:3000`,
    `"/Applications/Chromium.app/Contents/MacOS/Chromium" --headless=new --screenshot=/tmp/c.png file:///tmp/x.html`,
    `"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" --headless --screenshot=/tmp/b.png file:///tmp/x.html`,
    `"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" --headless=new --print-to-pdf=/tmp/e.pdf file:///tmp/x.html`,
    `CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"\n"$CHROME" --headless=new --screenshot=/tmp/out.png file:///tmp/a.html`,
    `export CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; "\${CHROME}" --headless --print-to-pdf=/tmp/a.pdf http://127.0.0.1:3000`,
    `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \\\n  --headless=new \\\n  --screenshot=/tmp/out.png http://127.0.0.1:3000`,
    `python3 -c 'import subprocess; subprocess.run(["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--headless=new", "--screenshot=/tmp/a.png", "http://127.0.0.1:3000"])'`,
    `node -e 'const b = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; require("child_process").execFileSync(b, ["--headless", "--screenshot=/tmp/a.png", "http://127.0.0.1:3000"])'`,
    `rg foo src && "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `ssh remote 'true' && "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless`,
    `printf '%s' foo; env "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --screenshot=/tmp/a.png`,
    `bash -lc '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless'`,
    `open -a "Google Chrome" --args --headless=new --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `open -na "Google Chrome" --args --headless --print-to-pdf=/tmp/a.pdf file:///tmp/x.html`,
    `open -a"Google Chrome" --args --headless=new --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `open -na"Google Chrome" --args --headless --print-to-pdf=/tmp/a.pdf file:///tmp/x.html`,
    `/usr/bin/open -b com.google.Chrome --args --dump-dom http://127.0.0.1:3000`,
    `/usr/bin/open -nbcom.google.Chrome --args --dump-dom http://127.0.0.1:3000`,
    `open "/Applications/Brave Browser.app" --args --headless --screenshot=/tmp/b.png http://127.0.0.1:3000`,
    `open -i -a "Google Chrome" --args --headless --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `open -i "/Applications/Google Chrome.app" --args --headless --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `open -o -a "Google Chrome" --args --headless --dump-dom http://127.0.0.1:3000`,
    `open --stdin /dev/null --stdout /tmp/out.txt --stderr /tmp/err.txt --arch arm64 --env FOO=1 -a "Google Chrome" --args --headless`,
    `open --stdin=/dev/null --env=FOO=1 -a "Google Chrome" --args --headless`,
    `open -- "/Applications/Google Chrome.app" --args --headless`,
    `APP="Google Chrome"; open -a "$APP" --args --headless --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `APP="/Applications/Google Chrome.app"; open "$APP" --args --headless --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `BID=com.google.Chrome; open -b "$BID" --args --dump-dom http://127.0.0.1:3000`,
    `CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; open -a "$CHROME" --args --headless`,
    `APP="Google Chrome"; FLAG="--headless=new"; open -a "$APP" --args "$FLAG" http://127.0.0.1:3000`,
    `APP_DIR="/Applications/Google Chrome.app"; "$APP_DIR/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png`,
    `echo $("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom http://127.0.0.1:3000)`,
    `out="$("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/a.png http://127.0.0.1:3000)"`,
    `out=\`"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom http://127.0.0.1:3000\``,
    `cat <("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom http://127.0.0.1:3000)`,
    `CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; out=$("$CHROME" --headless --dump-dom http://127.0.0.1:3000)`,
    `APP="Google Chrome"; out=$(open -a "$APP" --args --headless --dump-dom http://127.0.0.1:3000)`,
    `( "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png http://127.0.0.1:3000 )`,
    `("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png) >/dev/null 2>&1`,
    `(rg foo src && "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png)`,
    `! ("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless)`,
    `{ "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png; }`,
    `{\n  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png\n}`,
    `{ echo hi; "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless; }`,
    `{ APP="Google Chrome"; open -a "$APP" --args --headless; }`,
    `{ { "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless; }; }`,
    `{ ("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless); }`,
    `echo "#notacomment" && "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless`,
    `echo foo#bar $("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom http://127.0.0.1:3000)`,
    `echo \${#HOME} $("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless)`,
    `echo hi # comment\\\n"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless`,
    `echo \`echo hi # comment\` && "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless`,
    `eval '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png'`,
    `APP="Google Chrome"; eval 'open -a "$APP" --args --headless'`,
    `bash <<'EOF'\n"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png\nEOF`,
    `cat <<'EOF' | bash\n"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png\nEOF`,
    `cat <<EOF\n$("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom http://127.0.0.1:3000)\nEOF`,
    `cat <<'EOF' > /tmp/note.txt\nsafe\nEOF\n"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless`,
  ])("blocks macOS desktop Chrome bundle headless invocation: %s", (command) => {
    expect(isMacosHeadlessChromeBundleCommand(command, "darwin")).toBe(true);
  });

  it.each([
    `/Users/dash/Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell --headless --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `"/Users/dash/Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" --headless=new --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --version`,
    `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --remote-debugging-port=9222 --user-data-dir=/tmp/profile`,
    `open -a "Google Chrome" http://127.0.0.1:3000`,
    `open -na "Google Chrome" --args --remote-debugging-port=9222`,
    `open -a "Google Chrome for Testing" --args --headless --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `open --env CHROME="/Applications/Google Chrome.app" -a Safari --args --headless`,
    `APP="Google Chrome"; APP="Google Chrome for Testing"; open -a "$APP" --args --headless`,
    `APP="Google Chrome"; unset APP; open -a "$APP" --args --headless`,
    `CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; env -u CHROME bash -c '"$CHROME" --headless'`,
    `CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; env -i bash -c '"$CHROME" --headless'`,
    `APP="Google Chrome"; open -a '$APP' --args --headless`,
    `APP="Google Chrome"; APP=$(echo Safari); open -a "$APP" --args --headless`,
    `echo ok # $("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom http://127.0.0.1:3000)`,
    `echo ok # \`"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless\``,
    `echo ok; # $("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless)`,
    `rg foo src # $("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless)`,
    `rg '$("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless)' src`,
    `echo "$(echo ok # "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless\n)"`,
    `echo \`echo ok # "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless\``,
    `printf '%s\\n' '$("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless)' > fixture.txt`,
    `ssh remote 'echo $("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom http://localhost:3000)'`,
    `echo "$(printf '%s' '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless')"`,
    `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --version && npx playwright screenshot --screenshot=/tmp/a.png`,
    `CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; "$CHROME" --version`,
    `CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; chrome-headless-shell --headless --screenshot=/tmp/a.png http://127.0.0.1:3000`,
    `rg "Google Chrome.app/Contents/MacOS/Google Chrome.*--headless" apps packages`,
    `grep -rn "Google Chrome.app/Contents/MacOS/Google Chrome" scripts`,
    `git commit -m "block /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless --screenshot"`,
    `git log --grep="--headless" --oneline`,
    `cat docs/headless-chrome-notes.md`,
    `sed -n '1,40p' packages/maker-core/src/agents/shared/macos-headless-chrome-shell.ts`,
    `printf '%s\n' '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless' > test-fixture.txt`,
    `ssh remote '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom http://localhost:3000'`,
    `/usr/bin/ssh remote '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless'`,
    `CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; printf '%s' "$CHROME" --headless`,
    `CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; CHROME=chrome-headless-shell; "$CHROME" --headless`,
    `export EXAMPLE='"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless'`,
    `node -e 'console.log("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--headless")'`,
    `sh -${"c".repeat(4000)}! '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless'`,
    `git commit -m "$(cat <<'EOF'\nfix: block "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png (don't pollute Dock)\nEOF\n)"`,
    `cat <<'EOF' > notes.md\n"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png\nEOF`,
    `cat <<EOF\n"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png\nEOF`,
    `cat <<-'EOF'\n\t"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless\n\tEOF`,
    `bash <<'EOF'\n# "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless\nEOF`,
    ``,
  ])("leaves safe or read-only command alone on darwin: %s", (command) => {
    expect(isMacosHeadlessChromeBundleCommand(command, "darwin")).toBe(false);
  });

  it("never triggers on non-darwin platforms", () => {
    const cmd = `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/a.png http://127.0.0.1:3000`;
    expect(isMacosHeadlessChromeBundleCommand(cmd, "linux")).toBe(false);
    expect(isMacosHeadlessChromeBundleCommand(cmd, "win32")).toBe(false);
  });

  it("stays linear and bounded on deeply nested unclosed command substitutions and oversized inputs", () => {
    const nestedUnclosed = `echo ${'$("$('.repeat(25)}`;
    const heredocNested = `cat <<'EOF'\n${'$("$('.repeat(40)}\nEOF`;
    const massiveUnclosed = `echo ${'$("$('.repeat(400)}`;
    const oversized = `${"a".repeat(70_000)} "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless`;

    const startedAt = performance.now();
    expect(isMacosHeadlessChromeBundleCommand(nestedUnclosed, "darwin")).toBe(false);
    expect(isMacosHeadlessChromeBundleCommand(heredocNested, "darwin")).toBe(false);
    expect(isMacosHeadlessChromeBundleCommand(massiveUnclosed, "darwin")).toBe(false);
    expect(isMacosHeadlessChromeBundleCommand(oversized, "darwin")).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(200);
  });

  it("never auto-approves macOS headless Chrome in classifyShellCommand and gives actionable guidance", () => {
    expect(
      classifyShellCommand(
        `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/a.png file:///tmp/x.html`,
        ["/repo"],
        { platform: "darwin" },
      ),
    ).toBe("prompt");

    expect(SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON).toContain(
      SHELL_MACOS_HEADLESS_CHROME_DENIAL_CODE,
    );
    expect(SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON).toContain("cindy_browser");
    expect(SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON).toContain('action="render"');
    expect(SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON).toContain("render_pdf");
    expect(SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON).toContain("chrome-headless-shell");
  });
});
