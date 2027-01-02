---
id: keyboard-shortcuts
title: Keyboard shortcuts and accessories
summary: Settings > Keyboard Shortcuts groups Cindy's shortcuts with search, filtering, direct keycap editing, one-click conflict replacement, terminal Ctrl priority, and Accessories setup for Work Louder keyboards and game controllers.
---
Open **Settings > Keyboard Shortcuts** (or press **Mod+/** anywhere for the live shortcut cheatsheet) to view and customize Cindy's app shortcuts. Below, **Mod** means ⌘ on macOS and Ctrl on Windows / Linux.

**Navigation & Command Palette:**

- **Command palette** — Mod+K (search sessions and commands; type `>` for commands only)
- **Run command** — Mod+Shift+P (open the command palette in command mode)
- **New session** — Mod+N
- **Search sessions** — Mod+Shift+K (expand and focus sidebar search)
- **Toggle Session Inbox** — Mod+I
- **Previous / Next session in list** — Alt+↑ / Alt+↓ (Option on macOS; yields inside code editors)
- **Next session needing attention** — Mod+U
- **Previous / Next session (history)** — Mod+[ / Mod+]
- **Quick switch to visible sessions 1–9** — Mod+1 … Mod+9 (expandable 3×3 grid in Settings)
- **Keyboard shortcut cheatsheet** — Mod+/
- **Show main window** — On macOS and Linux X11, choose a shortcut in **Settings > Keyboard Shortcuts** to enable this action. On Windows, the default is **Ctrl+Alt+C**. The shortcut brings Cindy to the front from any app and keeps your current task and draft in place. Pressing it again keeps the window visible.
- **Open settings** — ⌘, (macOS)

**Session Actions:**

- **Archive or complete session** — Mod+E (marks the current session complete in Session Inbox mode, or archives it in the regular session list; both support Undo)
- **Snooze session** — Mod+Shift+H (opens a keyboard-navigable snooze picker)
- **Edit session tags** — Mod+T
- **Delete session** — Mod+Shift+Backspace (always confirms before deleting)
- Optional (unset by default, bindable in Settings or callable from the Command Palette): **Pin or unpin session**, **Rename session**, **Mute or unmute notifications**, **Continue in new session**, **Copy session link**, **Copy conversation as Markdown**, **Open session in new window**

**Composer & Model:**

- **Focus message composer** — Mod+J
- **Switch model** — Mod+.
- **Cycle permission mode** — Shift+Tab (while the message box is focused)
- Optional (unset by default): **Toggle Plan mode**, **Toggle Fast mode**, **Increase reasoning effort**, **Decrease reasoning effort**

**Workspace & Panels:**

- **Toggle sidebar** — Mod+B
- **Toggle right sidebar** — Mod+Shift+B
- **Open terminal** — Ctrl + backtick (opens a terminal tab in the right sidebar or focuses the existing one)
- **Toggle review panel** — Mod+D (yields inside code editors)
- **Toggle file browser** — Mod+O
- **Previous / Next right sidebar tab** — macOS: ⌘⇧[ / ⌘⇧] or Ctrl+Shift+Tab / Ctrl+Tab; Windows / Linux: Ctrl+PageUp / Ctrl+PageDown or Ctrl+Shift+Tab / Ctrl+Tab
- **Reopen closed tab** — Mod+Shift+T (reopens recently closed browser, file, media preview, and review tabs in the right sidebar in reverse order; in group chats, Mod+Shift+T still toggles the topic list)
- **Screenshot (Global)** — macOS: ⌃⇧A; Windows / Linux: Alt+Shift+A
- **Open privacy screen (Global)** — macOS 14+: ⌃⌘L (see below)
- **Close tab or window** — Mod+W (system default, read-only; closes the active right-panel tab when focused there, otherwise closes the window on macOS)
- **Zoom in / Zoom out / Reset zoom** — Windows / Linux: Ctrl+= / Ctrl+- / Ctrl+0
- Optional (unset by default): **Switch split pane**, **Open browser tab**

**Documents & Built-in Browser:**

- **Find in page** — Mod+F; **Search in project** — Mod+Shift+F; **Save file** — Mod+S
- Built-in browser: **Focus address bar** Mod+L, **Browser back / forward** Alt+← / Alt+→, **Reload page** Mod+R or F5

**Customizing shortcuts & Terminal compatibility:**

- Click a shortcut to record a new combination. To clear a binding, hover over its row or focus its keycap, then select **Clear shortcut**.
- For **Show main window**, clearing the shortcut keeps it off across restarts. Select **Reset to default** on that row to restore the platform default. If another app holds the key, Cindy shows a warning in the row. You can choose a different combination there.
- If **Reset all to defaults** would enable a global shortcut that another app already uses, Cindy shows which combination is occupied and keeps your current shortcuts. Release the combination in the other app, then try the reset again.
- If you switch to an account that uses your saved **Show main window** shortcut for voice input, the keys activate voice input. Settings still shows your saved combination and lets you change or clear it. Switch back to the original account or change the voice input shortcut to use the saved combination again.
- If a new key conflicts with another rebindable Cindy shortcut, an inline bar lets you **Replace binding**, **Record again**, or **Cancel** in one click.
- Existing custom bindings and voice input shortcuts always take priority; newly added default shortcuts automatically yield rather than overwriting your setup.
- Under **Terminal & Related Input**, **Let built-in terminal receive Ctrl shortcuts first** is on by default so Shell, Vim, and Tmux keys (Ctrl+B/C/E/K/N/F/R) stay inside the terminal. **Ctrl + backtick** still opens or focuses the terminal.
- To hide or show the right sidebar, press **Mod+Shift+B**. On Windows and Linux, click outside the terminal first if terminal shortcut priority is on.
- Other shortcuts live in **Settings > Voice Input** and **Settings > General > Message input**.

**Accessories (keyboards and controllers):**

- Open **Accessories** at the top of the page. A device also gets its own entry on the main page once it's connected or turned on.
- **Work Louder Codex Micro** and **Work Louder Creator Micro 2** — open sessions from the keys and show their status with key lighting.
  - Connect with a data-capable USB cable and turn on **Enable**. Cindy uses the official Work Louder software that comes with a supported ChatGPT or Codex app, so keep one installed; close ChatGPT if it's holding the device. On macOS, allow Cindy under **Input Monitoring**.
  - **Lighting**: **Brightness** and **Auto-dim**.
  - **Agent keys**: **Session order** (**Sidebar order**, **Recent sessions**, **Priority**, or **Custom**), **Focus Cindy with a single tap**, and each key's role — a **Session key** switches sessions and shows status (only the first 6 session keys can light independently), an **Action key** runs a shortcut.
  - Also **Microphone** (separate mic keys), **Joystick** directions, **Encoder** mode (switch sessions, navigate the composer, reasoning effort, scroll, or custom), the keycap **Layout** editor, and **Reset layout**.
  - **Codex compatibility** (macOS only): **Prevent Codex from occupying the device** while Cindy runs; quit and reopen Codex to apply.
- **Xbox controller**, **PlayStation controller** (DualSense / DualShock), **Switch controller** (Switch Pro / Joy-Con), and **Generic controller** — scroll, talk, send, and switch sessions with a gamepad over USB or Bluetooth.
  - Turn on **Enable**; Cindy only listens while it's in the foreground.
  - Click a control to assign an action (a command, a skill, or **Voice input** — hold to talk, release to stop). A stick can **Scroll conversation** or use **Custom directions**. **Reset mapping** restores the defaults.

**Open privacy screen (macOS 14+):**

- **Open privacy screen** (default **Control+Command+L**: the same modifier keys as the macOS lock shortcut, with L for "lock") works even when Cindy is in the background. The privacy screen covers every display as soon as you press it, so AI can keep working while you're away.
- It only works while **Use privacy screen instead of locking** is selected in **Settings > General > When You're Away**. While another option is selected, Cindy doesn't hold the key combination, and this page says so with a link to that section.
- It stays up until someone at the computer presses a key or clicks. That locks the Mac right away; unlock with Touch ID or your password. Pressing the shortcut again counts as input too. Keys you're still holding when you press it don't count. The display stays awake while it covers, with no two-minute limit like **Try it now**.
- It needs the same Accessibility permission as the automatic privacy screen. Without it, nothing is covered and a notification explains why; clicking it opens **When You're Away** at the permission notice. On this page the shortcut also shows **Grant access**, which goes to the same place.
- **When You're Away** shows the current shortcut under **Privacy screen shortcut**, or **Not set**, once the option is on. **Change** or **Set shortcut** opens this page and starts recording right away: press the new keys, or Esc to cancel.
- Change or clear it in **Settings > Keyboard Shortcuts**. If you've already given the default combination to another shortcut or to voice input, it gives way and stays unassigned until you choose a combination.
- With the option on, the macOS lock keys also open the privacy screen first: a single tap on the **Touch ID** button, or **Control+Command+Q**. Press either again while the privacy screen is up to lock the Mac. If the privacy screen can't appear, the Mac locks as usual. Quitting Cindy or choosing another option gives both keys back to macOS.
