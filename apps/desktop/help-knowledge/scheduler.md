---
id: scheduler
title: Scheduling automations
summary: Automations run a prompt (or a script) for you on a schedule, once, or on demand — open Automations in the left sidebar to create, pause, run, and review them.
---
**Automations** run a prompt for you on a schedule — recurring, once, or only when you trigger it. Open **Automations** from the top of the left sidebar (if you've customized the sidebar, it may be under **More**).

**Creating an automation:**

- Click **New Automation**. Start from a template (**Start from a template** — e.g. nightly test self-healing, PR gatekeeper, domain radar) or choose **Blank**.
- Give it a title and a **prompt**, and choose where it runs: a **project** folder (optionally an isolated **worktree**, under **Advanced**) or a plain chat with no project.
- Pick the **model** (and reasoning effort); for built-in providers the engine (Claude Code, Codex, or Pi) follows the model, and local or remote/shared plugin engines (ACP) are also supported for new-session automations (including worktrees) and temporary model switching on bound local desktop sessions. Project automations (`.cindy/automations/schedules.json`) use built-in engines only.
- **Schedule**: **Automatic** or **Manually** (runs only when you click Run now). For Automatic, choose a preset — every N minutes, hourly, daily, weekdays, weekly, or monthly — in **Cron** mode (fixed clock times) or **Relative interval** mode (waits that long after the previous run finishes). Tick **Once** to run a single time at the next scheduled slot.
- **Run session**: **New each run**, **Continuous session** (every run continues the same session), or **Bind existing session**.
- When binding an ACP companion's main conversation, leave the model override empty to use the companion's current model. Explicit overrides are rejected when saving. If a companion switches to ACP, `schedule_get` and `schedule_list` report `modelSelectionWarning` for existing incompatible bindings. Clear `modelAgentKind`, `model`, `providerId`, `effort`, and `modelAgentDeviceId` with `null` and set `fastMode` to `false` in one `schedule_update`. Ordinary desktop ACP tasks still support temporary model selection.
- Optional: **Silent run** (successful results don't notify or auto-post to Feishu, WeCom, or groups by default; if the task prompt asks to notify under specific conditions, AI can request a notification; failures still follow your notification settings, and the same error may not notify again until it recovers), send the result to a Feishu bot or WeCom group, and a **Pre-run check** — a command that decides whether a round runs or is skipped (**Generate with AI** can write it for you).
- **Execution** can also be **Script only**: run a command in a project directory without an AI turn.
- You can also ask an agent in any session to set up an automation for you.

**Managing automations:**

- The list groups automations by project and filters by status (All / Active / Paused). Find expired automations at the bottom of **All**.
- Cindy automatically removes expired personal automations and their run history after 7 days. A new edit or run restarts the 7 days. Cleanup waits for runs to finish and for you to read any failures. It keeps linked sessions and files. Paused, project-managed, and companion-managed automations are exempt.
- **Run now**, **Edit**, **Rename**, **Pause** / **Resume**, and **Delete Automation**. Deleting asks what to do with the sessions it created: keep, archive, or delete them. Pausing or deleting stops any run in progress.
- **Promote to project automation** saves an automation into the project's repository so collaborators can share it. Edit project automations through their config file. **Script only** automations stay personal, even when they run in a project directory.

**Run history:**

- Select an automation to see **Recent runs**: when each ran, its status (Success, Skipped, Aborted, Interrupted, …), duration, cost, and pre-run check output. **Open session** shows what the agent did; **Restart** re-runs, and a run record can be deleted.

**Notes:**

- Automations run locally: they only fire while Cindy is running on this computer (closing the window to the tray is fine). Runs missed while the app was closed are not made up — the next one fires at the next scheduled time. To stop the computer from sleeping, choose **Screen off, stay awake** in **Settings > General > When You're Away** (or **Use privacy screen instead of locking**, which also keeps it awake).
- Automation runs are normal sessions; in the sidebar they're grouped under the automation's name (marked "Created by automation"), with Run now / Edit / Pause there too.
- A limited number of runs execute at the same time; others show "Waiting for a slot" and start as soon as one frees up.
- If several Cindy instances share the same account data on this computer, they coordinate so a due run fires only once.
- A failing automation shows the failure in its run history but doesn't pause itself — disable a chronically failing one manually.
