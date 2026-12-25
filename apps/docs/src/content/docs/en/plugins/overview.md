---
title: "Install plugins and use Skills"
description: "Connect a service and use it from a task in your project."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/settings/McpServerDialog.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/PluginAudiencePicker.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/ImportAudienceEmails.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/audienceEmailImport.ts"
  - "apps/desktop/src/renderer/components/settings/SettingsView.tsx"
  - "packages/cindy-tools/src/ghost/mcpServer.ts"
  - "docs/native-plugins-troubleshooting.md"
verified: 2026-12-24
verifiedRevision: 6d42a675787c9ddb1896aa755f147a135e2a057c
---

1. Open **Plugins** in the sidebar, then open the plugin marketplace. Browse by category, combine it with the official or community filter, or search by service name. Review the permissions on the plugin’s detail page and install it.
2. If the details page offers an account connection, open it and authorize through the service. Return to Cindy and check the selected account.
3. In your project, describe the work. For example, after connecting GitHub, name the repository and ask Cindy to read an issue. Check project plugin settings if the plugin is disabled there.
4. A Skill supplies instructions for a type of task. After installing one, use its command or describe the task in an engine that supports it.

If the capability does not appear, check the extension type, current project, enabled state and selected engine. [Troubleshoot plugin and Skill loading](/docs/en/plugins/troubleshooting/)

## Sign in to a custom MCP service

On the computer that runs the tools, open **Settings → External tools**. Add or edit an HTTP or SSE service. Leave the token and headers blank and choose **Save and sign in with OAuth**. Complete authorization in your browser. The service must advertise OAuth resource metadata and support dynamic client registration. If access is revoked, repeat these steps.

## Sign in to an MCP service configured in Codex or Claude Code

This applies to services you added directly to the configuration of Codex or Claude Code. Services you added in Cindy settings don't show this notice. To sign in to those again, go to **Settings → External tools**.

When Codex or Claude Code reports that one of these services needs you to sign in, a notice appears in the desktop sidebar and in the affected session on your phone. Choose **Sign in**, then finish in the browser on the computer that runs the session. If the notice asks you to start a new session, start one to use the service. If there is no **Sign in** button, follow the instructions in the notice.

## Import email addresses for an organization plugin

When publishing a plugin on desktop or editing **Visibility** in a published plugin’s details, choose **Specific departments and members**. If you already have a selection, click **Add**. Choose **Import emails** and paste the addresses or select a CSV or XLSX file up to 1 MB. Only the first worksheet is read. If the file has multiple columns, name the target column **Email**.

Review the new addresses and any skipped entries. You can have up to 500 email addresses in total. Click **Add emails** to keep your existing selections and add the new addresses. Confirm the selection, then save or confirm publication. Members who join the organization later with these addresses will also see the plugin.

## Ask Cindy to uninstall a plugin

In a task, name the plugin you want removed. For another computer on the same account, name the computer and make sure remote control is enabled there. If several installations share the name, specify the source or version. Check the installation and computer shown on the confirmation card before allowing removal. You can remove bundled plugins yourself from the **Plugins** page.
