# Provider setup

Install and sign in to at least one supported agent before using MonoCode. MonoCode runs the CLIs you install and reuses their existing logins.

Follow each provider’s linked installation guide for platform requirements and installation options. Use the installation and login commands below where provided.

- [Claude Code](https://claude.com/product/claude-code) - `claude auth login`
- [Codex](https://developers.openai.com/codex/cli) - `codex login`
- [Cursor CLI](https://cursor.com/cli) - `agent login`. MonoCode only runs Cursor's Composer and Grok models, subagents included: Claude, GPT and Gemini models picked through Cursor are billed at API prices, so they are hidden from the picker and a Cursor turn stops if a subagent switches to one.
- [Grok Build](https://docs.x.ai/build/overview) - `curl -fsSL https://x.ai/cli/install.sh | bash` then `grok login`
- [OpenCode](https://opencode.ai) - `opencode auth login`
- [Antigravity](https://antigravity.google/docs/cli-install) (macOS/Linux) - `curl -fsSL https://antigravity.google/cli/install.sh | bash`, then run `agy` once to sign in
- [Pi](https://pi.dev/) - `npm install -g @earendil-works/pi-coding-agent`
- [omp](https://omp.sh) - `curl -fsSL https://omp.sh/install | sh`
- [fx](https://fx.sh) - `curl -fsSL https://fx.sh/setup.sh | bash` then `fx login`
- [Hermes Agent](https://github.com/NousResearch/hermes-agent) - macOS/Linux: `curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash`; Windows PowerShell: `iex (irm https://hermes-agent.nousresearch.com/install.ps1)`; then run `hermes model`
- [Devin CLI](https://docs.devin.ai/cli) - macOS/Linux: `curl -fsSL https://cli.devin.ai/install.sh | bash` (or `brew install --cask devin-cli`); Windows PowerShell: `irm https://static.devin.ai/cli/setup.ps1 | iex`; then run `devin auth login` (MonoCode reuses that login)
- [Gemini CLI](https://github.com/google-gemini/gemini-cli) - `npm install -g @google/gemini-cli` (macOS, Linux and Windows), then run `gemini` once in a terminal to sign in with Google, or choose `GEMINI_API_KEY` there. MonoCode never opens a Google sign-in itself; it reuses the CLI's saved login and reads `GEMINI_API_KEY` and the Vertex AI variables from your shell profile. Models come from the CLI's own list, with **Auto** until that list has loaded. In MonoCode's Auto access mode Gemini accepts edits but still asks before commands; only Full access lets it approve every tool. If the CLI is in an approval mode that grants more than the access you chose and offers no suitable one, MonoCode stops the turn and names the modes it needs.

One provider is enough. MonoCode probes for each CLI at startup and disables the ones it can’t find, with a hint about how to install them, so a missing Codex doesn’t stop you from working on anything else.

## Windows

Antigravity ships a POSIX-only binary, so MonoCode hides it on Windows. It is the only provider MonoCode hides there; use the Gemini CLI for Google's models instead. Whether a provider's own CLI supports Windows is up to that provider, so check its install guide.

## Working across providers

Providers can work on the same task without copying anything by hand:

- **Second opinion** asks one other model to review a finished turn in the same working copy, in a pane beside the thread.
- **Relay review** hands a finished turn to the other big providers (Claude, ChatGPT through Codex, Gemini) one after another. Each reviewer sees what is on disk and the earlier reviewers' findings, and the relay stops if a review fails or is stopped. Only installed providers take part.
- **Handoff** moves a thread to another provider and keeps its history.
- **`/orchestrator`** lets a lead thread plan a task and start worker threads on any installed provider and model. Workers on Cursor follow the same Composer and Grok rule as above, because they pick from the same model list.

Once a provider is installed and signed in, open a project folder in MonoCode, choose that agent, and send a message. For sessions on another machine, install and authenticate the providers on the host as described in [remote access](remote-access.md).

To run MonoCode from a checkout, see [building from source](building.md). Return to the [README](../README.md) for desktop downloads.
