# ClaudeherdrUx

A local browser front end for the Claude Code CLI, with a second view onto your
[herdr](https://herdr.dev) workspaces, tabs and panes.

Each topic in the page runs a real `claude` process, so it uses the same login, settings,
global skills, MCP servers and tools as the terminal. Agents that live in herdr panes keep
running in herdr; the page only reads them and sends them input.

This is a personal tool, shared in case it is useful. It is two files with no dependencies
(`server.js` and `public/index.html`), so it is easy to read and change. See
[Making it yours](#making-it-yours).

## Run it

You need Node.js 18 or newer and the `claude` CLI, already logged in.

    npm start          # then open http://localhost:4517

There is nothing to install and no build step. Stop it with Ctrl+C. The server listens on
127.0.0.1 only and rejects requests from other origins. There is no login, so do not expose
the port to a network.

Settings are environment variables:

| Variable | Default | What it is |
| --- | --- | --- |
| `PORT` | `4517` | Port the page is served on |
| `CLAUDEHERDRUX_CWD` | `./workspace` | Folder new topics start in |
| `CLAUDE_BIN` | `claude` | Path to the Claude Code CLI |
| `HERDR_BIN` | `herdr` | Path to herdr |
| `HERDX_BIN` | `herdx` | Path to the multi-host herdr wrapper (see below) |

Topic history and uploaded files are kept in `./data`. Both `data/` and `workspace/` are
ignored by git.

## What is in the page

- **Topics** (left): one conversation each, with its own memory. "New topic" keeps the
  old one; "Clear" deletes the current one and starts clean.
- **Questions** (right): click to jump to any earlier question, or Alt+Shift+Up / Down.
- **Search** (Ctrl+K): finds text in every topic and in local herdr conversations.
- **Attachments**: paste, drop or pick images and files. Images are sent to Claude
  directly; other files are saved under `data/uploads` and named in the prompt.
- **Queue**: messages sent while Claude is working wait their turn; Stop puts them
  back in the box.
- **Notifications**: a dot and a count in the tab title mark anything that finished or
  needs an answer while you were elsewhere; "Notifications" in the `⋯` menu adds
  desktop notifications.
- Side panels: drag their edges to resize, Alt+[ and Alt+] to hide.
- Type `/` for skills and commands. Esc or Stop interrupts.
- Permission prompts and Claude's questions appear in the page.

## Herdr

The herdr part is optional. Without it the page still works and shows only Topics.

When it is available, the left panel shows the herdr layout for every host: workspace, tab,
pane. Everything keeps running in herdr; the page is a second view.

- Local Claude agents are shown as the same scrollable question/answer view, read
  from the agent's own session transcript. Remote agents and plain shells show
  their terminal screen.
- The message box sends a prompt to an agent, or runs a command in a shell pane.
- "Terminal" shows the pane's live screen in colour. Click the screen to type straight into
  the pane (keys, Enter, arrows, Tab, Ctrl+C, paste); the buttons under it send single keys.
  `Ctrl+<` or a click in the message box leaves it. It opens by itself when an agent is blocked
  on an approval prompt.
- The pane the server itself was started from is shown read only, so the page cannot type into
  its own server.
- Hover a host, workspace or tab and press "+" to add a workspace, tab or split pane.

### Names

The left panel and the header follow herdr's own layout. The left panel is a tree: workspace,
then tab, then pane (the pane's label, or its short id such as `p1`). The header shows the
workspace with its tabs as buttons, and the panes of the current tab when there is more than
one. This app's own conversations are the `Topics` workspace, one numbered tab per topic.
Hover a tab or pane to see the first question or the agent's title.

The left panel is one navigator: the herdr tree, with the workspace you are in highlighted,
and under it a single `Topics` line that unfolds when you want to switch topic (its `+` starts
a new one). Click a workspace to fold it; a tab with a single pane is one line. Notifications,
the folder for new topics, the key list and "Delete all topics" are in the `⋯` menu at the top.

## Keys

- The message box follows Claude Code's `editorMode` (vim or normal); the "vim: on/off"
  switch under the box overrides it. Supported: h j k l w b e 0 ^ $ gg G, i a I A o O,
  x r, d/c/y with a motion, dd cc yy, D C, p P, u.
- herdr keys work in the page. All of herdr's default bindings are built in, and the `[keys]`
  section of `~/.config/herdr/config.toml` replaces them per action, so the page matches your
  terminal. "Topics" counts as the first workspace and each topic as a tab. Press the prefix,
  then `?`, for the full list of active bindings.
- With the prefix: `g` go to any workspace/tab/pane (popup with a filter; the places you were
  in last come first), `w` workspace picker, `1..9` tab by number, `tab` / `shift+tab` and
  `h j k l` step through the panes of a tab, `v` / `minus` split, `x` close pane,
  `shift+w` / `shift+t` / `shift+p` rename workspace / tab / pane, `z` zoom (hide both side
  panels), `b` left panel, `o` open what needs attention, `shift+r` reload the key config.
  Not carried over: detach, settings, resize mode, scrollback editing and worktrees.

**If a key does nothing, or the browser does something else.** A page only receives the keys
the browser passes on. Shortcuts that belong to the browser, to one of its extensions or to
the operating system are taken first, and a page cannot override them. This mostly affects
direct bindings with Alt/Option or Cmd. The prefix form of the same action always reaches the
page, and so do double-click to rename and `r` in the tree. To free a direct binding, look in
`chrome://extensions/shortcuts` and in the browser's menus for the same combination, or bind
the action to another key in herdr's config.

### Things the browser adds

- Hover a question: **Fold** its answer, **Copy answer**, or **Ask again** (puts the question
  back in the box to edit). `Alt+Z` folds every answer into a one-line outline and opens them
  again.
- Select text in an answer and press **Quote in message** to ask about exactly that part.
- The browser's back and forward buttons move between the places you were in, and the address
  can be bookmarked.
- Double-click a workspace, tab, pane or topic name to rename it.
- `Ctrl+<` / `Ctrl+>` (with or without Shift, so `Ctrl+,` / `Ctrl+.` too) move left and right between the tree, the message box and the question
  list. `Ctrl+H` / `Ctrl+L` do the same, but some browsers keep `Ctrl+L` for the address bar.
- Those keys move between the tree, the message box and the question
  list. In a list: `j`/`k` or the arrow keys move and the middle follows (a question scrolls into view, a pane or
  topic opens) while the keyboard stays in the list; `g`/`G` jump to the first/last row, Enter
  stays on that place and moves to the message box, `h`/`l` fold, `r` renames, `/` searches, Esc
  goes back to the message box. `Ctrl+K` goes straight to search; Up/Down step through the results.
  To get back to the message box: Esc from a list or from search, or `Ctrl+>` from the left side and `Ctrl+<` from
  the right.
- Page Up / Page Down scroll the conversation from the message box (`Ctrl+U` / `Ctrl+D` when
  the box is empty).
- Rename, new and close use small in-page dialogs, so the browser cannot suppress them. In
  Topics, "rename tab" names the topic.

## Making it yours

Everything is in two files. `server.js` is a plain Node HTTP server; `public/index.html` is
the whole page (markup, styles and script). Edit, restart the server, reload the page.

**Only Topics, no herdr.** Nothing to do. If the herdr commands are missing, the herdr tree
simply does not appear.

**The herdr integration.** The server does not talk to herdr directly for most things. It
calls a small command named `herdx`, which is the author's own wrapper that drives herdr on
several machines (local and over ssh) from one CLI. It is not part of this repository. To use
the herdr view you have two choices:

1. Provide your own `herdx` (any executable on `PATH`, or point `HERDX_BIN` at it) that
   answers the commands below. For a single machine each one is a thin layer over the `herdr`
   CLI.
2. Change the `herdx(...)` calls in the `// ---------- herdr ----------` section of
   `server.js` to call `herdr` directly.

What the server expects from `herdx`:

| Call | Purpose |
| --- | --- |
| `herdx status --json` | The layout. A JSON list with one entry per host: `{ host, workspaces: [{ workspace_id, label, agent_status }], tabs: [{ tab_id, workspace_id, label }], panes: [{ pane_id, tab_id, workspace_id, label, cwd, foreground_cwd, agent, agent_status, agent_session: { value }, terminal_title_stripped }] }` |
| `herdx ws HOST NAME [--cwd DIR]` | New workspace |
| `herdx tab HOST:WORKSPACE NAME [--cwd DIR]` | New tab |
| `herdx split HOST:PANE --dir right\|down` | Split a pane |
| `herdx spawn NAME (--ws HOST \| --tab HOST:WS \| --split HOST:PANE --dir D) [--cwd DIR] --label NAME` | New pane with a Claude agent started in it |
| `herdx rename TARGET LABEL` | Rename a workspace, tab or pane |
| `herdx close --force TARGET` | Close a workspace, tab or pane |
| `herdx HOST agent prompt PANE TEXT` | Send a prompt to an agent |
| `herdx run TARGET TEXT` | Run a command in a shell pane |
| `herdx keys TARGET KEY...` | Send named keys |
| `herdx HOST pane ...` | Passed through to `herdr pane ...` on that host |

Targets are written `HOST:ID`, for example `mac:w1` (workspace), `mac:w1:t2` (tab) or
`mac:w1:p1` (pane). For panes on the local machine the server calls `herdr pane read`,
`herdr pane send-text` and `herdr pane send-keys` directly. The local host's name is read
from `~/.config/herdx/hosts.json` (the host whose `type` is `local`) and defaults to `mac`;
change `LOCAL_HOST` in `server.js` if yours differs.

**Keys.** herdr's built-in bindings are the `HERDR_KEYS` table in `server.js`; your own
`config.toml` overrides them at run time and is never copied into the project. What each
action does in the page is `herdrAction()` in `public/index.html`, and the page's own keys
are the `keydown` handlers near it.

**Claude options.** The flags each topic's `claude` process starts with are in `startProc()`
in `server.js` (permission mode, model, resume). The idle time after which a quiet process is
stopped is `IDLE_MS`.

**Look.** Colours are CSS variables at the top of `public/index.html`.

## Licence

MIT. See [LICENSE](LICENSE).
