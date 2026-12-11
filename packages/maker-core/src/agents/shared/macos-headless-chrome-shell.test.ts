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
    `/usr/bin/open -b com.google.Chrome --args --dump-dom http://127.0.0.1:3000`,
    `open "/Applications/Brave Browser.app" --args --headless --screenshot=/tmp/b.png http://127.0.0.1:3000`,
    `echo $("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom http://127.0.0.1:3000)`,
    `out="$("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/a.png http://127.0.0.1:3000)"`,
    `out=\`"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom http://127.0.0.1:3000\``,
    `cat <("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --dump-dom http://127.0.0.1:3000)`,
    `CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; out=$("$CHROME" --headless --dump-dom http://127.0.0.1:3000)`,
    `( "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png http://127.0.0.1:3000 )`,
    `eval '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=/tmp/a.png'`,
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
    ``,
  ])("leaves safe or read-only command alone on darwin: %s", (command) => {
    expect(isMacosHeadlessChromeBundleCommand(command, "darwin")).toBe(false);
  });

  it("never triggers on non-darwin platforms", () => {
    const cmd = `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/a.png http://127.0.0.1:3000`;
    expect(isMacosHeadlessChromeBundleCommand(cmd, "linux")).toBe(false);
    expect(isMacosHeadlessChromeBundleCommand(cmd, "win32")).toBe(false);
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
