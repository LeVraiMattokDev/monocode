import { invoke } from "@tauri-apps/api/core";
import {
  isLocalProject,
  knownProjectPaths,
  loadArchivedProjects,
} from "../../projects/model/recents";
import { newSession, type Session } from "../../sessions/model/session";
import { pathKey, projectName } from "../../../shared/lib/paths";

/**
 * External assistants (for example a personal assistant with MCP support)
 * drive MonoCode through `monocode mcp`. Their calls arrive in the
 * `external` namespace and run through the same `/operator` actions, with
 * access to every local project the user has opened in MonoCode.
 */
export const EXTERNAL_SOURCE_ID = "external";

/** The `/operator` actions an external assistant may call. Mono-only actions
 * (memory, habits, chat cards) and deletion stay out. */
export const EXTERNAL_ACTIONS: ReadonlySet<string> = new Set([
  "projects.list",
  "models.list",
  "sessions.list",
  "sessions.read",
  "sessions.start",
  "sessions.send",
  "sessions.draft",
  "sessions.stop",
  "sessions.archive",
  "folders.list",
  "folders.move",
  "worktrees.list",
  "notes.list",
  "notes.read",
  "notes.write",
]);

/**
 * The scope an external assistant works in: every local project, and the
 * threads it starts stay listed in the sidebar like a regular /operator
 * thread's, since there is no Mono chat to find them in.
 */
export function externalScope(projects: string[]) {
  return {
    id: EXTERNAL_SOURCE_ID,
    projects,
    showStartedSessionsInSidebar: true,
  };
}

const ENABLED_KEY = "monocode.externalMcpAccess";
export const EXTERNAL_ACCESS_CHANGED = "monocode:external-access-changed";

export type ExternalAccessInfo = {
  command: string;
  args: string[];
  accessFile: string;
};

export function loadExternalAccessEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Saves the choice and tells the app to issue or revoke access. */
export async function setExternalAccessEnabled(
  enabled: boolean,
): Promise<ExternalAccessInfo | null> {
  try {
    if (enabled) localStorage.setItem(ENABLED_KEY, "1");
    else localStorage.removeItem(ENABLED_KEY);
  } catch {
    // private mode / quota
  }
  const info = await configureExternalAccess(enabled);
  window.dispatchEvent(new Event(EXTERNAL_ACCESS_CHANGED));
  return info;
}

export function configureExternalAccess(
  enabled: boolean,
): Promise<ExternalAccessInfo | null> {
  return invoke<ExternalAccessInfo | null>("external_access_configure", {
    enabled,
  });
}

/** MCP client configuration an assistant can paste as-is. */
export function externalMcpConfig(info: ExternalAccessInfo): string {
  return JSON.stringify(
    { mcpServers: { monocode: { command: info.command, args: info.args } } },
    null,
    2,
  );
}

/** Local projects an external assistant may work in: every project the user
 * has opened here, except archived ones and remote machines. */
export function externalProjects(): string[] {
  const archived = new Set(
    loadArchivedProjects().map((project) => pathKey(project.path)),
  );
  return knownProjectPaths().filter(
    (path) => isLocalProject(path) && !archived.has(pathKey(path)),
  );
}

/** The caller every external action runs as. It has no project of its own,
 * so each project-scoped action must name one. */
export function externalSource(): Session {
  return {
    ...newSession("claude", "~"),
    id: EXTERNAL_SOURCE_ID,
    title: "External assistant",
  };
}

export type ExternalProjectListing = {
  path: string;
  name: string;
  openThreads: number;
  workingThreads: number;
  needsInputThreads: number;
};

export function listExternalProjects(
  openSessions: readonly Session[],
  needsInput: (session: Session) => boolean,
): { projects: ExternalProjectListing[] } {
  return {
    projects: externalProjects().map((path) => {
      const open = openSessions.filter(
        (session) => pathKey(session.cwd) === pathKey(path),
      );
      return {
        path,
        name: projectName(path),
        openThreads: open.length,
        workingThreads: open.filter((session) => session.busy).length,
        needsInputThreads: open.filter(needsInput).length,
      };
    }),
  };
}
