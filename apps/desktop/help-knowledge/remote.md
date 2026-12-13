---
id: remote
title: Remote workspaces and device control
summary: Develop on one computer and test on another, control a computer from your phone, use Remote Desktop, run agents over SSH, or manage local app connections in Settings > Remote Connection.
tab: remote-control
---
**Settings > Remote Connection** has three parts: **My devices** (control your other signed-in devices, or let them control this one), **SSH remote hosts** (run an agent on another machine), and **Local App Connections**.

**SSH remote hosts:**

- **Add** opens "Add a remote machine": alias, optional display name, hostname (IP or domain), user, port (default 22), and authentication — **SSH agent (recommended)**, optionally pinned to one key, or an **Identity file** (encrypted keys aren't supported; use ssh-agent for those). Optionally turn on **Route agent traffic via proxy** (a Cindy-managed tunnel back to your local proxy, or your own proxy URL reachable from the remote).
- Hosts from your `~/.ssh/config` show up automatically (their connection details are read-only in Cindy); the refresh icon (**Reload ~/.ssh/config**) re-reads the file. **Manage keys** lets you browse, generate, or unlock SSH keys; **Setup key** helps install a key on a host.
- Imported hosts use the **local SSH key agent (`ssh-agent`)** by default. Terminal `ssh` may read an `IdentityFile` directly, so a successful terminal connection does not guarantee the agent is ready for Cindy. Start the agent on the computer running Cindy, load the required key with `ssh-add`, and check it appears in `ssh-add -l`. This is a local key service, separate from Claude Code, Codex, or Pi on the remote host.
- If your SSH config sets `IdentityAgent`, Cindy uses that configured endpoint. An unset environment variable, an empty endpoint, or an unavailable endpoint needs to be corrected there; checking the default agent alone may not diagnose that connection.
- Each host has **Connect** / **Disconnect**, **Auto-connect** (connect when Cindy starts), **Edit**, and **Remove**. Status reads Disconnected / Connecting… / Authenticating… / **Ready**.
- Once a host is Ready, **Show agent setup** lets you **Install** / **Reinstall** / **Uninstall** Claude Code, Codex, and Pi on it, **Sync auth** (copy your local Codex sign-in to the remote), and run a **Quick test** prompt.
- To work on the remote: on the new-session page, open the project picker and choose **Add remote project**, pick the host under **Remote hosts (SSH)**, then choose (or create) a folder. Claude Code, Codex, and Pi can all run over SSH; if the agent isn't installed on the host yet, Cindy installs it automatically when you send the first message. Agent setup also has **Start a remote Codex session** (working directory defaults to `~`; you're asked before a missing directory is created). The session appears in your sidebar like any other, but its agent runs **on the remote machine**.
- Models that only work locally (e.g. Ollama) or subscription-direct models may not be available in SSH sessions; Cindy AI works.
- The agent's built-in **SSH commands** tool (Settings > Tools) reuses these **same** hosts — if it reports a host isn't found, add it here first.

**My devices (shown when you're signed in):**

- **No manual pairing** — every device signed into the **same Cindy account** appears automatically (this is how the phone app connects to your computer). If none appear, sign in with the same account on the other device.
- The **top card is this device**: rename it, see its connection status, and the switch **"Allow same-account devices to control this machine"** (no per-connection approval; a visible indicator shows while it's being controlled, and you can disconnect at any time).
- Below it, **Allow remote desktop** lets your signed-in devices view and operate all apps on this computer (device control must also be on). On macOS this needs Screen Recording and Accessibility permission; on Windows, **Lock screen control** additionally needs administrator authorization.
  On macOS 27.3 and later, the Accessibility link opens **System & App Protection Override**. Select the running copy of Cindy, review its scope with ⓘ, or use + to add that exact app. Remote keyboard and mouse need **Control Your Entire Mac and All Apps** (when adding with +, **Override System Protections**): if Cindy may control only chosen apps, macOS blocks all remote keyboard and mouse input, and Settings says so. Full control allows access to all apps and data. Cindy checks the input helper again when you return.
- **Allow remote sleep and restart** (also shown once device control is on) lets your signed-in devices put this computer to sleep or restart it after a second confirmation. Waking it over the network (Wake-on-LAN) doesn't need this.
- Each **other device** shows what each side may do as two rows of toggle buttons: **I can — Control it** (you control that device) and **It can — Control this device** (it controls this computer). Each is independent; tap to turn it on or off. Rename and delete are on the card too. Desktops also have a **Remote desktop** button to open their screen. Phones can control this computer but can't be controlled.
- While another device is connected, a "<device> is connected to Cindy" notice appears on this computer with a **Revoke** button (with several devices, **View** opens this page). A revoked device can't reconnect until you restore its access here.

**Using another computer:**

- On the new-session page, the **Device** picker chooses which computer the session runs on. The sidebar's device scope menu shows sessions from your other computers.

**Develop on a Mac and test on Windows:**

- Keep both computers online under the same account. Enable **Allow same-account devices to control this machine** on Windows and check **I can > Control it** for that computer on the Mac. When available, `list_machines` reports which computers are reachable. It does not confirm screen access or computer automation permissions.
- On the Mac, start a task with the Windows computer selected. Choose a folder on Windows. Selecting a device does not copy a project. For example, give the task a repository URL accessible from Windows and a pushed commit to build in a fresh folder. Ask it to report the computer name, actual commit, test results and output path in that task. The files stay on Windows.
- Command-line tests can run with Remote Desktop off. For Cindy to interact with a window, check **Settings > Automation > Computer automation** on Windows, complete driver setup and keep the window visible. The task on Windows can check local automation status and permissions if the computer tool is available. For manual checks, open **Remote Desktop** from the Mac and operate the window yourself.

**What a controlling device can and can't do:**

- A controlling device (like the phone app, which is control-only — it has no local agent of its own) can drive sessions: create / close / fork them, send and steer input, approve prompts, switch model / effort / permission mode, rewind, manage collaboration workers and Automations, and read session / message lists.
- It can **not** touch sign-in or API keys, change the controlled computer's global settings, trigger updates, or open local shell / file dialogs there. A new remote session's working directory must be currently accessible on the controlled computer; disconnected network drives are rejected.

**Local App Connections:**

- Lists other local apps you've allowed to use Cindy's models and agent capabilities (Cindy keeps the provider credentials). Revoke a single connection, or all of them, here.

**Notes:**

- Remote project sessions **can** be the lead in a collaboration workflow — workers then run on the same remote host (see the Collaboration topic).
- To keep a computer reachable while you're away, choose **Screen off, stay awake** in **Settings > General > When You're Away** (or **Use privacy screen instead of locking**, which also keeps it awake).
- Device control works only between devices on the **same account**; the relay just routes between them — your session data isn't stored on it.
