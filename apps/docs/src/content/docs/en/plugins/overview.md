---
title: "Install plugins and use Skills"
description: "Connect a service and use it from a task in your project."
sidebar:
  order: 1
sources:
  - "apps/mobile/src/plugins/PluginSetupNativeForm.tsx"
  - "apps/desktop/src/renderer/components/sidebar/SidebarNavigationCustomize.tsx"
  - "apps/desktop/src/renderer/components/sidebar/SidebarTopNav.tsx"
  - "apps/desktop/src/renderer/components/settings/McpServerDialog.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/PluginAudiencePicker.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/ImportAudienceEmails.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/audienceEmailImport.ts"
  - "apps/desktop/src/renderer/components/settings/SettingsView.tsx"
  - "packages/cindy-tools/src/ghost/mcpServer.ts"
  - "docs/native-plugins-troubleshooting.md"
verified: 2026-12-29
verifiedRevision: e094eb4403b67a0498009d766c9f9a295cf2b722
---

1. Open **Plugins** in the sidebar, then open the plugin marketplace. Browse by category, combine it with the official or community filter, or search by service name. Review the permissions on the plugin’s detail page and install it.
2. If the details page offers an account connection, open it and authorize through the service. Return to Cindy and check the selected account. If the plugin setup card on your phone reports a lost connection when you return, wait for your phone to reconnect to the same computer. Tap **Retry** and authorize again.
3. In your project, describe the work. For example, after connecting GitHub, name the repository and ask Cindy to read an issue. Check project plugin settings if the plugin is disabled there.
4. A Skill supplies instructions for a type of task. After installing one, use its command or describe the task in an engine that supports it.

If the capability does not appear, check the extension type, current project, enabled state and selected engine. [Troubleshoot plugin and Skill loading](/docs/en/plugins/troubleshooting/)

## Pin a plugin in the desktop sidebar

1. In the expanded sidebar, open **More → Customize**. Make sure the plugin’s main view is checked, then select the pin icon beside it.
2. Select **Done** to save. Up to three plugins stay below **New** as you scroll. Other sidebar entries keep their order.
3. To return a plugin to its original place, go back to **Customize**, select its pin icon again, then select **Done**. Select **Cancel** to leave the saved layout unchanged. **Reset to default**, followed by **Done**, clears all pins and restores the default sidebar layout.

If a pinned plugin becomes unavailable, it keeps its pin unless you need its slot for a new pin.

## Sign in to a custom MCP service

On the computer that runs the tools, open **Settings → External tools**. Add or edit an HTTP or SSE service. Leave the token blank and omit the Authorization header. You can keep other headers. Choose **Save and sign in with OAuth** or, on an existing entry, **Authorize** / **Sign in again**. Complete authorization in your browser. The service must advertise OAuth resource metadata and support dynamic client registration. The entry shows whether OAuth is connected or sign-in is required again; choose **Disconnect** to remove stored OAuth credentials without deleting the service configuration. If access is revoked, sign in again from the entry.

## Import email addresses for an organization plugin

When publishing a plugin on desktop or editing **Visibility** in a published plugin’s details, choose **Specific departments and members**. If you already have a selection, click **Add**. Choose **Import emails** and paste the addresses or select a CSV or XLSX file up to 1 MB. Only the first worksheet is read. If the file has multiple columns, name the target column **Email**.

Review the new addresses and any skipped entries. Use the page controls to review long lists. The limit is 5,000 unique addresses, including those already selected. Click **Add emails** to keep your existing selections and add the new addresses. Confirm the selection, then save or confirm publication. Members who join the organization later with these addresses will also see the plugin.

## Ask Cindy to uninstall a plugin

In a task, name the plugin you want removed. For another computer on the same account, name the computer and make sure remote control is enabled there. If several installations share the name, specify the source or version. Check the installation and computer shown on the confirmation card before allowing removal. You can remove bundled plugins yourself from the **Plugins** page.
