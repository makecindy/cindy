---
id: import-sessions
title: Importing sessions from other AI coding tools
summary: Import local history from 21 AI coding tools (Claude Code, Codex, Pi, Antigravity, Cursor, GitHub Copilot, Cline/Roo/Kilo, Goose, Amp, T3 Code, Orca, Paseo, and more) or a shared .cshare file from Settings > Session Import.
tab: import
---
If you already have sessions in other AI coding tools on this computer, Session Import brings them into Cindy so they show up in the sidebar and can continue seamlessly.

**Supported local tools (21 sources):**

- **Native continuation:** Claude Code, Codex, Pi (original transcripts continue natively in the same harness).
- **IDE & CLI tools:** Antigravity, Cursor (CLI & IDE Composer), GitHub Copilot (CLI & VS Code Chat), Gemini CLI, OpenCode, Windsurf, Cline, Roo Code, Kilo Code, Goose, Amp (local cached threads only; credentials are never read), Qwen Code, Kimi, WorkBuddy / CodeBuddy, DeepSeek.
- **Multi-agent shells:** T3 Code, Orca, Paseo (threads backed by local Claude Code or Codex transcripts are automatically deduplicated so the same work is never imported twice).

**Importing local history:**

- Open **Settings > Session Import** (or import recent active sessions during the Get-Started Guide).
- Cindy performs a read-only scan of standard local history locations. Click **Rescan** to refresh at any time.
- Filter by **Source**, **Time range** (All time / Last 7 days / Last 30 days), or search by title and folder. Use the quick-select chips to select the last 7 days or only sessions whose original folder still exists.
- Tick individual sessions or a whole project group, then click **Import**. Progress runs in the background so you can leave the page and return anytime.
- **Continuation harness:** Claude Code, Codex, and Pi continue natively; Antigravity and DeepSeek sessions prefer their matching local ACP plugin engine when installed and enabled; other tools continue with your selected local plugin engine or built-in harness via a structured handoff.

**Importing a shared session (.cshare):**

- Click **Import from .cshare…** on the same page, or drag a `.cshare` file onto the Cindy window.
- If the file is encrypted, enter the password from the sender. Then review the preview, choose the matching working directory on this computer, and optionally create it in a worktree.
- If the same session already exists here, you can **Overwrite & import** or cancel.
- To create a `.cshare` file yourself, open a session's menu (right-click it in the sidebar, or use its ⋮ menu) and choose **Export session…**. You can protect the file with a password, or switch the format to **Markdown text** to save your messages and AI replies as a `.md` file. Exporting a collaboration lead includes its workers. Sessions that run on a remote machine or another device can't be exported.

**Notes:**

- Importing local history is **one-way and non-destructive**: the original files stay where they are, and credentials/secrets are never read.
- Sessions that Cindy itself ran (including after engine switches, compactions, or Orca Worker runs), temporary folders, internal agent sub-sessions, and already-imported sessions are hidden by default.
- You can continue imported sessions just like any other Cindy session.
- Only import shared files from people you trust. The imported history can influence the agent, and a continued session can still read and write local files and run commands.
