---
title: "Install plugins and use Skills"
description: "Connect a service and use it from a task in your project."
sidebar:
  order: 1
sources:
  - "apps/mobile/src/plugins/PluginAlertBell.tsx"
  - "apps/mobile/src/plugins/PluginPage.tsx"
  - "apps/desktop/src/main/cindy-brain/mobilePageService.ts"
  - "apps/desktop/src/renderer/components/settings/McpServerDialog.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/PluginAudiencePicker.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/ImportAudienceEmails.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/audienceEmailImport.ts"
  - "apps/desktop/src/renderer/components/settings/SettingsView.tsx"
  - "packages/cindy-tools/src/ghost/mcpServer.ts"
  - "docs/native-plugins-troubleshooting.md"
verified: 2026-12-27
verifiedRevision: e6b1c3cf459d05c8dddc49f9e6aef7e1107d0732
---

1. Open **Plugins** in the sidebar, then open the plugin marketplace. Browse by category, combine it with the official or community filter, or search by service name. Review the permissions on the plugin’s detail page and install it.
2. If the details page offers an account connection, open it and authorize through the service. Return to Cindy and check the selected account.
3. In your project, describe the work. For example, after connecting GitHub, name the repository and ask Cindy to read an issue. Check project plugin settings if the plugin is disabled there.
4. A Skill supplies instructions for a type of task. After installing one, use its command or describe the task in an engine that supports it.

If the capability does not appear, check the extension type, current project, enabled state and selected engine. [Troubleshoot plugin and Skill loading](/docs/en/plugins/troubleshooting/)

## Get plugin alerts on your phone

Turn on **Message and session notifications** in Cindy and allow Cindy notifications on your phone. Open a plugin that supports unread alerts, tap the bell at the top right, and choose **Continue**. Tap the bell again to turn off alerts for this plugin on this phone.

The notification keeps the plugin name and message private. Tap it to open **Plugins**, then look for the unread indicator. Several updates close together may trigger a single alert. If you don’t see the bell, check that both Cindy apps are up to date and the plugin supports unread alerts.

## Sign in to a custom MCP service

On the computer that runs the tools, open **Settings → External tools**. Add or edit an HTTP or SSE service. Leave the token blank and omit the Authorization header. You can keep other headers. Choose **Save and sign in with OAuth** or, on an existing entry, **Authorize** / **Sign in again**. Complete authorization in your browser. The service must advertise OAuth resource metadata and support dynamic client registration. The entry shows whether OAuth is connected or sign-in is required again; choose **Disconnect** to remove stored OAuth credentials without deleting the service configuration. If access is revoked, sign in again from the entry.

## Import email addresses for an organization plugin

When publishing a plugin on desktop or editing **Visibility** in a published plugin’s details, choose **Specific departments and members**. If you already have a selection, click **Add**. Choose **Import emails** and paste the addresses or select a CSV or XLSX file up to 1 MB. Only the first worksheet is read. If the file has multiple columns, name the target column **Email**.

Review the new addresses and any skipped entries. You can have up to 500 email addresses in total. Click **Add emails** to keep your existing selections and add the new addresses. Confirm the selection, then save or confirm publication. Members who join the organization later with these addresses will also see the plugin.

## Ask Cindy to uninstall a plugin

In a task, name the plugin you want removed. For another computer on the same account, name the computer and make sure remote control is enabled there. If several installations share the name, specify the source or version. Check the installation and computer shown on the confirmation card before allowing removal. You can remove bundled plugins yourself from the **Plugins** page.
