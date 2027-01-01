---
title: "Troubleshoot plugin and Skill loading"
description: "Check the extension type, task engine and working directory."
sidebar:
  order: 2
sources:
  - "docs/native-plugins-troubleshooting.md"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

First check whether you installed a Cindy plugin, an engine-native plugin or a Skill. Cindy plugins appear under **Plugins** in the sidebar. Native extensions load through the corresponding engine.

1. Note the engine, execution device and working directory of the original task. Check installation and enablement in that environment.
2. After changing a native extension or Skill, open a new task in the same folder with the same engine and try its command again.
3. If it still fails, record the extension name, install source, expected command, actual message and the result from the new task.
If a Cindy plugin shows **Enabled but currently unavailable** after an update or a disable attempt, quit and restart Cindy before trying again. If Cindy runs as a background service, closing the window doesn't restart that service. When Cindy started the background service itself, use **Restart background service** next to the message, or **Restart the Cindy background service** in **Settings → General → Experimental**. Cindy closes and opens again with a new background service. If sessions are running, Cindy asks before interrupting them. If the old service won't stop, Cindy stays open and tells you; try again later or restart your computer. For a background service that starts with your computer or was installed separately, restart your computer instead.

[Native plugin and Skill troubleshooting guide (Chinese)](https://github.com/makecindy/cindy/blob/main/docs/native-plugins-troubleshooting.md)
