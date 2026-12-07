import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createXdtHelperMcpServer } from "../lizi_xdtHelperMcpServer.js";

const parse = (result: unknown) =>
  JSON.parse((result as { content: { text: string }[] }).content[0].text);

describe("project management MCP", () => {
  it.each(["pi", "codex", "claude-code"] as const)(
    "discovers and dispatches project operations for %s with runtime surface checks",
    async (agentKind) => {
      let surface: "default" | "bot" | "restricted" = "default";
      let remoteHostId: string | undefined;
      const list = vi.fn(async () => ({
        ok: true as const,
        projects: [
          {
            workingDir: "/repo",
            directoryName: "repo",
            alias: "Work",
            hidden: true,
            exists: true,
            lastUsedAt: "2026-09-17T00:00:00Z",
          },
        ],
        total: 1,
        nextOffset: null,
        projectsRoot: {
          path: "/home/me/Projects",
          source: "inferred" as const,
          exists: true,
        },
      }));
      const rename = vi.fn(async () => ({
        ok: true as const,
        workingDir: "/repo",
        alias: null,
      }));
      const remove = vi.fn(async () => ({
        ok: true as const,
        workingDir: "/repo",
        removed: true,
      }));
      const inspectIcon = vi.fn(async () => ({
        ok: true as const,
        icon: { image: null, source: "", kind: "none", candidate: false },
      }));
      const readInfo = vi.fn(async () => ({
        ok: true as const,
        project: { directories: [{ path: "/reference", access: "read" }] },
      }));
      const updateInfo = vi.fn(async () => ({
        ok: true as const,
        saved: true,
      }));
      const server = createXdtHelperMcpServer(
        {
          projectManagement: {
            list,
            rename,
            remove,
            updateInfo,
            inspectIcon,
            readInfo,
          },
          resolveSurface: async () => surface,
        },
        {
          agentKind,
          workingDir: "/repo",
          getSessionContext: () => ({
            agentKind,
            workingDir: "/repo",
            sessionId: "caller",
            remoteHostId,
          }),
        },
      );
      const client = new Client({ name: "projects-test", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(a), server.connect(b)]);
      const call = async (name: string, args: object) =>
        parse(
          await client.callTool({
            name: "call_tool",
            arguments: { name, args },
          }),
        );
      try {
        expect(
          await call("get_project_info", {
            project_key: "local:/repo",
            device: "other-computer",
          }),
        ).toMatchObject({
          ok: true,
          project: { directories: [{ path: "/reference", access: "read" }] },
        });
        expect(readInfo).toHaveBeenCalledWith({
          callerSessionId: "caller",
          device: "other-computer",
          projectKey: "local:/repo",
        });
        expect(
          await call("get_project_icon", { project_key: "local:/repo" }),
        ).toMatchObject({ ok: true, icon: { image: null } });
        expect(inspectIcon).toHaveBeenCalledWith({
          callerSessionId: "caller",
          device: undefined,
          projectKey: "local:/repo",
        });
        const discovery = parse(
          await client.callTool({
            name: "list_tools",
            arguments: { category: "control" },
          }),
        );
        expect(
          discovery.tools.map((tool: { name: string }) => tool.name),
        ).toEqual(
          expect.arrayContaining([
            "list_projects",
            "rename_project",
            "remove_project",
            "update_project_info",
            "get_project_icon",
            "get_project_info",
          ]),
        );
        expect(
          discovery.tools.map((tool: { name: string }) => tool.name),
        ).not.toContain("set_project_visibility");
        expect(
          await call("set_project_visibility", {
            working_dir: "/repo",
            hidden: false,
          }),
        ).toMatchObject({ errorCode: "UNKNOWN_TOOL" });
        expect(await call("list_projects", {})).toMatchObject({
          ok: true,
          total: 1,
          next_offset: null,
          projects_root: {
            path: "/home/me/Projects",
            source: "inferred",
            exists: true,
          },
          projects: [
            {
              working_dir: "/repo",
              directory_name: "repo",
              alias: "Work",
              hidden: true,
            },
          ],
        });
        expect(list).toHaveBeenCalledWith({
          callerSessionId: "caller",
          includeHidden: true,
          offset: 0,
          limit: 100,
        });
        expect(
          await call("list_projects", { device: "other-computer", limit: 20 }),
        ).toMatchObject({ ok: true });
        expect(list).toHaveBeenLastCalledWith({
          callerSessionId: "caller",
          device: "other-computer",
          includeHidden: true,
          offset: 0,
          limit: 20,
        });
        expect(
          await call("rename_project", { working_dir: "/repo", name: "" }),
        ).toMatchObject({ ok: true, alias: null });
        expect(rename).toHaveBeenCalledWith({
          callerSessionId: "caller",
          workingDir: "/repo",
          name: "",
        });
        expect(
          await call("remove_project", {
            working_dir: "/repo",
          }),
        ).toMatchObject({ ok: true, removed: true });
        expect(remove).toHaveBeenCalledWith({
          callerSessionId: "caller",
          workingDir: "/repo",
        });
        expect(
          await call("rename_project", {
            working_dir: "/repo",
            name: "x".repeat(81),
          }),
        ).toMatchObject({ errorCode: "INVALID_ARGS" });
        expect(
          await call("remove_project", { working_dir: "/repo", hidden: false }),
        ).toMatchObject({ errorCode: "INVALID_ARGS" });
        expect(await call("list_projects", { limit: 501 })).toMatchObject({
          errorCode: "INVALID_ARGS",
        });
        expect(
          await call("update_project_info", {
            device: "other-computer",
            project_key: "local:/repo",
            field: "icon",
            value: "🚀",
          }),
        ).toMatchObject({ ok: true, saved: true });
        expect(updateInfo).toHaveBeenCalledWith({
          callerSessionId: "caller",
          device: "other-computer",
          projectKey: "local:/repo",
          field: "icon",
          value: "🚀",
        });
        expect(
          await call("update_project_info", {
            project_key: "local:/repo",
            field: "icon",
            value: null,
          }),
        ).toMatchObject({ ok: true, saved: true });
        const muteRequest = {
          device: "other-computer",
          project_key: "local:/repo",
          field: "notificationsMuted",
        };
        for (const muted of [true, false]) {
          expect(await call("update_project_info", { ...muteRequest, value: muted })).toMatchObject({
            ok: true,
            saved: true,
          });
          expect(updateInfo).toHaveBeenLastCalledWith({
            callerSessionId: "caller",
            device: "other-computer",
            projectKey: "local:/repo",
            field: "notificationsMuted",
            value: muted,
          });
        }
        expect(await call("update_project_info", { ...muteRequest, value: "true" })).toMatchObject({
          errorCode: "INVALID_ARGS",
        });
        expect(await call("update_project_info", { ...muteRequest, field: "icon", value: false })).toMatchObject({
          errorCode: "INVALID_ARGS",
        });
        remoteHostId = "ssh";
        expect(
          (
            await call("rename_project", {
              working_dir: "/repo",
              name: "Remote",
            })
          ).ok,
        ).toBe(false);
        remoteHostId = undefined;
        // Bot surface now includes project management.
        surface = "bot";
        expect(await call("list_projects", {})).toMatchObject({ ok: true });
        expect(
          await call("rename_project", { working_dir: "/repo", name: "Bot" }),
        ).toMatchObject({ ok: true, alias: null });
        expect(
          await call("remove_project", { working_dir: "/repo" }),
        ).toMatchObject({ ok: true, removed: true });
        surface = "restricted";
        for (const tool of [
          "list_projects",
          "rename_project",
          "remove_project",
          "update_project_info",
        ]) {
          expect(await call(tool, {})).toMatchObject({
            errorCode: "CAPABILITY_NOT_AVAILABLE",
          });
        }
        expect(list).toHaveBeenCalledTimes(3);
        expect(rename).toHaveBeenCalledTimes(2);
        expect(remove).toHaveBeenCalledTimes(2);
        expect(updateInfo).toHaveBeenCalledTimes(4);
      } finally {
        await client.close();
        await server.close();
      }
    },
  );
});
