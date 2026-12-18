import { createRoot } from "react-dom/client";
import {
  newSession,
  type Block,
  type Session,
  type HarnessId,
} from "../../src/features/sessions/model/session";
import { newTab } from "../../src/features/workspace/model/layout";
import "../../src/styles/index.css";

// Screenshot harness: the real App with every native service mocked, so the
// UI can be captured in a headless browser on machines without the desktop
// shell. Nothing here launches agents or reads saved sessions.
const projectRoot = "/home/mathys/projects/monocode";
const params = new URLSearchParams(location.search);

// `?statuses` drives one Claude turn to completion through a fake CLI, so
// a thread really goes busy -> idle while unfocused ("Ready to review").
const statuses = params.has("statuses");
const callbacks = new Map<number, (event: unknown) => void>();
const listeners = new Map<string, number[]>();
let nextCallback = 1;
let nextEventId = 1;
const emit = (event: string, payload: unknown) => {
  for (const id of listeners.get(event) ?? [])
    callbacks.get(id)?.({ event, id: 0, payload });
};
const stdout = (sessionId: string, record: Record<string, unknown>) =>
  emit("harness-stdout", { sessionId, line: JSON.stringify(record) });
const fakeClaude = (sessionId: string, line: string) => {
  const message = JSON.parse(line) as {
    type?: string;
    request_id?: string;
  };
  if (message.type === "control_request") {
    setTimeout(() =>
      stdout(sessionId, {
        type: "control_response",
        response: { subtype: "success", request_id: message.request_id },
      }),
    );
    return;
  }
  if (message.type !== "user") return;
  // Reply after the capture script has moved focus to another thread.
  setTimeout(() => {
    const text =
      "Les groupes par statut sont en place. Les fonds d'écran restent actifs.";
    stdout(sessionId, { type: "system", subtype: "init", session_id: "fx" });
    stdout(sessionId, {
      type: "assistant",
      session_id: "fx",
      message: { content: [{ type: "text", text }] },
    });
    stdout(sessionId, { type: "result", subtype: "success", session_id: "fx" });
  }, 2500);
};

const fixtureInvoke = async (
  command: string,
  args: Record<string, unknown> = {},
) => {
  if (command === "plugin:event|listen") {
    const { event, handler } = args as { event: string; handler: number };
    listeners.set(event, [...(listeners.get(event) ?? []), handler]);
    return nextEventId++;
  }
  if (command === "plugin:event|unlisten") return;
  if (command === "control_load") return null;
  if (command === "mobile_status") return { enabled: false };
  if (command === "reminder_list") return [];
  if (command === "reminder_take_open") return null;
  if (command === "session_checkpoint_status") return { files: [] };
  if (command === "list_project_files") return [];
  if (command === "read_text_file") return "";
  if (command === "git_diff_stats")
    return { files: 2, additions: 48, deletions: 12 };
  if (command === "git_diff_index" || command === "git_diff_files")
    return {
      branch: "feature/monocode-v2",
      head: "fixture",
      files: [],
      additions: 0,
      deletions: 0,
      ahead: 0,
      behind: 0,
      aheadOfDefault: 0,
      headPushed: true,
      remote: null,
      upstream: null,
      defaultBranch: "main",
    };
  if (command === "resource_usage") return { cpuPercent: 8, memoryPressure: 1 };
  if (command === "list_skills") return [];
  if (command === "git_branch") return "feature/monocode-v2";
  if (command === "quick_composer_take") return null;
  if (command.startsWith("harness_resolve_"))
    return { path: `/usr/local/bin/${command.slice(16)}` };
  if (command === "git_worktrees")
    return {
      defaultRoot: "/home/mathys/.monocode/worktrees",
      worktrees: [
        {
          path: projectRoot,
          branch: "feature/monocode-v2",
          isMain: true,
          missing: false,
        },
      ],
    };
  if (command === "resolve_project_location" && statuses)
    return { path: (args as { path: string }).path, identity: "fixture" };
  if (command === "session_checkpoint_begin_turn" && statuses) return null;
  if (command === "harness_spawn" && statuses) return 4242;
  if (command === "harness_write" && statuses) {
    const { sessionId, line } = args as { sessionId: string; line: string };
    fakeClaude(sessionId, line);
    return null;
  }
  if (command === "harness_spawn" || command === "harness_exec") return null;
  if (command === "home_dir") return "/home/mathys";
  if (command === "harness_kill") return null;
  if (command === "claude_mcp_list")
    return "context7: https://mcp.context7.com/mcp (HTTP) - ✓ Connected\n";
  if (command === "mcp_discover")
    return [
      {
        provider: "claude",
        name: "context7",
        scope: "user",
        configPath: "C:\\Users\\mathys\\.claude.json",
        transport: "http",
      },
    ];
  if (command === "external_access_configure")
    return (args as { enabled?: boolean } | undefined)?.enabled
      ? {
          command: "C:\\Program Files\\MonoCode\\monocode.exe",
          args: ["mcp"],
          accessFile: "C:\\Users\\mathys\\.monocode\\mcp-access.json",
        }
      : null;
  if (command === "plugin:app|version") return "0.16.0";
  if (command === "plugin:app|bundle_type") return "nsis";
  if (command === "plugin:window|is_maximized") return false;
  if (
    [
      "git_branches",
      "list_external_editors",
      "session_list_by_project",
      "automations_list",
      "automation_runs_recover",
      "notes_list",
      "git_github_repositories",
    ].includes(command)
  )
    return [];
  if (
    [
      "set_window_background_blur",
      "plugin:window|set_title",
      "set_dock_badge",
      "reminder_register_window",
      "reminder_configure",
      "set_traffic_lights_visible",
      "harness_update_check_claim",
      "github_monocode_star_status",
      "provider_account_identity",
      "fetch_claude_usage",
      "linear_status",
      "plugin:updater|check",
      "resolve_project_location",
    ].includes(command)
  )
    return null;
  void args;
  (window as unknown as { screensMissing: string[] }).screensMissing.push(
    command,
  );
  throw new Error(`Unavailable fixture service: ${command}`);
};
Object.assign(window, { screensMissing: [] });
Object.assign(window, {
  workspaceInvoke: fixtureInvoke,
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  __TAURI_INTERNALS__: {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    },
    transformCallback: (callback: (event: unknown) => void) => {
      const id = nextCallback++;
      callbacks.set(id, callback);
      return id;
    },
    convertFileSrc: (path: string) => path,
    invoke: fixtureInvoke,
  },
});

localStorage.setItem("monocode.pacedReveal", "0");
localStorage.setItem("monocode.newLayoutPromptDismissed", "1");
if (params.has("wallpaper")) {
  localStorage.setItem(
    "monocode.chatBackgroundPath",
    "/tests/browser/fixtures/pixel-wallpaper.png",
  );
  localStorage.setItem("monocode.chatBackgroundScope", "all");
  localStorage.setItem("monocode.chatBackgroundSessionOpacity", "0.4");
  localStorage.setItem("monocode.chatBackgroundEmptyOpacity", "0.6");
}
for (const [key, value] of params) {
  if (key.startsWith("ls."))
    localStorage.setItem(`monocode.${key.slice(3)}`, value);
}

const conversation = (topic: string, answer: string): Block[] => [
  { id: `${topic}-u1`, role: "user", text: topic },
  { id: `${topic}-a1`, role: "assistant", text: answer },
];

const seeds: { harness: HarnessId; title: string; blocks: Block[] }[] = [
  {
    harness: "claude",
    title: "Refonte de la barre latérale",
    blocks: conversation(
      "Simplifie la barre latérale et garde les fonds d'écran.",
      '## Plan\n\n1. Regrouper les threads par statut.\n2. Garder le fond d\'écran actif et le flou.\n3. Réduire le bruit visuel des en-têtes.\n\n```ts\nexport const sidebarDensity = "compact";\n```\n\nJe commence par `Sidebar.tsx`.',
    ),
  },
  {
    harness: "codex",
    title: "Relecture du serveur MCP",
    blocks: conversation(
      "Relis le serveur MCP et liste les risques.",
      "Trois points à vérifier :\n\n- le jeton doit rester local ;\n- `threads.send` refuse un thread occupé ;\n- les erreurs JSON-RPC gardent leur code.",
    ),
  },
  {
    harness: "cursor",
    title: "Tests des raccourcis Windows",
    blocks: conversation(
      "Vérifie Ctrl+K, Ctrl+T et Ctrl+W sous Windows.",
      "Les trois raccourcis sont enregistrés avec `Ctrl` sur Windows et Linux, `Cmd` sur macOS.",
    ),
  },
  {
    harness: "grok",
    title: "Idées pour les pixels",
    blocks: conversation(
      "Propose trois fonds pixel.",
      "Un ciel nocturne en 16 couleurs, une forêt en dégradé et une ville rétro.",
    ),
  },
];
const sessions: Session[] = seeds.map((seed, index) => ({
  ...newSession(seed.harness, projectRoot),
  id: `screens-session-${index}`,
  title: seed.title,
  blocks: seed.blocks,
}));
if (statuses) {
  // Needs you: an edit waiting for approval.
  sessions[1] = {
    ...sessions[1],
    blocks: [
      ...sessions[1].blocks,
      {
        id: "approval-1",
        role: "tool",
        text: "Edit src-tauri/src/mcp_server.rs",
        tool: {
          kind: "edit",
          title: "Edit src-tauri/src/mcp_server.rs",
          status: "pending",
        },
        approval: { requestId: 1 },
      },
    ],
  };
  // Working: a turn in progress.
  sessions[2] = { ...sessions[2], busy: true };
}
const tabs = sessions.map((session) => newTab(session.id));
const { initAppearance, activateWindowAppearance } =
  await import("../../src/features/settings/model/appearance");
initAppearance();
activateWindowAppearance();
const { default: App } = await import("../../src/app/App");
createRoot(document.getElementById("root")!).render(
  <App
    resumed={
      params.has("empty")
        ? null
        : {
            sessions,
            tabs,
            activeTabId: tabs[0].id,
            projectCwd: projectRoot,
          }
    }
  />,
);
