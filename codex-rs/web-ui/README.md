# Codex Web UI

This workspace crate serves a browser UI on loopback and proxies its WebSocket
to the local app-server control socket. It does not install or replace the
`codex` executable. Its standalone executable is `codex-web`; `codex web` is an
optional launcher for that executable, not an embedded Web server. The CLI has
no build dependency on this crate or its frontend assets. The browser uses the app-server JSON-RPC protocol directly,
so app-server methods remain available without a second server API.

## Independent installation

From the repository root, choose either or both builds:

```sh
# CLI only; does not build or install the Web UI.
./build-linux.sh -j 2

# Web UI only; does not build the CLI, TUI, or app-server.
cargo build --manifest-path codex-rs/Cargo.toml -p codex-web-ui --bin codex-web -j 2
```

The CLI build script places debug output in `~/.cache/codex-target/debug/codex`.
The Web command uses `codex-rs/target/debug/codex-web` unless `CARGO_TARGET_DIR`
is set. These are local builds and do not replace a globally installed Codex.
The existing `codex-linux` wrapper prefers a release binary if present; invoke
the debug binary explicitly when testing a newly built launcher.

For installation into a separate prefix, choose either or both commands:

```sh
cargo install --path codex-rs/cli --bin codex --root "$HOME/.local/codex-diy" -j 2
cargo install --path codex-rs/web-ui --bin codex-web --root "$HOME/.local/codex-diy" -j 2
```

Installed executables live in that prefix's `bin` directory. Invoke their full
paths to keep the system `codex` unchanged. `cargo install` uses release builds;
for local iteration, prefer the debug build commands above.
The Web assets are embedded in `codex-web`; running the installed binary needs
neither a Node.js process nor a separate frontend directory.

Web-only installations need an **existing, compatible app-server control socket**.
That backend can be provided separately; `codex-web` does not need the CLI
executable on PATH, and does not install, start, update, or stop the daemon.
It serves the page without a backend, but session actions need the socket.
It currently connects to a local control socket, not a remote TCP/WebSocket URL.

When both are installed, `codex web` finds its optional companion in this order:

1. `--web-bin PATH`, or `CODEX_WEB_BIN` when that flag is absent.
2. `codex-web` beside the running CLI executable.
3. `codex-web` on PATH.

An invalid explicit override is an error, and a missing companion produces
installation guidance. Nothing is downloaded or installed automatically. The
launcher inherits the current directory and environment; on Unix it replaces
itself with `codex-web`, preserving normal signals and exit status.

## Run

Workflow design now lives in the separately installed `codex-design` workbench.
The old `/blueprints` page, toolbar button and `/blueprint` / `/workflow` commands
are removed from this Chat host. Existing Blueprint data and backend APIs remain
available for inspection; they are not imported into the new product automatically.
See [`codex-design/README.md`](../../codex-design/README.md).
Codex Design architect, builder, worker and supervisor threads are excluded from
the ordinary project/session list by `originator: codex-design`, a
`codex_design_*` thread source, or a working directory inside the design home.
`/btw` opens an ephemeral question that is not saved in session history; `/side`
explicitly creates a persistent question branch.

Closing a temporary `/btw` panel discards its display and interrupts only that
temporary request. Ordinary Chat, subagent viewing and task memory remain available.

Start the daemon with the Codex build you want to use, then run the web host:

```sh
./codex-linux app-server daemon start
./run-web-ui.sh
```

Open the loopback URL printed by the web host. The UI reads the same
`CODEX_HOME` and daemon socket as the CLI. An already-running daemon is reused;
starting the CLI again does not replace that process. Set
`CODEX_APP_SERVER_SOCKET` to connect to a different local app-server socket, or
`CODEX_WEB_UI_PORT` to select a fixed web port. Stop the web host with Ctrl-C;
the app-server daemon keeps its normal lifecycle.
The Linux `run-web-ui.sh` helper builds the standalone host and atomically
publishes a runnable copy under `$XDG_CACHE_HOME/codex-web-ui/bin` (default
`~/.cache/codex-web-ui/bin`). This keeps the running executable on WSL's Linux
filesystem when the checkout and build output are under `/mnt/d`; rebuilding
does not write into the executable used by the existing Web process. It does
not add anything to PATH or modify the global Codex installation.

## Sandbox and approvals

Use the shield button above the composer, `/permissions`, or `/settings` to
choose Read Only, Default (workspace write), or Full Access, then click Apply.
The Sandbox and Approval policy selectors can also be adjusted independently.
Never ask alone keeps sandbox restrictions; the Full Access preset selects
unrestricted execution together with Never ask.

With a session selected, changes apply to subsequent tool executions in that
session. The UI waits for the app-server's settings notification before showing
them as applied. Server policy rejections remain visible in the dialog. Existing
custom profiles are preserved when only the approval policy is changed.

With no session selected, choices are saved as browser defaults for new sessions;
select Server default in both selectors to clear them. These preferences do not
rewrite the server configuration or change other sessions. Parent-managed agents
and saved history views cannot change permissions here.

Approval requests open in a separate modal above Chat and other
dialogs. Long commands, paths and file details scroll inside the card; decision
buttons remain outside that scrolling region. Escape leaves the request pending,
and queued requests preserve the current card's reading position.

Error notifications remain until dismissed. Their text can be selected, scrolled
and copied using the copy button, including in modal dialogs.

## Sign in

Click the account row at the bottom of the sidebar to sign in with ChatGPT,
use a device code, or save an OpenAI API key. Browser and device flows show an
explicit link to open in a separate tab; the Web UI follows the daemon's login
completion notifications. A pending login can be reopened or canceled. API keys
are sent over the local bridge to `account/login/start`, saved by the app-server
using its configured credential store, and cleared from the Web form. The Web UI
does not persist keys in browser storage. Saving a key does not validate it by
sending a model request.

Account changes from CLI and other connected clients update the Web sidebar.
Sign-out requires confirmation because all clients using this daemon share its
authentication. Login methods respect app-server policy when the server exposes
it, and server-side errors remain visible. Providers that do not require OpenAI
authentication can be used without this login; third-party provider credentials
remain part of the app-server configuration, not the OpenAI API key form.

If no daemon is running, the Web host still serves the page, with connection
instructions and automatic reconnect. Sessions, model requests, and sign-in need
the app-server. Starting the backend later reconnects the existing page; the Web
host does not start or install it automatically. The default socket is under
`CODEX_HOME/app-server-control`; use `--socket` when the backend uses another path.

The standalone binary and launcher accept the same Web host options:

```sh
codex-web --port 4178 --socket /path/to/app-server-control.sock --state-dir /path/to/web-state
codex web --port 4178 --socket /path/to/app-server-control.sock --state-dir /path/to/web-state

# Local builds without modifying PATH or the global Codex installation:
~/.cache/codex-target/debug/codex web --web-bin "$PWD/codex-rs/target/debug/codex-web"
./run-web-ui.sh --port 4178
```

Flags override `CODEX_WEB_UI_PORT`, `CODEX_APP_SERVER_SOCKET`, and
`CODEX_WEB_UI_STATE_DIR`, respectively. Port 0 (the default) tries 4178–4197,
then asks the OS for an available port. A nonzero port binds that port exactly.
`codex-web --help` and `codex web --help` describe their respective arguments;
`codex web --version` reports the installed Web binary's version.

The host binds only to `127.0.0.1`, checks the exact Host and Origin on WebSocket
upgrades, and rejects browser connections from other origins. It connects to
the daemon through the private Unix socket and relays app-server frames without
rewriting them.

## Current coverage

The current browser surface implements these common TUI workflows:

- Open the dedicated Agents pane from the toolbar or `/agents`. It lists real
  spawned descendants of the current session, including nested and archived
  agents, with nickname, role, model/effort and the last known status. It uses
  app-server parent relationships, not Web question-fork metadata. Agent threads
  stay out of the ordinary project session list. Older servers without ancestor
  filtering fall back to paged spawn-source metadata and local parent traversal.
  Already-loaded agents are also recovered on connection, including ephemeral
  children. Discovery errors remain visible with a refresh action.
- Select an agent to open its existing conversation in a tabbed split pane.
  The viewer has its own connection and reuses transcript paging, Working,
  reasoning summaries, streaming, nested tool disclosures, diffs, approvals,
  usage, and user-message navigation. Only the selected agent mounts a viewer;
  discovery loads metadata rather than every child's transcript. The parent
  retains its own draft, execution state and reading position. Tab drafts are
  kept separately, while selected tabs and pane visibility are saved per root
  in browser session storage. Closing a tab or pane releases its viewer and
  never stops, deletes, archives or forks the agent. Question-fork tabs remain
  separate; opening either kind of pane closes the other's viewer. Small screens
  show the Agents pane at full width, with Close returning to the parent.
- Send a message directly when the agent explicitly reports
  `canAcceptDirectInput: true`. Parent-owned agents and servers without that
  capability expose viewing controls instead. A loaded agent's active turn can
  be interrupted without stopping the parent. If attachment fails, the viewer
  attempts a metadata-only read plus paged saved history and labels the view as
  saved history; Reconnect retries live attachment. The parent-question action
  attaches an agent reference to the parent's next message without submitting it.
  Live lifecycle notifications update the pane, and while open it refreshes
  lightweight metadata every eight seconds while visible, without loading more
  conversations or repeatedly resuming agents. Reconnection refreshes discovery.
- Start a session in an absolute workspace path, resume recent or archived
  sessions, group them into projects by working directory, search either list,
  and page through older sessions. Each project can start a session in its
  directory. Both the home working-directory field and the new-session dialog
  browse matching local directories as you type; add a trailing slash to enter
  a directory and list its children.
- Load earlier turns from a resumed conversation while keeping the current
  reading position stable.
- Open the complete user-message directory with the toolbar or `/messages`.
  It scans persisted items independently of the visible turn page, includes
  steering messages, and loads earlier pages and turn details before jumping.
  Jumps update the transcript anchor so subsequent layout changes retain the target.
- `/status` shows session configuration and usage. After resume, the Web host
  reads the last saved usage from the local rollout, independently of daemon
  replay notifications. Reads are limited to the final 8 MiB of a regular JSONL
  file under `CODEX_HOME/sessions` or `archived_sessions`, with its session identity
  verified. Missing statistics remain unavailable; this does not estimate token
  counts or fetch the model's prompt. Live usage notifications take priority.
  Compressed or remote rollouts rely on app-server usage notifications.
  The percentage beside cumulative Total tokens reports the most recent
  request's tokens divided by the model context window; it is omitted when
  either value is unavailable.
- Hide projects by working directory and restore them from the sidebar's
  hidden-projects dialog. This is a browser-local preference, shared across
  tabs on the same origin. It filters normal, archived, search, and recent
  directory lists, including new CLI sessions in those directories. It never
  deletes, archives, or interrupts sessions. Restoration works even when the
  directory is absent from the currently loaded session page.
- Stream user and agent messages, render common tool and file-change items,
  interrupt a running turn, steer it with a follow-up, and attach images.
- Show immediate sending feedback and live execution stages. Each turn's
  intermediate messages, reasoning summaries, and tool calls live inside a
  collapsed `Worked for ...` disclosure, with the final answer outside. During
  execution the label reads `Working for ...`. Saved turn timing is used when
  available; older history without timing shows `Worked`. Tools have a second
  disclosure for full details, with no output preview or automatic expansion.
  Raw reasoning is not rendered. Markdown uses marked and DOMPurify.
- Follow output until the reader scrolls away. Streaming updates preserve the
  reading position, text selection, and tool disclosures. The bottom button or
  sending a message resumes following; opening a session starts at the bottom.
- Select a model and reasoning effort, change the session approval policy, and
  inspect the latest diff or event activity.
- Open file links in a file-change tool or the Changes sidebar to inspect diffs
  in a large dialog. It supports file selection, old/new line numbers, unified,
  split and raw views, wrapping, hunk navigation, copying and patch downloads.
  Adds/deletes use their recorded content; updates use their recorded patch.
  Historical tool calls remain separate, and unsupported/binary patches retain
  their raw text. The dialog preserves its snapshot until explicitly refreshed;
  it does not substitute the current on-disk file for historical changes.
- Rename, fork, compact, review, archive, unarchive, and delete a session.
- Clicking a record's question icon opens a split pane immediately and creates
  a child fork. Type and send the question in the child's own composer; the parent
  stays open with its draft and reading position. `/ask [question]` opens the same
  pane with an optional draft, without submitting it. Every question action creates
  a new child session. Child sessions that belong to the current parent appear as
  tabs in the split pane, including multiple questions forked from the same record.
  Switching tabs preserves each child's draft; closing a tab only hides it, and it
  can be reopened from the sidebar or branch list. Desktop panes are side by side
  with a draggable divider; narrow screens stack them vertically. Closing the pane
  retains its child sessions and in-page drafts while releasing the embedded page.
- A record can also be selected as context for a question in the current session.
  The selected quote appears above the composer and is attached to the next message
  without creating a child session. Record actions are icon-only controls with hover
  labels for current-session and split questions.
- The child reuses the full chat UI with its own connection, model/effort controls,
  streaming, stop button, approvals, tool disclosures, and diffs. Parent and child
  turns run independently. The first question includes the selected record as a
  quote. The toolbar and `/fork [name]` fork the current session state and open the
  result in the main workspace, including when invoked from inside a question pane.
  Independent fork actions execute immediately,
  without a creation confirmation dialog. A persistent status strip shows progress
  and errors. If opening fails after creation, Open fork retries the existing
  session instead of creating duplicates. Optional naming failures do not block
  opening the fork. Only independent navigation displays the success
  notice `已切换到独立会话`; it checks that the resumed session ID matches the fork.
- Rewind before a selected user turn (or the last turn with `/rewind`) by calling
  `thread/revert` on the current session. The selected prompt returns to the
  composer for editing; no backup session is created. Files on disk are not
  reverted, and active turns must be stopped first. A rejected revert keeps the
  original history. Once committed, the removed suffix disappears immediately;
  if reloading fails, Retry loading fetches the current history without reverting
  it again. Activity responses and queued prefetch from an older history view
  cannot reinsert removed messages or overwrite the new view's loading state.
- Review command and file-change approval requests. Requests are never
  automatically approved.
- Use `/new [directory]`, `/model [model]`, `/effort [effort]`, `/review`,
  `/compact`, `/fork [name]`, `/ask [question]`, `/rewind`, `/rename [name]`,
  `/stop`, `/archive`, `/delete`, `/settings`, and `/help` in the composer.
  `/status`, `/messages`, `/pwd`, `/diff`, and `/copy` provide local Web UI actions.
  Arrow keys select suggestions; Tab completes, Enter executes, Escape dismisses.
  Unknown commands are rejected; prefix literal slash text with `//` to send it.
  Drafts and attachments are retained while switching between sessions in the
  current page. Unsaved drafts do not survive a browser reload.

Fork registration and branch ownership are Web UI metadata stored in
`$XDG_STATE_HOME/codex-web-ui/branches.json` (default
`~/.local/state/codex-web-ui/branches.json`). Set `CODEX_WEB_UI_STATE_DIR` to
override its directory. Updates are serialized and atomically replace the file;
this metadata is separate from Codex configuration and credentials. Model
history lives in app-server threads. CLI clients can still see these fork threads
as independent records. Deleting a parent does not automatically delete these
Web UI branches; they retain their histories and can be deleted separately.
Reference-backed forks may have an empty preview and be omitted by app-server's
ordinary session list. The Web UI registers both independent forks and question
branches, then reads missing entries by ID when refreshing, searching, restoring
projects, or selecting sessions for deletion. Registrations survive a page or
web-host restart. Independent forks remain separate sidebar sessions. Older forks
still loaded in the daemon are recovered on connection. Local archive membership
is read from the rollout path because the Thread response has no archive flag.
Question panes mount before refreshing the sidebar; optional naming failures do
not prevent a pane from opening.

The bridge can carry all app-server JSON-RPC messages, but protocol transport
does not provide feature parity by itself. The browser UI still needs dedicated
interactions for the remaining TUI surfaces: configuration editing and layered
settings, additional account/provider workflows, MCP/apps, plugins, skills and their
menus, worktrees, queue management, memory, voice and realtime,
diagnostics, feedback, user verification, and terminal-specific behaviors such
as Vim input and clipboard integration. Those surfaces are still unimplemented.

## Global Settings

Open **Settings** in the global sidebar or run `/settings` (no selected session
required). The dialog groups preferences into Appearance, Conversation, Task
graph and Account. `/permissions` still opens session sandbox/approval controls.
Theme and Working-view shortcuts remain available and stay synchronized.

Display preferences are saved in this browser and synchronized across tabs and
embedded subagent/question panes. They apply immediately to loaded history and
new content without changing messages or model context. The separately labeled
output-format preference affects instructions for new Web sessions only.
Task graph enablement
instead writes backend configuration for new sessions; account management opens
the existing shared backend sign-in interface.

## Formulas

Assistant Markdown (including reasoning, plans and readable agent prompts) supports
inline `$...$` / `\(...\)` and display `$$...$$` / `\[...\]` LaTeX. KaTeX, styles and WOFF2 fonts
are bundled locally; rendering does not use a CDN or alter model context.
Wide display formulas scroll horizontally. Invalid or unfinished formulas retain
their source text.

By default only expressions with explicit math delimiters outside code are
rendered. Inline code and all code blocks stay literal, including math/latex/tex
fences. Plain-text and math code blocks have an on-demand **Formula preview** /
**Source** toggle. Preview is best-effort, retains the original code, and updates
as content streams. Unrecognized or invalid formulas display a notice and keep
the source visible. **Copy code** always copies the original code, even while
previewing. Programming-language blocks and raw tool output have no preview.
Per-block preview choices are local to the currently loaded transcript.

Settings → Conversation includes **Request standard math formatting**, enabled
by default for newly created Web sessions. Before starting a session the Web UI
reads effective config for its working directory and appends a short preference
for `$...$` / `$$...$$` to existing developer instructions. It does not overwrite
those instructions, edit the global config, modify user messages, or reinject
instructions on every turn/resume. Failed config reads abort session creation
rather than risk dropping existing instructions. Existing/forked sessions are
not rewritten, and compliance is not guaranteed. Disable the preference to use
the backend's original instructions unchanged.

Under **Experimental automatic recognition**, independently enable **LaTeX in
inline code** and **LaTeX in code blocks** to recognize formula-only code, such as `y_t`,
`y_<t`, sampling expressions and pure summation/probability formulas.
Named operands in equations (such as `p = student = π_θ`) render as upright
identifiers. Multi-line equation blocks retain separate, aligned rows. Automatic
recognition is off by default; previous explicit choices are preserved. It cannot
reliably distinguish all math from code, so prefer strict rendering/manual
preview. Automatically previewed blocks retain their source and copy button too.
Delimited code expressions and math/latex/tex blocks can also contain standard LaTeX.
Invalid expressions fall back to literal code. Programming-language blocks,
filenames, mixed explanations and unmarked prose are never reinterpreted.
User messages remain literal to preserve their original text and copy behavior.

## Frontend Development

`static/app.js` owns protocol and session state; `static/transcript.js` owns
message rendering and reading position; `static/diff-view.js` owns file-diff
presentation using the bundled jsdiff parser. `static/agents.js` owns subagent
discovery, metadata, hierarchy and viewer tabs. The Rust host embeds these files, so
rebuild and restart the web host after editing them. No global Codex install is
changed. Generated `static/vendor.js` and `static/math.css` are included so Rust builds do
not require Node or network access.

To update the bundled Markdown libraries or run browser regression tests:

```sh
cd codex-rs/web-ui/frontend
npm ci
npm run build
npx playwright install chromium --only-shell
npm test
```

Tests serve local assets and simulate the WebSocket protocol. They do not send
model requests or alter real sessions. Desktop and mobile screenshots are
written under `frontend/test-results/`.
## User preferences

Open **Settings → Preferences** or use `/prefs` to manage global, project and session preferences through the shared backend. The panel distinguishes saved values from versions already loaded into the current model context. See [the user preferences guide](../../docs/user-preferences.md) for TUI commands, extraction triggers and rewind behavior.
