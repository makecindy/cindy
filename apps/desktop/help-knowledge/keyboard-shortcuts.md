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

- Click any shortcut badge directly to record a new combination, or click the trash button to clear it (showing **Click to set**).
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

### 打开隐私屏（macOS 14+）

按 `Control+Shift+L`，3 秒后打开隐私屏，遮住本机所有屏幕，让工作在离开后继续。
持续隐私屏沿用本机现有保护策略保持常亮，系统锁屏或遮罩结束后释放。
本机再次有键盘或鼠标输入时会触发系统锁屏，再用系统方式解锁。
此操作没有“试试看”的两分钟时限，也不改变自动离开的开关或等待时间。
首次使用须授予现有的辅助功能权限；缺少权限时不会遮屏。
可在「设置 → 键盘快捷键」修改或清除该快捷键，恢复默认会删除自定义绑定。

将语音键新设为隐私屏的默认组合时，会在注册前临时让位；失败后按原设置重新仲裁。
明确自定义的隐私屏快捷键不自动让位。快捷键页恢复全部默认只清除当前系统可用的覆盖，保留暂不可用的键供升级后继续使用。
