---
id: memory
title: Memory across conversations
summary: Settings > Personalization > Memory — the "Cindy" switch (on by default) turns on Cindy memory, shared by Claude Code, Codex, Pi, and plugin ACP agents; it keeps memories about you (used in every project and shared with buddies) and memories per project (one repository or folder each). View Memories on the Cindy row lets you read, search, edit and delete them. Replies that read or saved memories show notes you can open in place to inspect, edit, or delete the memory on this computer or a linked computer. While Cindy is on, no other memory switches are shown; when it is off, Claude Code and Codex rows appear and those two use their own native memory.
tab: personalization
---
Memory lets the agents carry context across your conversations — facts about you, your projects, and how you like to work. Cindy manages memory for every agent — Claude Code, Codex, Pi, and plugin ACP agents — so normally there is a single switch.

**Where it lives:**

- Settings > Personalization > **Memory**.

**The "Cindy" switch (default ON):**

- Turning **Cindy** on enables **Cindy memory**, a shared memory for ordinary sessions — Claude Code, Codex, Pi, and plugin ACP agents draw on the same memory.
- Cindy memory has two kinds:
  - **About you** — things about you that hold everywhere (how to address you, your language, general preferences and corrections). It applies in **every project**, and buddies can also read and update it.
  - **Per project** — things that belong to one project (decisions, constraints, where to find references). There is one memory per **repository** — sessions started in any subfolder, worktree, or submodule of the same repository share it — or, outside a repository, per **folder**. Projects on an SSH host are kept per host and remote path.
- A session that isn't tied to a project (a one-off conversation) only uses the About you memory. Orca collaboration Workers can read memory but don't write to long-term memory directly.
- While Cindy is on, the built-in (native) memories of Claude Code and Codex aren't used, and their rows are **not shown** — there is nothing else to set.

**Per-agent native memory (shown only when the Cindy switch is OFF):**

- Turn **Cindy** off and two more rows appear: **Claude Code** and **Codex**, each with its own switch and clear button. They control that agent's own native memory, and both are on by default — so turning Cindy off doesn't mean "no memory"; it means each of those agents remembers things its own way.
- Turn Cindy back on and the two rows are hidden again; your choices for them are kept.
- **Pi** and plugin ACP agents have no separate native memory row: they use Cindy memory when Cindy is on, and no memory when it is off.

**Viewing, editing and deleting what Cindy remembers:**

- On the **Cindy** row, click **View Memories** to open **Saved Memories**.
- Pick what to look at in the selector at the top: **About you** first, then each project that has memories (folder name, with its path — and the host for SSH projects — and the number of memories).
- Memories are grouped as About you / Your preferences / Projects / References, each with its title and first lines. Use the search box to find one.
- Click a memory to read it in full. **Edit** changes its title or content and saves automatically; **Delete** removes it after a confirmation.
- If a session updated the same memory after you opened it, your edit isn't written over it: you're shown the latest content and choose **Use latest** or **Keep my changes**.
- This page also works while the Cindy switch is off — saved memories can still be viewed, edited and deleted.
- Edits and deletions are picked up by the next agent session; a session that is already running keeps the memory list it started with.

**Tidy Cindy memory:**

- The **Tidy Cindy memory** switch (on by default, shown while Cindy memory is on) tidies **About you** and project memories on the schedule chosen under **Memory & skill tidying**. **Tidy now** runs it at any time. With the switch off, neither touches these memories.
- It merges duplicates, moves memories saved in the wrong place, keeps only the newer decision when it plainly replaces an older one, and removes project notes whose own text shows they have ended. Anything unclear is left as it is, and rules about what Cindy may do on its own are never changed.
- Every change is listed for 30 days under **Tidying record**. **View changes** shows the text before and after, and **Undo** puts the originals back, unless the memory was edited since. Memories you put back aren't tidied again until you change them.
- Memory content goes to the provider of the model in use, and tidying may use quota. Providers shared by other people are never used for this, and a Claude subscription alone can't run it: sign in to Cindy or add another model provider.
- The tidying record is in the desktop app; the mobile app can't show it yet.

**Memory read and saved notes under a reply:**

- **Remembered: …** — appears under a reply when that turn saved or updated a memory.
- **Read N memories** — a collapsed grey line that appears under a reply when that turn read saved memories; click it to expand the titles and scopes.
- Click a saved or read memory item to **open it right inside the conversation** — view the full content, edit it, or delete it without leaving the session (on local desktop sessions, you can also jump straight to **Saved Memories**).
- This works on **this computer**, across **your own linked computers (remote control)**, and in the **mobile app**, reading and updating the memory stored on the computer running that session. If that computer runs an older version of Cindy, the panel prompts you to update it.
- In a **shared session**, guests see memory notes as plain text and cannot open them. Cindy hides the titles of account-level "About you" memories.
- Guests use the permission mode the host selected for the task, including **Full access**. Cindy memory tools still require the host's confirmation. If the engine cannot request that confirmation in the selected mode, those tools are unavailable during the guest's turn.

**Clearing memories:**

- The clear button (eraser icon) on the **Cindy** row deletes all Cindy memories — the About you memory and every project's. Buddies' project memories and the files in your projects aren't affected. To remove a single memory instead, use **View Memories** or click the note under a reply.
- The clear button on the **Claude Code** or **Codex** row (shown while Cindy is off) deletes all of that agent's own memories. Memories it saved while you used it outside Cindy may be deleted too.
- When you've changed the switches, a **Custom** badge and a **Restore default** button appear next to the Memory title; it restores the switches (not the memories).
- Clearing asks for confirmation and can't be undone.

**Buddies and memory:**

- A buddy shares your **About you** memory (when Cindy memory is on) and also keeps its own project-specific memory. To see or edit a buddy's own memory, open its chat, click its name / avatar at the top to open its settings, and choose **Memory**. Clicking an "About you" memory note inside a buddy's chat opens that memory in place; clicking a buddy's own memory note opens the buddy's Memory page.

**What memory is, what it isn't:**

- It's the agents' **long-term memory across sessions** — notes about you and your projects.
- It's **not** the chat history of a session (that is always saved with the session).
- It's **not** your custom instructions in Personalization (those are standing instructions you write; memory is what the agents record).
- To make the agent remember something specific, just tell it in the chat (for example "remember that we use pnpm in this repo").

**Notes:**

- After changing a memory switch you usually need to **start a new session** for it to take effect; running sessions keep the setting they started with (running Codex sessions switch after their current turn finishes).
- Memory and these switches belong to your signed-in account on each computer. Memory is stored locally on the computer where the session runs and doesn't automatically sync across computers, though you can view and edit a linked computer's memories from your other devices.
