// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { newSession } from "../../sessions/model/session";
import { handleAgentApp, type AgentAppHost } from "./agentApp";
import {
  EXTERNAL_ACTIONS,
  EXTERNAL_SOURCE_ID,
  externalMcpConfig,
  externalProjects,
  externalScope,
  externalSource,
  listExternalProjects,
} from "./externalAccess";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../../integrations/harness/core/availability", () => ({
  isHarnessAvailable: () => true,
}));

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(
    "monocode.recentProjects",
    JSON.stringify([
      { path: "/work/monocode", openedAt: 2 },
      { path: "/work/site", openedAt: 1 },
      { path: "/work/old", openedAt: 0 },
    ]),
  );
  localStorage.setItem(
    "monocode.archivedProjects",
    JSON.stringify([{ path: "/work/old", archivedAt: 3 }]),
  );
});

describe("external assistant access", () => {
  it("offers every opened local project except archived ones", () => {
    expect(externalProjects()).toEqual(["/work/monocode", "/work/site"]);
  });

  it("summarises open and running threads per project", () => {
    const busy = { ...newSession("claude", "/work/monocode"), busy: true };
    const waiting = { ...newSession("codex", "/work/monocode") };
    const { projects } = listExternalProjects(
      [busy, waiting],
      (session) => session.id === waiting.id,
    );
    expect(projects[0]).toEqual({
      path: "/work/monocode",
      name: "monocode",
      openThreads: 2,
      workingThreads: 1,
      needsInputThreads: 1,
    });
    expect(projects[1].openThreads).toBe(0);
  });

  it("keeps Mono-only and destructive actions out", () => {
    for (const action of [
      "sessions.delete",
      "memory.add",
      "habits.add",
      "chat.card",
      "soul.update",
    ])
      expect(EXTERNAL_ACTIONS.has(action), action).toBe(false);
    expect(EXTERNAL_ACTIONS.has("sessions.start")).toBe(true);
  });

  it("starts a thread in a named project and refuses other folders", async () => {
    const source = externalSource();
    const host = {
      start: vi.fn(async () => {}),
      sessions: vi.fn(async () => []),
      session: vi.fn(async () => null),
      isMono: () => false,
      monoOf: (id: string) =>
        id === EXTERNAL_SOURCE_ID
          ? externalScope(externalProjects())
          : undefined,
      worktrees: vi.fn(),
    } as unknown as AgentAppHost;

    const started = (await handleAgentApp(
      source,
      "bloup-1",
      "sessions.start",
      { project: "site", prompt: "Fix the footer", harness: "claude" },
      host,
    )) as { id: string; cwd: string };
    expect(started.id).toBe("app-external-bloup-1");
    expect(started.cwd).toBe("/work/site");
    // With default options the thread is listed in the sidebar.
    expect(
      vi.mocked(host.start).mock.calls[0]![0].sidebarHidden,
    ).toBeUndefined();

    await expect(
      handleAgentApp(
        source,
        "bloup-2",
        "sessions.start",
        { project: "/etc", prompt: "x" },
        host,
      ),
    ).rejects.toThrow("Not one of your projects");
  });

  it("prints a ready-to-paste MCP configuration", () => {
    expect(
      JSON.parse(
        externalMcpConfig({
          command: "C:\\Program Files\\MonoCode\\monocode.exe",
          args: ["mcp"],
          accessFile: "C:\\Users\\me\\.monocode\\mcp-access.json",
        }),
      ),
    ).toEqual({
      mcpServers: {
        monocode: {
          command: "C:\\Program Files\\MonoCode\\monocode.exe",
          args: ["mcp"],
        },
      },
    });
  });
});
