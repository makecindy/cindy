---
id: keyboard-shortcuts
title: Keyboard shortcuts and accessories
summary: Settings > Keyboard Shortcuts groups Cindy's shortcuts with search, filtering, direct keycap editing, one-click conflict replacement, terminal Ctrl priority, and Accessories setup for Work Louder keyboards and game controllers.
---
Open **Settings > Keyboard Shortcuts** (or press **Mod+/** anywhere for the live shortcut cheatsheet) to view and customize Cindy's app shortcuts. Below, **Mod** means ⌘ on macOS and Ctrl on Windows / Linux.

**Navigation & Command Palette:**

- **Command palette** — Mod+K (search tasks and commands; type `>` for commands only)
- **Run command** — Mod+Shift+P (open the command palette in command mode)
- **New session** — Mod+N
- **Search tasks** — Mod+Shift+K (expand and focus sidebar search)
- **Toggle Task Inbox** — Mod+I
- **Previous / Next task in list** — Alt+↑ / Alt+↓ (Option on macOS; yields inside code editors)
- **Next task needing attention** — Mod+U
- **Previous / Next task (history)** — macOS: ⌘[ / ⌘]; Windows / Linux: Alt+← / Alt+→
- **Quick switch to visible tasks 1–9** — Mod+1 … Mod+9 (expandable 3×3 grid in Settings)
- **Keyboard shortcut cheatsheet** — Mod+/
- **Show main window** — Ctrl+Alt+C on Windows or Command+Option+C on macOS brings the running Cindy window to the front from any app. Your current task and draft stay in place, and pressing it again keeps the window visible. On Linux X11, choose a shortcut in Settings to enable it.
- **Open settings** — ⌘, (macOS)

**Task Actions:**

- **Archive or complete task** — Mod+E (marks the current task complete in Task Inbox mode, or archives it in the regular task list; both support Undo)
- **Snooze task** — Mod+Shift+H (opens a keyboard-navigable snooze picker)
- **Edit task tags** — Mod+T
- **Delete task** — Mod+Shift+Backspace (always confirms before deleting)
- Optional (unset by default, bindable in Settings or callable from the Command Palette): **Pin or unpin task**, **Rename task**, **Mute or unmute notifications**, **Continue in new task**, **Copy session link**, **Copy conversation as Markdown**, **Open task in new window**

**Composer & Model:**

- **Focus message composer** — Mod+J
- **Switch model** — Mod+.
- **Cycle permission mode** — Shift+Tab (while the message box is focused)
- Optional (unset by default): **Toggle Plan mode**, **Toggle Fast mode**, **Increase reasoning effort**, **Decrease reasoning effort**

**Workspace & Panels:**

- **Toggle sidebar** — Mod+B
- **Toggle right sidebar** — Mod+Shift+B
- **Open terminal** — Ctrl+` (opens or focuses the right-sidebar terminal; works even while the terminal is focused)
- **Toggle review panel** — Mod+D (yields inside code editors)
- **Toggle file browser** — Mod+O
- **Previous / Next right sidebar tab** — macOS: ⌘⇧[ / ⌘⇧] or Ctrl+Shift+Tab / Ctrl+Tab; Windows / Linux: Ctrl+PageUp / Ctrl+PageDown or Ctrl+Shift+Tab / Ctrl+Tab
- **Screenshot (Global)** — macOS: ⌃⇧A; Windows / Linux: Alt+Shift+A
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
- Under **Terminal & Related Input**, **Let built-in terminal receive Ctrl shortcuts first** is on by default so Shell, Vim, and Tmux keys (Ctrl+B/C/E/K/N/F/R) stay inside the terminal while `Ctrl+`` still toggles the terminal panel.
- Other shortcuts live in **Settings > Voice Input** and **Settings > General > Message input**.

**Accessories (keyboards and controllers):**

- Open **Accessories** at the top of the page. A device also gets its own entry on the main page once it's connected or turned on.
- **Work Louder Codex Micro** and **Work Louder Creator Micro 2** — open tasks from the keys and show their status with key lighting.
  - Connect with a data-capable USB cable and turn on **Enable**. Cindy uses the official Work Louder software that comes with a supported ChatGPT or Codex app, so keep one installed; close ChatGPT if it's holding the device. On macOS, allow Cindy under **Input Monitoring**.
  - **Lighting**: **Brightness** and **Auto-dim**.
  - **Agent keys**: **Task order** (**Sidebar order**, **Recent tasks**, **Priority**, or **Custom**), **Focus Cindy with a single tap**, and each key's role — a **Task key** switches tasks and shows status (only the first 6 task keys can light independently), an **Action key** runs a shortcut.
  - Also **Microphone** (separate mic keys), **Joystick** directions, **Encoder** mode (switch tasks, navigate the composer, reasoning effort, scroll, or custom), the keycap **Layout** editor, and **Reset layout**.
  - **Codex compatibility** (macOS only): **Prevent Codex from occupying the device** while Cindy runs; quit and reopen Codex to apply.
- **Xbox controller**, **PlayStation controller** (DualSense / DualShock), **Switch controller** (Switch Pro / Joy-Con), and **Generic controller** — scroll, talk, send, and switch tasks with a gamepad over USB or Bluetooth.
  - Turn on **Enable**; Cindy only listens while it's in the foreground.
  - Click a control to assign an action (a command, a skill, or **Voice input** — hold to talk, release to stop). A stick can **Scroll conversation** or use **Custom directions**. **Reset mapping** restores the defaults.
