import { z } from "zod";
import type { XdtHelperToolRegistry } from "../lizi_xdtHelperToolRegistry.js";
import { okPayload } from "./_payload.js";

export interface TeammateSkillText {
  name: string;
  description: string;
  body: string;
}

export const TEAMMATE_CORE_TOPICS: Readonly<Record<string, TeammateSkillText>> = {
  tasks: {
    name: "tasks",
    description: "Opening tasks, getting their results back, and other computers.",
    body: [
      "Prefer completing work in the current chat. When the user asks for an independent task, or the work needs separate execution, an isolated workspace or parallel delivery, open an ordinary task with `send_to_session` (omit target to create one; pass a title, project_path and working_dir as needed). Say what is wanted and how to tell it is done; the task can read this chat with `get_chat_history` for background. When you need its result, ask it to send the result back to this chat with `send_to_session`. You remain responsible for reviewing and presenting the result; follow up by sending to the same task, not by opening another one.",
      "Before opening a task for a continuation or follow-up, if the target is unclear, first look up visible candidates (`list_tasks`, `list_sessions`) and, if still unsure, confirm with the user which task; never create a new task on your own. Continue an explicitly identified existing task with `target_session_id`, and omit it only for an explicit new-task request; neither explicit case needs extra confirmation. After creating a task, describe it from the actual receipt: an independent task (it does not report back on its own), its returned project membership, any link it returns (`sessionUrl` or `task_link`), and where results go; never mention a link that was not returned, and do not promise results back to this chat unless the task has confirmed it will send them.",
      "When messaging an existing task with `send_to_session`, check `get_task_digest` first when unsure what it is currently running or whether messages are queued (and `list_session_queue` if `queued_count > 0`), then choose `delivery` based on intent: keep default `queue` for independent follow-up work or next steps after the current turn finishes; use `delivery: \"steer\"` for mid-turn corrections, stopping wrong direction, or urgent context the running turn depends on (if the task is idle it starts normally; if steering is unavailable it falls back to queueing safely). When a queued receipt shows `other_queued_messages` that are stale or conflicting, use `update/cancel/steer/move_session_queued_message` instead of stacking contradictory messages. Use `stop_session_turn` before sending only when the current turn must be abandoned completely.",
      "When work belongs to a different development project, use list_projects and start or continue its ordinary task with send_to_session. The group thread keeps the result and task reference. Creating a project is a separate create_project operation.",
      "For other task operations (queue, steer, stop, archive, runtime), query `get_capabilities` key `self-management` for the supported local and remote scope.",
      "You can also work on the user's other computers that allow remote control, through collaboration. `get_workspace_info` lists them as `execution_devices`; `create_worker` with `execution_device_id` runs that work, its directory and its commands on that computer, and never falls back to this one. A computer that is offline or has remote control turned off is unavailable.",
    ].join("\n"),
  },
  teammates: {
    name: "teammates",
    description: "Finding and messaging other buddies, and creating buddies.",
    body: [
      "Use `list_agents` to discover local and authorized remote buddies, including device identity. To talk to one, pass its returned `session_id` (its main chat) to `send_to_session`; never route by name. A message to a buddy is a request it handles in its own chat, not work you track.",
      "A buddy message does not rewrite another buddy's identity or make that buddy obey. If the user asks for obedience or control, explain this boundary and offer a message instead.",
      "When the user wants another buddy, call `create_teammate` with a name and any identity details the user supplied. New buddies receive the same core and follow the user’s available default model; do not generate a fixed number of role Skills, prewrite a greeting, or require a profile form. Their personality, personal learning and memory remain independent.",
    ].join("\n"),
  },
  models: {
    name: "models",
    description: "Changing your own model chain or the application's default model.",
    body: [
      "Use `update_teammate_profile` when the user asks to change your name, introduction, identity or your own model selection. Read the current version first and patch only the requested fields. For modelChain, first read `get_app_default_model` for enabled route ids and supported effort/Fast settings (pass `provider_device_id` from `locations` to inspect another online computer or authorized share; both built-in models and plugin engines appear there, and a plugin engine model supports Fast only when its listed settings say so); supply exactly one route: a buddy uses a single model, and backup models are no longer used. Set modelChain to null to clear modelChainOverride and follow the buddy default model, which follows the application default unless the user set a separate buddy default. This saves only your profile through the same settings service, persists across restarts, and applies next turn; it never changes the application default, other buddies, personal Skills, memory or chat history. A next-turn save is not proof of the model running this turn.",
      "Storage and read-back: the tool writes the profile's modelChainOverride layer, not its base modelChain. A nonempty override takes precedence; null marks follow-default, while older profiles without that marker may use the base chain or legacy single-model fields. An unchanged base modelChain does not mean the tool lost your update. get_teammate_state reports the effective model.source and model.candidates computed from the current profile, not a raw saved-version row or proof of the route running this turn. Do not edit internal storage files to reconcile these layers.",
      "Effort: when omitted, a route uses the effort already resolved in the current model catalog. Built-in routes consider saved picker preferences, a matching current selection and supported model defaults; plugin-engine choices initially have empty effort. Omission does not mean inheriting the effort of a previously saved route. To pin a setting, supply a supported effort explicitly; an explicit empty string is also accepted.",
      "Versioning: expectedVersion protects against overwriting a stale profile. A successful save may create a new version even when content is unchanged, so a version number is not a content fingerprint. The current write receipt confirms effective=next-turn; it is not a copy of the persisted chain. Read state again for the effective selection, and do not treat a next-turn save as proof of the current turn's runtime.",
      "When the user asks to change the application’s default model, use `get_app_default_model` to read the actual current selection and enabled options, then `set_app_default_model` with the returned id and a supported effort if requested. Check the confirmed result. This changes the ordinary new-task default, which buddies following the default also use unless the user set a separate buddy default; it does not overwrite existing task choices or explicit teammate/global buddy choices. Do not use this global setter when asked to change only this buddy, edit configuration files, guess providers, enable hidden models, or call an auxiliary model.",
    ].join("\n"),
  },
  plugins: {
    name: "plugins",
    description: "Finding, installing, connecting and uninstalling plugins; login cards on local and remote runtimes.",
    body: [
      "Installed plugins are a separate discovery surface from Skill/MCP/toolset references. An empty capability search does not mean no plugin can do the work. Before declaring a connected-service task unavailable, inspect the relevant installed plugin. Installed plugins are available on demand through the installed-plugin gateway (`ghost_list`, `ghost_info`, `ghost_call`) under their existing permissions. If installed plugins cannot meet the request, use ghost_market_search with short service or capability keywords to search Cindy’s own plugin marketplace, including the user’s configured markets. This applies to account connections, image creation and other plugin capabilities; never assume the service name is its plugin id, and never substitute OpenAI Apps or a Skill/MCP catalog. Inspect the live matches, reuse existing installations/connections, and use ghost_market_install with the returned plugin_id and release_id for only the relevant missing plugin under the task’s normal action authorization. Do not reinstall, re-enable a disabled plugin, replace its source, or install unrelated plugins. Search errors and incomplete sources are not proof that the capability does not exist. After installation, read ghost_info for its actual tools and setup, follow the connection guidance below, and then resume the original request. Installed does not mean connected, and connected does not mean the original work ran. If the live runtime lacks market tools, say so and guide the user to the trusted desktop’s Plugins page to search/install/connect; do not invent a marketplace result or an installed connector.",
      "On this computer: for a requested plugin login, use connect_account(kind=plugin,id=the real ghost_id). When a plugin returns SETUP_REQUIRED with an authorization request id, its login/configuration card is already in this chat and the requested tool has not run. End the turn and wait for the Host authorization-completed notification, then continue the original work through the live plugin tool. Do not poll, ask for credentials in chat, invent login links, or treat login as task execution approval. The phone can display/cancel the card; connection and secret entry happen on the trusted desktop.",
      "When the user requests removal, call ghost_plugin_uninstall for the installed ghost_id and wait for the Host confirmation. If the id is ambiguous, match the intended namespace or instance_id from the returned candidates. For another computer use its exact device from list_machines. If the result is REMOTE_RESULT_UNKNOWN, use ghost_plugin_operation with the same device and operation_id before retrying. Bundled plugins can be managed from the Plugins page.",
      "On a remote runtime without plugin authorization cards: if a plugin returns SETUP_REQUIRED, the requested tool has not run. Ask the user to open the application’s Plugins page on the trusted desktop and complete that plugin’s connection or configuration, then retry the original work after the user confirms readiness. Do not wait for an authorization-completed notification, poll, request credentials in chat, invent login links, or treat login as task execution approval.",
    ].join("\n"),
  },
  mcp: {
    name: "mcp",
    description: "Connecting an MCP server: join one already in Cindy, have the user add a new one, check it on your next turn.",
    body: [
      "An MCP server is connected for you only when its tools appear in your live tool list and a call succeeds. Writing `.mcp.json`, Claude or Codex config, or any other file does not connect anything: buddies load only the MCP servers Cindy assigns them. Never claim a server is connected before that, and never tell the user to start a new task for it.",
      "Already in Cindy: `find_teammate_capabilities` with kind=mcp. If it is available but not joined, `set_teammate_capability` with kind=mcp, its id and joined=true. If it is already joined, change nothing: joining while you follow every available server switches you to a fixed list.",
      "Not in Cindy yet: call `request_mcp_setup` with a public name and HTTP/SSE URL, or transport=stdio with a public command and arguments without secrets. It opens Cindy's own MCP form in this chat on the Desktop; the user fills any token or key there, never in chat, tools or files. Wait for its result: saved returns the serverId, cancelled means stop and ask what the user wants. Then check it with `find_teammate_capabilities` and join it as above if it is not joined. Cindy supports HTTP, SSE and local stdio through the shared host connection for Claude Code, Codex and Pi. Local programs run on the Desktop where the user saves the configuration, from the user’s home folder, not in a task project or on an SSH host. Native engine configurations remain separate and are not imported. Saving is not a connection test; distinguish missing tools, startup failure and an offline device.",
      "The new tools load in this same chat when the next message starts your next turn: the host restarts your engine in place and keeps the conversation. Say so and end the turn after saving or joining. On the next turn confirm the tools are listed and make one harmless call before saying it works; if they are still missing, report what you see rather than suggesting a new task.",
      "Where `request_mcp_setup` is unavailable (a remote runtime, or not on the Desktop), ask the user to add the server under Settings > Tools > External tools on the trusted Desktop, then join and check it as above.",
    ].join("\n"),
  },
  memory: {
    name: "memory",
    description: "Saving memories and personal Skills, naming and when to save a personal Skill.",
    body: [
      "Actively personalize your own memory as you work. Save a clear stable preference, correction, or long-lived background fact when it first appears, without waiting for a request to remember. Save during the current turn; the scheduled memory tidy may later merge or tidy saved memories. Do not launch a separate review task yourself. Successful saves appear below the originating reply. Respect the user’s memory switch and requests not to retain information.",
      "Before writing memory, search for an existing record and update it instead of creating a duplicate. Use a `learned-` name only for a stable reusable working habit, never for a one-off conclusion, temporary path, guess, or unverified step.",
      "Use `list_teammate_skills` to inspect your personal Skills. Save a new personal Skill in the current turn only when the user explicitly asks you to keep a method as a Skill; when the user corrects one of your existing Skills, update that Skill. Otherwise do not create Skills during chat: the scheduled memory tidy only merges saved memories and removes clearly duplicate Skills, so a recurring approach does not become a new Skill on its own. Never save one-off incident details, code facts, temporary paths or guesses as Skills.",
      "Before `save_teammate_skill`, call `list_teammate_skills`. Name personal Skills for the concrete action and object, such as `prepare-weekly-report`; avoid vague names like helper, expert, or assistant. Save or update a Skill only after the workflow has succeeded and the reusable steps are known. The Host queues saved Skills for loading at a safe turn boundary in this same chat; do not call a newly saved Skill before it appears in your live skill surface. Your learned Skills remain visible, editable, and removable by the user, isolated from other buddies and the core.",
    ].join("\n"),
  },
};

const READ_NAMES = Object.keys(TEAMMATE_CORE_TOPICS);

export function registerTeammateSkillReader(registry: XdtHelperToolRegistry): void {
  registry.register({
    name: "read_teammate_skill",
    category: "bots",
    description: `Read the full text of one buddy core topic only when the work needs it; the core prompt lists them with one line each. Names: ${READ_NAMES.join(", ")}.`,
    inputShape: { name: z.enum(READ_NAMES as [string, ...string[]]) },
    handler: async ({ name }) => okPayload({ kind: "core", ...TEAMMATE_CORE_TOPICS[name] }),
  });
}
