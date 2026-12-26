---
id: computer-use
title: Browser, computer, and Android automation
summary: Settings > Automation controls the agent browser, access to this computer, macOS permissions, and Android devices connected over ADB.
tab: computer-use
---
**Settings > Automation:**

- **Browser automation** (on by default) — gives agents a dedicated browser, separate from your everyday one.
  - **Automation browser target**: **Standalone external browser** (the default — a separate Chrome window with its own "Cindy" profile, so it never touches your normal tabs, bookmarks, or sign-ins) or **Sidebar embedded browser** (the agent works in browser tabs in the right sidebar). The two keep separate sign-ins. If the embedded browser loses its connection, use **Reconnect Browser** / **Recover Browser**.
  - With the external browser, click **Open agent browser** to sign in to sites once; the agent keeps that session afterward. If no browser is found, **Download Chrome**.
  - **Use my browser logins** (external browser only) — lets the agent open sites with your signed-in Chrome, Edge, or Brave accounts. Cindy asks you to confirm first; on macOS it also needs **Full Disk Access**. Turning it off deletes the copied logins.
  - This switch applies to the project of the session you came from (or to new-session defaults if there isn't one).
- **Computer automation** (off by default) — lets agents see windows, read the UI, click, and type in local apps. It's powered by the open-source **CUA Driver**, which Cindy installs the first time you turn it on.
  - On macOS it needs **Accessibility** and **Screen Recording** for CuaDriver; Cindy walks you through granting them (**Grant**, **Recheck**). macOS may still ask for extra confirmation for a specific app or action later — approve those only when you've just started a computer-use task.
    On macOS 27.3 and later, review **CuaDriver** in **System & App Protection Override** and grant Screen Recording separately. Review the access macOS describes before deciding. If you choose specific apps, the Agent can operate only those; for any other app it stops and tells you which one to allow. Apps set to **Ask First** show a macOS prompt the first time the Agent reaches them.
  - Windows needs no extra permission; keep the target app visible on the active desktop. On Linux, the desktop session must allow window inspection and input automation.
  - **Check for updates** / **Update** keeps the driver current (you may need to re-grant permissions after an update).
- **Android automation** (off by default) — lets agents inspect and operate a connected Android phone over ADB. Cindy prepares ADB for you. To connect: use a data-capable USB cable, enable **Developer options** and **USB debugging** on the phone, keep it unlocked, allow the debugging prompt, then click **Recheck**. Pick a default **Device** (or **Auto**) and, if needed, a custom ADB path.
- Computer and Android automation settings apply across all projects on this computer. New sessions use the current settings. Supported running sessions pick up changes when idle or on the next turn.

**Using automation from a remote task (developing on one computer and testing on another):** choose **Remote Desktop** when you need to see the screen, sign in, or interact directly. Choose a remote task — pick the target computer under **Device** on the new-session page, or have the agent call `send_to_session` with that device — when the agent on the target computer should check out, build, test, and run computer automation there. On Windows, computer automation is off by default, needs no extra system permission, and follows the session update timing above. If the session does not support automatic tool updates, start a new session to pick up the change. If a step needs your manual sign-in or input, switch to **Remote Desktop** or help on the target computer. A remote task runs on the target computer and does not inherit paths from the source computer; its results and files stay there, and the controlling side can view returned remote files and images in the conversation. Source code and build output currently have to be checked out from a Git repository the target computer can reach or synced another external way — local files are not carried along with the message. See the remote topic for setup.
