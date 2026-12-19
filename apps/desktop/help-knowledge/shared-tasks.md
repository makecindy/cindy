---
id: shared-tasks
title: Sharing a session with other people
summary: Share a session with other Cindy accounts through an invitation link (Share Session in the session menu); guests see the full history and message the same Agent. Manage sharing in Settings > Share Session; to send a copy instead, export a .cshare file.
---
**Share Session** lets people on **other Cindy accounts** join one of your sessions. They see its full history, tool results, and attachments, and can message the same Agent. The session keeps running on your computer (the "host"), using your models and connections. To use your own phone or other computers on the **same account**, you don't need sharing; see the Remote topic.

**Starting to share (host):**

- Open the session's menu (the **⋯** next to the session title, or right-click it in the sidebar) and choose **Share Session**, then **Start Sharing**. You must be signed in, and the session must be active (not archived). Sessions running on your other computers can be shared too.
- **Copy invitation** copies a message with the invitation link. Send it to your teammate. Anyone holding the link can join after signing in, with the same Agent access as you, and without needing your approval.
- There's a limit on how many guests can join a session, and on how many sessions you can host or join at once.
- By default, sharing ends automatically if the host computer stays offline. After sharing ends, start sharing again and send a new invitation link.

**Managing a shared session (host):**

- In the session menu, **Manage Sharing** has **Copy invitation**, **Manage Members…** (see members and **Remove** a guest), and **Stop Sharing**.
- On supported services, set **Offline retention (minutes)** for this session or check **Keep indefinitely**, then select **Save**. Unchecking it restores the previous duration. Zero minutes uses the default policy. While sharing is suspended, guests cannot access the session. When the original computer reconnects, existing members can resume after authorization. New members need a fresh invitation. Removing members and stopping sharing still take effect.
- Removing a guest or stopping sharing cuts off access right away and makes old invitation links invalid. The session history and the Agent's work are kept.
- Stop sharing before you archive or delete a shared session.

**Joining (guest):**

- Open the invitation link: it opens Cindy and joins you right away, then you **Enter Session**. If Cindy doesn't open, choose **Join Shared Session** and paste the link (an older invitation code also works).
- Where to find **Join Shared Session**: the **+** next to the **Share Session** group in the left sidebar (the group appears once you host or join something), or **Settings > Share Session**.
- As a guest you can send messages, add attachments, use voice input, stop the Agent, and answer the Agent's permission prompts, questions, and plan reviews. The session's Agent, model, and reasoning settings can only be changed by the host. Side chats and forking aren't available to guests.
- In the session menu, choose **Copy session link** and paste it into a session of your own. Ask Cindy to summarize the latest work, or specify how often to check for progress. Each check uses your current access to the shared session.
- Choose **Leave** to leave the session. To rejoin later, you need a new invitation link from the host.
- An invitation only works in a Cindy app that uses the same service — for example, an invitation from the Mainland China edition can't be used in the other edition.

**Settings > Share Session:**

- **Shared by Me**: every session you share (including from your other computers) — click a title to open it, **Manage** to see members and the invitation, or **Stop All Sharing**.
- **Joined by Me**: sessions you joined — click a title to open it, or **Leave**.
- **Join Shared Session** button: paste an invitation link or code.

**In the sidebar:**

- Shared sessions you host or joined appear together in the **Share Session** group. Sessions you host show a gold crown.

**Sending a copy instead of live sharing:**

- To give someone a snapshot of a session, use **Export session…** in the session menu to create a `.cshare` file (optionally password-protected). The other person imports it on their own computer and continues independently. See the Importing sessions topic.

**Notes:**

- Only invite people you trust: guests use the Agent with the session's existing permissions, tools, and plugins, and can read and change files in the session's working folder.
- Ending sharing doesn't take back anything guests already saw or downloaded.
