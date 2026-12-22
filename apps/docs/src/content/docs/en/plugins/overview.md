---
title: "Install plugins and use Skills"
description: "Connect a service and use it from a task in your project."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/settings/SettingsView.tsx"
  - "packages/cindy-tools/src/ghost/mcpServer.ts"
  - "docs/native-plugins-troubleshooting.md"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

1. Open **Plugins** in the sidebar, then open the plugin marketplace. Browse by category, combine it with the official or community filter, or search by service name. Review the permissions on the plugin’s detail page and install it.
2. If the details page offers an account connection, open it and authorize through the service. Return to Cindy and check the selected account.
3. In your project, describe the work. For example, after connecting GitHub, name the repository and ask Cindy to read an issue. Check project plugin settings if the plugin is disabled there.
4. A Skill supplies instructions for a type of task. After installing one, use its command or describe the task in an engine that supports it.

If the capability does not appear, check the extension type, current project, enabled state and selected engine. [Troubleshoot plugin and Skill loading](/docs/en/plugins/troubleshooting/)

## Ask Cindy to uninstall a plugin

In a task, name the plugin you want removed. For another computer on the same account, name the computer and make sure remote control is enabled there. If several installations share the name, specify the source or version. Check the installation and computer shown on the confirmation card before allowing removal. You can remove bundled plugins yourself from the **Plugins** page.
