//! `monocode mcp`: a Model Context Protocol server on stdio for assistants
//! that run outside MonoCode, such as a personal assistant that should list,
//! read, start and drive the user's threads.
//!
//! The server holds no state of its own. Each tool call is forwarded to the
//! running app over the same loopback control port the `/operator` CLI uses,
//! in the `external` namespace. The app writes the port and a per-launch token
//! to a private access file only while "External assistants (MCP)" is turned
//! on in Settings, and the app window runs every action through the same
//! validation as `/operator`.
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

/// Protocol revisions this server speaks, newest first.
const PROTOCOL_VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const ACCESS_FILE_ENV: &str = "MONOCODE_MCP_ACCESS_FILE";
const ACCESS_OFF: &str = "MonoCode is not running, or external assistant access is off. Open MonoCode and turn on Settings → MCP → External assistants.";

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Access {
    pub endpoint: String,
    pub token: String,
}

/// Where the app publishes its access details. One file per user account, so
/// the assistant's MCP config never changes between launches.
pub(crate) fn access_path() -> PathBuf {
    if let Some(path) = std::env::var_os(ACCESS_FILE_ENV).filter(|p| !p.is_empty()) {
        return PathBuf::from(path);
    }
    crate::fs::expand_home("~/.monocode/mcp-access.json")
}

pub(crate) fn write_access(access: &Access) -> Result<PathBuf, String> {
    let path = access_path();
    let parent = path.parent().ok_or("Invalid MCP access path")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temporary = parent.join(format!(
        ".mcp-access-{}.json",
        uuid::Uuid::new_v4().simple()
    ));
    let body = serde_json::to_vec(access).map_err(|e| e.to_string())?;
    {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        // Unix: owner-only. Windows: the file inherits its folder's access
        // list, which in the user profile is the user, SYSTEM and admins
        // (docs/external-assistants.md says so).
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).map_err(|e| e.to_string())?;
        file.write_all(&body).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&temporary, &path).map_err(|e| {
        let _ = std::fs::remove_file(&temporary);
        e.to_string()
    })?;
    Ok(path)
}

pub(crate) fn remove_access(token: &str) {
    let path = access_path();
    // Another MonoCode build may own the file now; leave its token alone.
    let owned = std::fs::read(&path)
        .ok()
        .and_then(|raw| serde_json::from_slice::<Access>(&raw).ok())
        .is_some_and(|access| access.token == token);
    if owned {
        let _ = std::fs::remove_file(path);
    }
}

/// Constant-time token comparison.
pub(crate) fn same_token(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

struct Tool {
    name: &'static str,
    action: &'static str,
    description: &'static str,
    schema: fn() -> Value,
    mutates: bool,
}

fn project_prop() -> Value {
    json!({"type":"string","description":"Project folder path or name, from projects_list."})
}

fn thread_id_prop() -> Value {
    json!({"type":"string","description":"Thread ID from threads_list or thread_start."})
}

fn object(properties: Value, required: &[&str]) -> Value {
    let mut properties = properties;
    if let Some(map) = properties.as_object_mut() {
        map.insert(
            "requestId".into(),
            json!({"type":"string","pattern":"^[A-Za-z0-9_-]{1,96}$","description":"Optional. Reuse the same value when retrying after an uncertain result so the action runs at most once."}),
        );
    }
    json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
}

const TOOLS: &[Tool] = &[
    Tool {
        name: "projects_list",
        action: "projects.list",
        description: "List the project folders MonoCode knows, with how many threads each has open and running.",
        schema: || object(json!({}), &[]),
        mutates: false,
    },
    Tool {
        name: "threads_list",
        action: "sessions.list",
        description: "List a project's threads (MonoCode sessions) with ID, title, provider, model, status (working, needs-input, idle), draft and archived flags.",
        schema: || object(json!({"project": project_prop()}), &["project"]),
        mutates: false,
    },
    Tool {
        name: "thread_read",
        action: "sessions.read",
        description: "Read a thread's latest user/assistant exchanges, newest last. Pass the returned cursor as `before` for older ones.",
        schema: || {
            object(
                json!({
                    "project": project_prop(),
                    "sessionId": thread_id_prop(),
                    "before": {"type":"string","description":"Cursor from a previous read, for older exchanges."},
                    "limit": {"type":"integer","minimum":1,"maximum":10},
                    "maxChars": {"type":"integer","minimum":200,"maximum":20000,"description":"Character cap per message."}
                }),
                &["project", "sessionId"],
            )
        },
        mutates: false,
    },
    Tool {
        name: "thread_start",
        action: "sessions.start",
        description: "Start a new thread in a project with a first prompt, on any installed provider and model (see models_list). Returns the new thread ID right away; poll threads_list / thread_read for progress.",
        schema: || {
            object(
                json!({
                    "project": project_prop(),
                    "prompt": {"type":"string","description":"First message for the agent."},
                    "harness": {"type":"string","description":"Provider ID from models_list, e.g. claude, codex, cursor, grok, gemini."},
                    "model": {"type":"string","description":"Model ID from models_list for that provider."},
                    "effort": {"type":"string"},
                    "modelSettings": {"type":"object","additionalProperties":{"type":"string"}},
                    "runtimeMode": {"type":"string","description":"Permission mode ID from models_list."},
                    "draft": {"type":"boolean","description":"Save the prompt unsent for the user to review."},
                    "reveal": {"type":"boolean","description":"Open the thread in a tab."},
                    "workspaceMode": {"type":"string","enum":["current","worktree"]},
                    "worktreeBase": {"type":"string"},
                    "worktreeCwd": {"type":"string","description":"Existing checkout path from worktrees_list."}
                }),
                &["project", "prompt"],
            )
        },
        mutates: true,
    },
    Tool {
        name: "thread_send",
        action: "sessions.send",
        description: "Send a follow-up message to an idle thread. Fails while the thread is working.",
        schema: || {
            object(
                json!({"project": project_prop(), "sessionId": thread_id_prop(), "prompt": {"type":"string"}}),
                &["project", "sessionId", "prompt"],
            )
        },
        mutates: true,
    },
    Tool {
        name: "thread_draft",
        action: "sessions.draft",
        description: "Save an unsent message in a thread's composer for the user to review and send.",
        schema: || {
            object(
                json!({"project": project_prop(), "sessionId": thread_id_prop(), "prompt": {"type":"string"}}),
                &["project", "sessionId", "prompt"],
            )
        },
        mutates: true,
    },
    Tool {
        name: "thread_stop",
        action: "sessions.stop",
        description: "Stop the thread's current turn and pause its queued messages.",
        schema: || object(json!({"project": project_prop(), "sessionId": thread_id_prop()}), &["project", "sessionId"]),
        mutates: true,
    },
    Tool {
        name: "thread_archive",
        action: "sessions.archive",
        description: "Stop and archive a thread. It can be restored from the sidebar's archive.",
        schema: || object(json!({"project": project_prop(), "sessionId": thread_id_prop()}), &["project", "sessionId"]),
        mutates: true,
    },
    Tool {
        name: "folders_list",
        action: "folders.list",
        description: "List a project's sidebar folders and the threads in each.",
        schema: || object(json!({"project": project_prop()}), &["project"]),
        mutates: false,
    },
    Tool {
        name: "thread_move",
        action: "folders.move",
        description: "Move a thread into an existing folder (folderId) or a new one (newFolderName).",
        schema: || {
            object(
                json!({
                    "project": project_prop(),
                    "sessionId": thread_id_prop(),
                    "folderId": {"type":"string"},
                    "newFolderName": {"type":"string"}
                }),
                &["project", "sessionId"],
            )
        },
        mutates: true,
    },
    Tool {
        name: "models_list",
        action: "models.list",
        description: "Installed providers, their models and settings, and the permission modes a thread can run in.",
        schema: || object(json!({}), &[]),
        mutates: false,
    },
    Tool {
        name: "worktrees_list",
        action: "worktrees.list",
        description: "List a project's Git worktrees, to start a thread in a specific checkout.",
        schema: || object(json!({"project": project_prop()}), &["project"]),
        mutates: false,
    },
    Tool {
        name: "notes_list",
        action: "notes.list",
        description: "List MonoCode notes with short previews.",
        schema: || {
            object(
                json!({"limit":{"type":"integer","minimum":1,"maximum":100},"offset":{"type":"integer","minimum":0}}),
                &[],
            )
        },
        mutates: false,
    },
    Tool {
        name: "note_read",
        action: "notes.read",
        description: "Read one MonoCode note in full.",
        schema: || object(json!({"id":{"type":"string"}}), &["id"]),
        mutates: false,
    },
    Tool {
        name: "note_write",
        action: "notes.write",
        description: "Create a note from body (and optional title, tags), or update one by id.",
        schema: || {
            object(
                json!({
                    "id":{"type":"string"},
                    "title":{"type":"string"},
                    "body":{"type":"string"},
                    "tags":{"type":"array","items":{"type":"string"},"maxItems":20}
                }),
                &[],
            )
        },
        mutates: true,
    },
];

fn tool_definitions() -> Value {
    Value::Array(
        TOOLS
            .iter()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "description": tool.description,
                    "inputSchema": (tool.schema)(),
                    "annotations": {
                        "readOnlyHint": !tool.mutates,
                        "destructiveHint": tool.name == "thread_archive" || tool.name == "thread_stop",
                        "openWorldHint": false
                    }
                })
            })
            .collect(),
    )
}

fn read_access() -> Result<Access, String> {
    let raw = std::fs::read(access_path()).map_err(|_| ACCESS_OFF.to_string())?;
    serde_json::from_slice(&raw).map_err(|_| ACCESS_OFF.to_string())
}

/// Sends one action to the app. `Err` carries a message for the assistant.
fn call_app(action: &str, input: Value, request_id: &str) -> Result<Value, String> {
    let access = read_access()?;
    let address: SocketAddr = access
        .endpoint
        .parse()
        .map_err(|_| ACCESS_OFF.to_string())?;
    if !address.ip().is_loopback() {
        return Err("MonoCode access must be on localhost".into());
    }
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(3))
        .map_err(|_| ACCESS_OFF.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(40)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    writeln!(
        stream,
        "{}",
        json!({"token":access.token,"namespace":"external","action":action,"input":input,"requestId":request_id})
    )
    .map_err(|e| format!("{e}. Retry with requestId \"{request_id}\"."))?;
    let mut line = String::new();
    BufReader::new(stream)
        .take(4_000_001)
        .read_line(&mut line)
        .map_err(|e| {
            format!("No reply from MonoCode ({e}). Retry with requestId \"{request_id}\".")
        })?;
    let reply: Value = serde_json::from_str(&line).map_err(|_| {
        format!("MonoCode returned an invalid reply. Retry with requestId \"{request_id}\".")
    })?;
    if reply["ok"] == true {
        Ok(reply["result"].clone())
    } else {
        Err(reply["error"]
            .as_str()
            .unwrap_or("MonoCode rejected the request")
            .to_string())
    }
}

fn valid_request_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 96
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn call_tool(params: &Value, call: impl Fn(&str, Value, &str) -> Result<Value, String>) -> Value {
    let name = params["name"].as_str().unwrap_or_default();
    let Some(tool) = TOOLS.iter().find(|tool| tool.name == name) else {
        return tool_error(format!("Unknown tool: {name}"));
    };
    let mut input: Map<String, Value> = match &params["arguments"] {
        Value::Object(map) => map.clone(),
        Value::Null => Map::new(),
        _ => return tool_error("arguments must be an object".into()),
    };
    let request_id = match input.remove("requestId") {
        Some(Value::String(id)) if valid_request_id(&id) => id,
        Some(_) => {
            return tool_error(
                "requestId may contain only letters, digits, - and _ (at most 96)".into(),
            )
        }
        None => format!("mcp-{}", uuid::Uuid::new_v4().simple()),
    };
    match call(tool.action, Value::Object(input), &request_id) {
        Ok(result) => {
            let mut structured = match result {
                Value::Object(map) => map,
                other => {
                    let mut map = Map::new();
                    map.insert("result".into(), other);
                    map
                }
            };
            if tool.mutates {
                structured.insert("requestId".into(), json!(request_id));
            }
            let structured = Value::Object(structured);
            json!({
                "content": [{"type":"text","text": structured.to_string()}],
                "structuredContent": structured,
                "isError": false
            })
        }
        Err(error) => tool_error(error),
    }
}

fn tool_error(message: String) -> Value {
    json!({"content":[{"type":"text","text":message}],"isError":true})
}

/// Answers one JSON-RPC message; `None` for notifications.
fn respond(
    message: &Value,
    call: &impl Fn(&str, Value, &str) -> Result<Value, String>,
) -> Option<Value> {
    let id = message.get("id").cloned()?;
    let method = message["method"].as_str().unwrap_or_default();
    let result = match method {
        "initialize" => {
            let requested = message["params"]["protocolVersion"]
                .as_str()
                .unwrap_or_default();
            let version = PROTOCOL_VERSIONS
                .iter()
                .find(|v| **v == requested)
                .copied()
                .unwrap_or(PROTOCOL_VERSIONS[0]);
            json!({
                "protocolVersion": version,
                "capabilities": {"tools": {"listChanged": false}},
                "serverInfo": {"name": "monocode", "title": "MonoCode", "version": env!("CARGO_PKG_VERSION")},
                "instructions": "MonoCode runs coding agents (Claude Code, Codex, Cursor, Grok, Gemini and more) in threads grouped by project. Start with projects_list, then threads_list for a project. thread_start returns at once; poll threads_list (status) and thread_read to follow a thread. Reuse requestId when retrying a write after an uncertain result."
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools": tool_definitions()}),
        "tools/call" => call_tool(&message["params"], call),
        _ => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {"code": -32601, "message": format!("Method not found: {method}")}
            }))
        }
    };
    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

pub fn run(args: Vec<String>) -> i32 {
    if args
        .iter()
        .any(|a| matches!(a.as_str(), "--help" | "-h" | "help"))
    {
        println!(
            "MonoCode MCP server (stdio).\n\nAdd it to an assistant's MCP config as:\n  command: {}\n  args: [\"mcp\"]\n\nTurn on Settings → MCP → External assistants in MonoCode first.\nAccess file: {}",
            std::env::current_exe()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| "monocode".into()),
            access_path().display()
        );
        return 0;
    }
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(Value::Array(batch)) => {
                let replies: Vec<Value> =
                    batch.iter().filter_map(|m| respond(m, &call_app)).collect();
                (!replies.is_empty()).then_some(Value::Array(replies))
            }
            Ok(message) => respond(&message, &call_app),
            Err(_) => Some(
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}),
            ),
        };
        if let Some(reply) = reply {
            if writeln!(stdout, "{reply}")
                .and_then(|_| stdout.flush())
                .is_err()
            {
                break;
            }
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn negotiates_a_supported_protocol_version() {
        let call = |_: &str, _: Value, _: &str| Ok(json!({}));
        let reply = respond(
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}),
            &call,
        )
        .unwrap();
        assert_eq!(reply["result"]["protocolVersion"], "2025-06-18");
        let reply = respond(
            &json!({"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}),
            &call,
        )
        .unwrap();
        assert_eq!(reply["result"]["protocolVersion"], PROTOCOL_VERSIONS[0]);
        assert!(respond(
            &json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            &call
        )
        .is_none());
    }

    #[test]
    fn lists_tools_with_closed_schemas() {
        let call = |_: &str, _: Value, _: &str| Ok(json!({}));
        let reply = respond(
            &json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}),
            &call,
        )
        .unwrap();
        let tools = reply["result"]["tools"].as_array().unwrap();
        assert!(tools.iter().any(|t| t["name"] == "thread_start"));
        for tool in tools {
            assert_eq!(tool["inputSchema"]["type"], "object");
            assert_eq!(tool["inputSchema"]["additionalProperties"], false);
        }
    }

    #[test]
    fn forwards_calls_and_keeps_the_request_id_for_retries() {
        let seen = RefCell::new(Vec::new());
        let call = |action: &str, input: Value, id: &str| {
            seen.borrow_mut()
                .push((action.to_string(), input.clone(), id.to_string()));
            Ok(json!({"id":"app-external-r1"}))
        };
        let reply = respond(
            &json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"thread_start","arguments":{"project":"monocode","prompt":"hi","requestId":"r1"}}}),
            &call,
        )
        .unwrap();
        assert_eq!(reply["result"]["isError"], false);
        assert_eq!(reply["result"]["structuredContent"]["requestId"], "r1");
        let seen = seen.borrow();
        assert_eq!(seen[0].0, "sessions.start");
        assert_eq!(seen[0].1, json!({"project":"monocode","prompt":"hi"}));
        assert_eq!(seen[0].2, "r1");
    }

    #[test]
    fn reports_app_errors_as_tool_errors() {
        let call = |_: &str, _: Value, _: &str| Err::<Value, _>("Session is busy".to_string());
        let reply = respond(
            &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"thread_send","arguments":{"project":"p","sessionId":"s","prompt":"x"}}}),
            &call,
        )
        .unwrap();
        assert_eq!(reply["result"]["isError"], true);
        assert_eq!(reply["result"]["content"][0]["text"], "Session is busy");
        let reply = respond(
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"thread_send","arguments":{"requestId":"bad id"}}}),
            &call,
        )
        .unwrap();
        assert_eq!(reply["result"]["isError"], true);
    }

    #[test]
    fn compares_tokens_exactly() {
        assert!(same_token("abc", "abc"));
        assert!(!same_token("abc", "abd"));
        assert!(!same_token("abc", "abcd"));
    }
}
