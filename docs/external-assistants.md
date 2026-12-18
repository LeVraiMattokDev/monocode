# External assistants (MCP)

MonoCode can be driven by an assistant that runs outside the app, such as a
personal assistant with MCP support. The assistant can list your projects and
threads, read a thread, start a thread on any installed provider and model,
send follow-ups, stop or archive a thread, and file threads into folders.

## Turn it on

1. Open **Settings → MCP** and switch on **External assistants**.
2. Copy the configuration shown there into the assistant's MCP settings. It
   looks like this:

   ```json
   {
     "mcpServers": {
       "monocode": {
         "command": "C:\\Program Files\\MonoCode\\MonoCode.exe",
         "args": ["mcp"]
       }
     }
   }
   ```

   Settings shows the exact path of the MonoCode executable on this
   computer; use it as `command`.

`monocode mcp` is a stdio MCP server built into the desktop executable. It
holds no state: each tool call is forwarded to the running app over the local
loopback port that `/operator` uses. While access is on, the app writes that
port and a per-launch token to `~/.monocode/mcp-access.json`
(`%USERPROFILE%\.monocode\mcp-access.json` on Windows). The token changes
every time MonoCode starts and the file is removed when you switch access off
or quit.

Who can read the file depends on the platform:

- macOS and Linux: MonoCode creates it readable only by your account (mode
  `0600`).
- Windows: the file takes the permissions of its folder. In your user profile
  that is your account, SYSTEM and administrators, the same as your other
  profile files; MonoCode does not set its own access list.

Set `MONOCODE_MCP_ACCESS_FILE` to use another location, in a folder that only
your account can read.

MonoCode must be running for the tools to work; otherwise they return a
message asking to open it.

## Tools

| Tool | What it does |
| --- | --- |
| `projects_list` | Local projects opened in MonoCode, with open, working and waiting thread counts. Archived and remote projects are left out. |
| `threads_list` | A project's threads with ID, title, provider, model, `status` (`working`, `needs-input`, `idle`), draft and archived flags. |
| `thread_read` | The latest exchanges of a thread, with a cursor for older ones. |
| `thread_start` | A new thread with a first prompt, provider, model, effort, permission mode and checkout or worktree. Returns its ID at once. |
| `thread_send` / `thread_draft` | A follow-up to an idle thread, or an unsent draft for you to review. |
| `thread_stop` / `thread_archive` | Stop the current turn, or stop and archive the thread. |
| `folders_list` / `thread_move` | Sidebar folders, and moving a thread into one. |
| `models_list` | Installed providers, models, settings and permission modes. |
| `worktrees_list` | A project's Git worktrees. |
| `notes_list` / `note_read` / `note_write` | MonoCode notes. |

Every project-scoped tool takes `project` (a path or name from
`projects_list`). Write tools accept an optional `requestId`; reuse it when
retrying after an uncertain result so the action runs at most once.

## Limits

- Calls go through the same validation as `/operator`. An external assistant
  cannot delete threads, use Mono memory or habits, or manage orchestration
  runs.
- Threads it starts use the default permission mode unless `runtimeMode` says
  otherwise, and wait in the sidebar until you open them (`reveal: true` opens
  a tab).
- Cursor threads only run Composer and Grok models (see
  [provider setup](providers.md)).
- There are no push notifications yet: poll `threads_list` for `status` and
  `thread_read` for results.

Return to the [README](../README.md).
