# Souvenir

Claude Code plugin (`asymptomatik-souvenir`) that gives Claude a memory across sessions: search past conversations by meaning or by exact text, and search your project's documentation and code by meaning.

[Presentation](https://asymptomatik.com/souvenir) · [Documentation](https://asymptomatik.com/docs/souvenir)

## Why

Claude Code has no memory between sessions. Every conversation starts from zero — previous decisions, discussions, and context are gone. The user ends up re-explaining the same things, and Claude ends up re-discovering what was already established.

After context compaction, it gets worse: the summary captures *what* was done but loses *why* — the trade-offs considered, the approaches rejected, the edge cases discovered along the way. Claude fills these gaps with plausible reasoning that may contradict what was actually decided.

| Without | With souvenir |
|---------|---------------|
| "We discussed this yesterday" → "I don't have access to previous conversations" | `souvenir_search` → answer in seconds |
| After compaction: lost decisions, re-does work | Full transcript searchable, recovers exact context |
| Claude Code deletes transcripts after 30 days | Every session archived in full, readable and searchable for good |
| New session on existing project → starts blind | Indexed documentation and code, searchable by meaning not just keywords |

## What it does

- **Keep every conversation** — every line of every session (and the large tool outputs and images Claude Code saves beside them) is archived in souvenir's database; Claude Code deletes its own transcripts after 30 days (`cleanupPeriodDays`), souvenir keeps them
- **Search past conversations** — what was discussed, decided or built, in this project or across all of them
- **Search project files** — index the documentation of the current project, then its code and config, for search by meaning
- **Read transcripts** — browse a past session or jump to the exact moment a search found
- **Cite a past session with `@`** — the recent sessions of the project appear in Claude Code's `@` menu; citing one gives Claude its summary, the files it touched and its last exchanges
- **Recap a session, explain a file** — the `recap` and `why` commands (MCP prompts)
- **Ask before destroying** — restoring a file, clearing or rebuilding an index, deleting a deleted project's history: Claude Code asks you to confirm first
- **Stay up to date by itself** — new messages are archived and indexed in the background as you work
- **Tell Claude when to use it** — at the start of every session, Claude receives short instructions: search past work before asking you to repeat it, find a detail lost in a compaction, prefer `souvenir_tree` for an overview

## How it works

1. Claude Code writes every conversation to `~/.claude/projects/` as transcript files, and deletes them after 30 days by default.
2. souvenir copies them into its own database as they are written: every line, compressed, for every project (at server start and after each interaction; no embedding server needed). Reading, listing and searching sessions use this archive, so a session stays complete after Claude Code deletes its file.
3. A background hook then splits what is new into chunks (what the user wrote with the whole reply that follows; a long exchange in several overlapping parts, never cut) and turns each chunk into a vector with an **embedding model**. Vectors are stored in the same SQLite database with [sqlite-vec](https://github.com/asg017/sqlite-vec).
4. When Claude searches, the query is turned into a vector too, and the closest chunks are returned. The default **hybrid** mode combines this meaning-based search with exact text matching over the whole archive.

**Updating.** [Update the plugin](#update), then open your Claude Code sessions again (a session already open keeps the version it started with). Your index is kept, and improved in the background as you work: `souvenir_index status` shows the progress.

**Partial sessions.** A session whose transcript Claude Code deleted before souvenir could keep it whole is listed as **partial**: its search excerpts are kept, shown and searchable, and never deleted. A session known only from Claude Code's old session index, with nothing kept, is listed as **lost**.

The embedding model runs on a server of your choice:

- **Ollama (default)** — a local [Ollama](https://ollama.com) server with the `embeddinggemma` model. Everything stays on your machine.
- **Any OpenAI-compatible API** — OpenAI, LM Studio, vLLM, a llama.cpp server, Ollama's `/v1` endpoint... Text chunks are then sent to that server.

Text search (`mode="text"`) and the archive never need the embedding server.

## Requirements

- **Node.js >= 22.13** on your `PATH` (souvenir uses Node's built-in `node:sqlite`)
- Windows x64, Linux x64 or macOS (Intel and Apple Silicon). Linux arm64 is not supported yet (no sqlite-vec build).
- An embedding server: [install Ollama](https://ollama.com/download) for the default setup. The model is downloaded automatically on first use (or run `ollama pull embeddinggemma` beforehand).

## Installation

In a terminal (not inside Claude Code):

```
claude plugin marketplace add djethino/asymptomatik-claude-plugins
claude plugin install asymptomatik-souvenir@asymptomatik
```

Or inside Claude Code, with the `/plugin` menu: add the marketplace `djethino/asymptomatik-claude-plugins` in **Marketplaces**, then pick the plugin in **Discover**.

Then open a new Claude Code session and run **`/asymptomatik-souvenir:souvenir-init`**: it checks the setup, helps fix or change it, and builds the first index.

### Update

In a terminal:

```
claude plugin marketplace update asymptomatik
claude plugin update asymptomatik-souvenir@asymptomatik
```

Or in the `/plugin` menu: **Installed**, then the plugin, then **Update now**. Then open your Claude Code sessions again.

> Upgrading from `claude-souvenir` (≤ 0.3): the plugin was renamed (Claude Code reserves the `claude-` prefix). Uninstall `claude-souvenir`, install `asymptomatik-souvenir`. Your index is kept and migrated automatically on first start (about a minute for a large history).

## Commands

| Command | What it does |
|---------|--------------|
| `/asymptomatik-souvenir:souvenir-init` | Guided setup: checks the embedding server, changes the settings with you, builds the first index. `ollama`, `openai` or `change` as argument goes straight to changing the settings |
| `/asymptomatik-souvenir:souvenir-status` | Settings, server health, index size and whether it matches the current model |
| `/asymptomatik-souvenir:souvenir-docs <path>` | Add project files to the search index (`list`, `status`, `build`, `sections <file>` also work) |

You can also just ask ("set up souvenir", "is souvenir working?"): Claude uses the same steps.

The MCP server also offers two prompts, listed in the `/` menu as `recap (MCP)` and `why (MCP)`:

| Prompt | What it does |
|--------|--------------|
| `recap [session_id]` | Recaps a past session: goal, decisions and their reasons, files changed, what was left open. Without an id, the latest session that is not the current conversation |
| `why <file>` | Explains why a file changed: souvenir searches the conversations that mention it, Claude reads the moments that matter (and the git history) and answers chronologically. Claude Code splits arguments on spaces, so give a path without spaces |

## Citing past sessions

Type `@` in Claude Code: the 50 most recent sessions of the current project are listed (date and summary) next to your files. Citing one attaches its digest to your message: header, files it touched, its last 20 entries, and how to read further. Any session, from any project, can be cited by its URI: `souvenir://session/<session_id>` (ids from `souvenir_sessions`).

## Confirmations

These actions ask you to confirm in a Claude Code dialog before running, with what they will do: `souvenir_docs` `restore`, `clear` and `build` with `rebuild=true`, `souvenir_index` `rebuild`, `souvenir_projects` `clean`. Their checks run first, so you are only asked for an action that can be done.

A session that cannot show a dialog (`claude -p`, the Agent SDK) cancels the question: these actions then need an interactive session. A client without elicitation support runs them without asking, as before, except `souvenir_projects` `clean`, which deletes the only copy of conversations and is refused without your answer.

## Configuration

Souvenir works without configuration if Ollama runs locally. Settings are plugin options, changed with `/asymptomatik-souvenir:souvenir-init` or directly with `/plugin configure asymptomatik-souvenir@asymptomatik` (then `/reload-plugins`).

| Option | Default (empty) | Description |
|--------|-----------------|-------------|
| `embedding_provider` | `ollama` | `ollama` (Ollama API) or `openai` (any OpenAI-compatible `/v1/embeddings`) |
| `embedding_url` | `http://localhost:11434` · `https://api.openai.com/v1` | Server base URL; for `openai` it ends in `/v1` |
| `embedding_model` | `embeddinggemma` · `text-embedding-3-small` | Model name as the server knows it |
| `embedding_dimensions` | native size | Shorter vectors, only for models that support it (OpenAI text-embedding-3, Matryoshka models) |
| `embedding_api_key` | none | Only if the server requires one. Stored in your system's secure storage |
| `db_path` | `~/.claude/ASymptOmatik/souvenir/souvenir.db` | Absolute path of the database: the archive of every session and the search index |

Examples:

| Setup | Options |
|-------|---------|
| Ollama on another machine | `embedding_url` = `http://192.168.1.10:11434` |
| Another Ollama model | `embedding_model` = `nomic-embed-text` |
| LM Studio | `embedding_provider` = `openai`, `embedding_url` = `http://localhost:1234/v1`, `embedding_model` = the model id shown by LM Studio |
| OpenAI | `embedding_provider` = `openai`, `embedding_api_key` = your key |

**Models.** Many embedding models expect a prefix on documents and queries; souvenir adds the right one for known models: embeddinggemma, nomic-embed-text, mxbai-embed-large, snowflake-arctic-embed (v1, v2), bge-large, bge-m3, multilingual-e5 / e5, qwen3-embedding, all-minilm, granite-embedding, paraphrase-multilingual, OpenAI text-embedding-3. Other models work too, without prefix.

**Changing the model.** Vectors from different models (or sizes) cannot be compared. After changing the provider, model or dimensions, searches report that the index is incompatible until you either restore the previous settings or re-embed everything: `/asymptomatik-souvenir:souvenir-init` guides you, or ask Claude to run `souvenir_index action="rebuild" project="all"`. Re-embedding re-creates the chunks from the archive and embeds the excerpts of partial sessions again: nothing of your history is deleted.

## Usage

Ask Claude in plain words; it picks the tools. Some examples:

| Scenario | Tool call Claude makes |
|----------|------------------------|
| "What did we decide about X?" | `souvenir_search query="decision about X"` |
| "Show me the session where we built the auth system" | `souvenir_search query="auth system implementation"`, then `souvenir_read` |
| "Search my project documentation" | `souvenir_docs action="add" path="docs"`, then `souvenir_search source="docs" query="..."` |
| "Find all sessions for this project" | `souvenir_sessions` |
| "Recover context after compaction" | `souvenir_search query="..." session_id="current"` |
| "Show me the project structure" | `souvenir_tree` or `souvenir_tree depth=2 stats=true` |
| "Where were we last time?" | the `recap` prompt from the `/` menu, or cite the session with `@` |
| "Why is this file like this?" | the `why` prompt with `src/index.ts` |

The first semantic search in a project indexes its existing history; with a long history this takes a few minutes. Progress is shown; press **Esc** to stop waiting (indexing continues in the background) and use `mode="text"` meanwhile. Later searches are incremental and near-instant.

## MCP tools

`souvenir_search`, `souvenir_read`, `souvenir_sessions` and `souvenir_tree` are marked read-only: Claude Code runs several of their calls in parallel. `souvenir_read` and `souvenir_tree` results stay in the conversation up to 100,000 characters (Claude Code's default moves results over 50,000 characters to a file).

### souvenir_search

Search through transcripts and/or project files.

| Parameter | Description |
|-----------|-------------|
| `query` | Natural language search query, exact term, function name, error message... |
| `mode` | `hybrid` (default), `semantic`, or `text` |
| `source` | Where to search: `transcripts` (default, past conversations), `docs`, `code`, `config`, `project` (all indexed files), `all` (conversations, then indexed files) |
| `project` | Whose conversations to search. Default: current. Use `"all"` for all projects. Indexed files are always those of the current project |
| `session_id` | Limit to a session. Use `"current"` for the active session |
| `role` | `user` (passages containing a user message), `assistant` (containing a reply), or `both` |
| `date_from` / `date_to` | ISO date range filter |
| `include_subagents` | Also search what subagents wrote. Default: false, in every mode. A subagent named by `session_id` is always searched |
| `max_results` | 1-50, default 10 (for each list with `source="all"`) |
| `offset` | Pagination offset (in each list with `source="all"`) |
| `case_sensitive` | For text mode |
| `regex` | For text mode: treat query as regex |

`source="all"` answers with two separate lists, as their scores do not compare: conversations, then files. The session, role and date filters apply to conversations only. When one of the two cannot be searched (no indexed files, text mode, an error), its list says why and the other is still shown. In a project with indexed files, Claude is told at the start of the session that they exist and how to search them.

Before a semantic or hybrid search, the project's new messages are indexed (with progress shown), so the search covers the whole conversation. While a project is indexed for the first time, which can take a while with a long history, it is indexed in the background instead: a search says how far it is and to search again later for complete results (`souvenir_index status` shows the progress too). Text mode always searches the whole archive.

Filters are applied inside the vector search, so a filtered search still returns up to `max_results` matches. Every page ends with the offset of the next one; semantic and hybrid searches have no fixed total (the nearest matches keep coming), so they show "N+" while more exist. When hybrid search cannot run one of its halves (embedding server down, incompatible index), the answer says so and shows the other half. Results include hints about matches in the other source (transcripts ↔ project files). When a session is resumed or forked, Claude Code copies earlier messages into the new session's transcript: a match found in several sessions with the same entry and the same text is shown once, with the other sessions listed ("also in session(s)").

### souvenir_read

Read conversation entries from a session, from the archive (complete even when Claude Code deleted the transcript). A partial session shows its excerpts, marked as such.

| Parameter | Description |
|-----------|-------------|
| `session_id` | Session UUID (from search results or `souvenir_sessions`) or `"current"` |
| `saved_file` | A file Claude Code saved with a session (a large tool output or an image in `tool-results/`), by the path a tool result gives: returned from the archive, images as images. No `session_id` needed |
| `project` | Project of the session. Default: current (other projects are searched if the session is not found) |
| `around_uuid` | Center output around a specific entry UUID from search results (`max_entries=1` shows that entry in full) |
| `from_line` | Start from JSONL line number. Omit to read from the end (most recent) |
| `max_entries` | Entries per page (1-200, default 20) |
| `context_turns` | Turns before/after when using `around_uuid` (default 3) |
| `before_turns` / `after_turns` | Asymmetric context around target |
| `detail_level` | `conversation` (default), `compact`, `full`, `files` or `tools` |
| `entry_types` | Comma-separated entry types. Default: `user,assistant,summary` (add `progress` if needed) |

Pagination hints are included in every response for navigation.

### souvenir_sessions

List all sessions for a project.

| Parameter | Description |
|-----------|-------------|
| `project` | Project filter |
| `search` | Filter by summary or first prompt text |
| `date_from` / `date_to` | Date range |
| `sort` | `newest` (default), `oldest`, or `messages` (most entries first) |
| `max_results` | 1-50, default 20 |
| `offset` | Skip the first N sessions; the footer gives the next page's offset |
| `include_sidechains` | Include subagent sessions |

Each session shows its entry count, the same count `souvenir_read` pages through. Sessions whose transcript Claude Code deleted are listed from the archive; those deleted before souvenir could keep them whole are marked **PARTIAL** (excerpts only) or **LOST** (nothing kept).

### souvenir_projects

List all projects with conversation history.

| Parameter | Description |
|-----------|-------------|
| `action` | `list` (default) or `clean` (delete what souvenir kept of one project, or of every project whose folder no longer exists, after your confirmation) |
| `project` | For `clean`: the only project to delete (exact directory name, or path) |
| `search` | For `list`: filter by path |

Lists the projects Claude Code still has and those it deleted whose sessions are in the archive. A project whose folder no longer exists is marked `[folder deleted]`; `clean` deletes its archived conversations, which can be the only copy left, so it only runs when you ask and confirm. A project on a drive that is not available (unplugged, not mounted) is marked `[drive not available]` and never cleaned. A project's path comes from Claude Code's session index or from its transcripts; a project whose path cannot be found is shown `[path unknown]` and never cleaned.

These limits apply to `clean` without `project`. With `project`, it deletes that project's archived conversations only, whether or not its folder exists (the folder is not touched). It is refused while Claude Code still has transcripts of the project, which souvenir would archive again.

### souvenir_index

Manage the transcript index (`status` and `check` also report whether this project's file index matches the current model). `status` also reports the archive: sessions, lines, size, saved files, transcripts Claude Code deleted.

| Parameter | Description |
|-----------|-------------|
| `action` | `status`, `check` (settings, server, test embedding, index compatibility), `build` (incremental), `rebuild` (re-index from the archive, one session at a time, each replacing its old chunks at once so searches stay complete; after a model change it resets the vectors of every project; the archive and partial sessions' excerpts are never deleted), `vacuum` (compact the database) |
| `project` | Project filter. Use `"all"` for all projects |
| `session_id` | Index a specific session only |

### souvenir_tree

Display the directory tree of the current project with smart defaults.

| Parameter | Description |
|-----------|-------------|
| `path` | Subdirectory to display (relative to project root). Default: project root |
| `depth` | Maximum depth 1-10. Default: 3 |
| `pattern` | Filter files by pattern: `"*.ts"`, `"*.{ts,js}"`, or exact filename. Directories with no matching files are pruned |
| `directories_only` | Show only directories, no files. Default: false |
| `show_lines` | Show line count per file (e.g. `config.ts  (142L)`). Default: false |
| `show_modified` | Show relative modification time (e.g. `2h ago`). Default: false |
| `stats` | Add extension breakdown in footer (count + total lines per extension). Default: false |
| `max_files` | Cap file output (1-10000). Directories always shown. Truncated count reported in footer |

**Skipped automatically**: `node_modules`, `.git`, `build`, `dist`, `__pycache__`, `.venv`, `.claude`, and other noise directories. Hidden dot-directories are skipped except `.claude-plugin`, `.github`, `.vscode`, `.husky`, `.circleci`, `.devcontainer`, `.docker`.

### souvenir_docs

Manage project file indexing: documentation, code, config.

| Parameter | Description |
|-----------|-------------|
| `action` | `add`, `remove`, `list`, `status`, `build`, `clear`, `sections`, `history`, `diff`, `restore`, `vacuum` |
| `path` | File or directory path (relative to project root) |
| `pattern` | Glob filter for directories (e.g. `"*.md"`) |
| `category` | Override auto-detection: `doc`, `code`, or `config` |
| `source_id` | For remove: source ID from list output |
| `rebuild` | For build: re-index everything (also adopts a new embedding model) |
| `snapshot_id` | For diff/restore: snapshot ID from history output |

**Sections**: `action="sections"` with a markdown file path gives the heading hierarchy with line numbers.

**File versions: not a backup, not a replacement for git.** The index keeps a copy of the files it follows, which can help with work that was never committed. Do not rely on it: commit your work, and keep real backups. A version is missing when:

- the file was never added with `action="add"` (nothing is added by default), or it is left out of its folder (see below);
- the embedding server was not answering: no version is taken without it;
- the file changed again before it was read: versions are taken when background indexing sees a change, which runs while Claude Code works, at most every 30 s. What happens in between, or while Claude Code is closed, is not seen;
- newer ones pushed it out: each file keeps its 5 latest versions, and up to 5 older ones about an hour apart, so that a burst of changes does not push out the version before it. A deleted file keeps its versions as long as it is in the index;
- the project's `docs.db` was deleted.

A version is an exact copy, whatever the encoding of the file. The exception is a file not in UTF-8 whose version was saved by souvenir 0.7 or older: its original characters are lost, so `restore` refuses it, and an exact version is taken at the next indexing if the file is still there.

**What an added folder covers**: every supported file in it and in its subfolders. New files and new subfolders are indexed by themselves, nothing more to do. These are left out:

| Left out | Which | To index it anyway |
|----------|-------|--------------------|
| Folders of dependencies, builds and tools | `node_modules`, `dist`, `build`, `out`, `addons`, `venv`, `.venv`, `__pycache__`, `.git`, `.svn`, `.hg`, `.claude`, `.godot`, `.import` | Add the folder by its own path |
| Hidden folders | Every other folder starting with a dot, except `.claude-plugin`, `.github`, `.vscode`, `.husky`, `.circleci`, `.devcontainer`, `.docker`, which are read | Add the folder by its own path |
| Links | Symbolic links and junctions, to files or folders | Add the link by its own path |
| Lock files | `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml` | Add the file by its own path (`yarn.lock` with a `category`) |
| Unsupported types | Everything but the types below | Add the file by its own path, with a `category` |
| Large files | Over 10 MB | Not possible |

Supported types:

- docs: `.md`, `.txt`, `.rst`, `.adoc`
- code: `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.go`, `.rs`, `.java`, `.cs`, `.c`, `.cpp`, `.h`, `.hpp`, `.rb`, `.php`, `.swift`, `.kt`, `.lua`, `.sh`, `.bash`, `.ps1`, `.bat`, `.vue`, `.svelte`, `.css`, `.scss`, `.less`, `.html`, `.xml`, `.sql`, `.graphql`, `.gql`, `.gd`, `.gdshader`
- config: `.json`, `.yaml`, `.yml`, `.toml`, `.ini`, `.editorconfig`

To force a folder, add it by its own path, even when its parent is already added: with `docs` added, `action="add" path="docs/build"` indexes `docs/build` too, and follows it like any other. The list above still applies to the folders inside it (`docs/build/node_modules` stays out). `add` and `status` say how much is left out and why, `list` gives every path.

**Deleted files**: a file deleted from disk stays in the index for 10 days of work in the project, as its passages can be all that is left of it. Searches mark it `[DELETED]`, rank it below files on disk of close relevance, and say whether a version can be restored; without any, `history` gives its indexed passages. A file that comes back is a normal one again. When its drive or its added folder is not available, it is marked `[NOT FOUND]` and kept.

| Action | Description |
|--------|-------------|
| `history` | Version history for a file (or all versioned files if no path given) |
| `diff` | Compare a snapshot to the current file on disk. Defaults to the latest snapshot. Run it before `restore`: it shows what restoring would erase |
| `restore` | Overwrite the file with a snapshot. The current state is saved as a snapshot first, so a restore can be undone; if that save fails, nothing is overwritten |

## Privacy and data

- Everything souvenir stores is local:
  - **Archive and transcript index**: `~/.claude/ASymptOmatik/souvenir/souvenir.db` (or `db_path`), shared by all projects. It holds a full copy of your conversations (everything you and Claude wrote, tool calls and their results): protect it like the transcripts themselves
  - **Project file index and snapshots**: `<project>/.claude/ASymptOmatik/souvenir/docs.db`, one per project
- With the default Ollama setup, no text leaves your machine. With the `openai` provider, the text of indexed chunks and of your search queries is sent to the configured server.
- **Do not delete `souvenir.db`**: it is the only copy of every session whose transcript Claude Code already deleted. Only the transcripts Claude Code still has would be archived again. Deleting a project's `docs.db` removes its list of added files and their snapshots: add the files again with `souvenir_docs`, the snapshots are lost.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| "semantic search unavailable", or the status command shows the embedding failing | Start Ollama (`ollama serve` or the Ollama app), or fix `embedding_url` / `embedding_model` / `embedding_api_key`. `souvenir_index action="check"` gives the exact error |
| "index was built with … but the current embedding settings give …" | Settings changed since indexing: restore them, or re-embed with `souvenir_index action="rebuild" project="all"` |
| "requires Node.js >= 22.13" | Update Node.js; Claude Code runs the plugin with the `node` on your `PATH` |
| "no sqlite-vec binary for linux-arm64" | Platform not supported yet: nothing works there, text search included |
| Settings change has no effect | Run `/reload-plugins` (or restart Claude Code) after `/plugin configure` |
| "souvenir was updated: restart Claude Code to use it in this session" | Another session updated souvenir and its database; restart Claude Code (or `/mcp` → reconnect) in this one |
| `souvenir.db` is still large after upgrading to 0.8 | Its content is converted in the background, up to 5 minutes at a time while you use Claude Code; the file shrinks once everything is converted. `souvenir_index status` shows what is left |
| First start after upgrading is slow | One-time migration of the index (about a minute for ~500k chunks), then the first archive of every transcript (about 2 minutes for 4 GB of transcripts). Added project files are indexed again once |

Set `SOUVENIR_LOG_LEVEL=info` (or `debug`) in your environment to get detailed logs on stderr (`claude --debug` writes them to `~/.claude/debug/`).

## Architecture

### Two databases

- **Global DB** (`~/.claude/ASymptOmatik/souvenir/souvenir.db`) — archive of every transcript and the transcript index, shared across all projects
- **Local DB** (`<project>/.claude/ASymptOmatik/souvenir/docs.db`) — project file index and snapshots, per project

All plugin data lives under `.claude/ASymptOmatik/`, the shared namespace for ASymptOmatik plugins. Transcripts live in the user profile (`~/.claude/`), so their archive and index stay alongside them; project file indexes stay in the project's `.claude/` directory. No project data leaks into the global store, no cross-project data leaks into a project folder.

### Archive

- `archive_files`: one row per transcript (`<session>.jsonl`, `<session>/subagents/*.jsonl`), with what was copied (bytes, lines) and the session's metadata gathered while copying (title, first prompt, dates, branch, entry count, whether Claude Code deleted the file).
- `archive_blocks`: every line as Claude Code wrote it, in blocks of about 256 KB of consecutive lines compressed together (brotli), numbered like the file's lines, so line numbers in results stay valid after the file is gone.
- `archive_blobs`: the images found in those lines and the saved files, each content stored once, however many times it was written (Claude Code repeats an image in several entries). A line read back is the original, byte for byte: an image is only taken out of a line when putting it back gives the same text.
- `archive_attachments`: the other files of the session folders (large tool outputs and images in `tool-results/`, subagent metadata).
- Copying is incremental (from the last copied byte, complete lines only) and safe across processes (each batch checks that no other process copied it first). Nothing in the archive is changed or deleted by copying: a transcript that got smaller than what was copied is reported and left alone.
- **Databases made before 0.8** are converted in place, in the same file: nothing to do, and no old copy left behind. A short first step switches to the new tables, then background runs convert the old rows a batch at a time. Each batch is written, read back, compared with the original byte for byte, and only then are its old rows deleted, all in one transaction: whatever interrupts it (closed session, power cut, full disk), nothing is lost and the next run goes on. Everything stays readable and searchable meanwhile, and the freed space is given back to the disk at the end. Claude is told once per session while it goes on, and what to do if the database is busy. Sessions still running an older souvenir get a message asking to restart Claude Code.

### Vector index

- Vectors live in sqlite-vec tables (`excerpt_vectors`, `doc_vectors`) with cosine distance. They are stored with one byte per dimension instead of four: four times smaller and faster to search, for nearly the same results. Search filters are columns of the vector table (project as a partition key; session, speaker, timestamp, category, file as metadata), so sqlite-vec applies them while selecting the nearest vectors.
- Each index records the **embedding identity** it was built with (provider, model, vector size, prefixes). Searches and incremental indexing check it, so vectors from different models are never mixed.
- Vector size is measured from the model at startup, not configured.
- A chunk of an archived transcript stores no text: the lines of its exchange (`line_number` to `end_line`), its position in the exchange's text (`text_start`, `text_end`) and the version of the chunker that cut it (`text_format`). Its text is cut again from the archive when a search returns it; a chunk cut by another chunker version asks for a rebuild instead of showing wrong text. Chunks of partial sessions keep their text (`content_text`): it is their only copy.
- Project files are cut into chunks of whole lines (ending at a blank line when one is near), small enough to be embedded whole with their location; a line too long for one chunk is cut into parts. Nothing is truncated.

### Current project

The current project is `CLAUDE_PROJECT_DIR`, which Claude Code gives the MCP server and the hooks: the session's project root, unchanged when Claude runs `cd`. Outside Claude Code, the working directory is used.

### Background indexing

Hooks on Stop, UserPromptSubmit, PostToolUse and PreCompact start an asynchronous run: at most one at a time across all sessions (PID lock), at least 30 s apart. It archives every project's transcripts, then indexes the current project and its added files, then re-indexes chunks of an older format, and converts a database made before 0.8, for up to about 5 minutes each. It never blocks Claude, and needs the embedding server only when there is something to embed; a failed run exits with an error on stderr. The MCP server does the same at startup and after its tool calls; inside it, archiving and index builds run one after the other (parallel searches would otherwise embed the same new messages twice).

### Multi-agent and multi-project

- **Global transcript index**: all sessions from all projects in one database; a search can span the current project, a specific one, or all — subagent transcripts included with `include_subagents=true`.
- **SQLite WAL mode**: several agents can search while background indexing writes.
- **Incremental indexing**: each transcript's progress is tracked (`index_state`); new sessions, including subagents', are picked up on the next hook.
- **Cross-agent visibility**: decisions made in a subagent are discoverable from the main agent (`include_subagents=true`), and vice versa.

### Source structure

```
src/
├── index.ts               # MCP server + tool definitions
├── resources.ts           # Past sessions as MCP resources (@ mentions)
├── prompts.ts             # MCP prompts: recap, why
├── background-index.ts    # Hook entry point: debounced background archiving and indexing
├── config.ts              # Project detection + effective configuration
├── options.ts             # Plugin options (userConfig) parsing
├── archive/
│   ├── archiver.ts        # Copies Claude Code's transcripts and saved files into the archive
│   ├── store.ts           # Archive tables: lines, transcripts, saved files
│   ├── blocks.ts          # Storage format: blocks of lines, contents stored once
│   └── catalog.ts         # Sessions and projects (archived, partial, lost)
├── tools/                 # One handler per MCP tool (+ helpers.ts, confirm.ts for confirmations)
├── transcript/            # Claude Code's files, parser of archived transcripts, formatting
├── indexer/background.ts  # In-server background indexing scheduler
├── db/
│   ├── sqlite.ts          # node:sqlite connection, sqlite-vec loading, transactions
│   ├── identity.ts        # Embedding identity of an index, vector table helpers
│   ├── schema.ts          # Global DB schema (archive + index)
│   ├── store.ts           # Global DB: migrations, chunks, vectors, search
│   ├── compact.ts         # Conversion of a database made before 0.8, in place
│   ├── vectors.ts         # Vector and date encoding of the index
│   └── indexer.ts         # Transcript indexer
├── docs/                  # Project file index: schema, store, search, deleted files, chunker, indexer, diff
├── embedding/
│   ├── provider.ts        # Provider interface + shared base (prefixes, size detection)
│   ├── models.ts          # Known models and their input prefixes
│   ├── ollama.ts          # Ollama provider (default)
│   ├── openai.ts          # OpenAI-compatible provider
│   ├── chunker.ts         # Archived transcript → chunks (long exchanges in overlapping parts)
│   └── chunk-text.ts      # A chunk's text, cut again from the archive
├── search/                # Text and semantic search, density boost, merging of copied entries
└── utils/                 # Logger, paths, one-at-a-time runs (serial.ts)
```

## Development

```bash
git clone https://github.com/djethino/claude-souvenir.git
cd claude-souvenir
npm install
npm test
npm run build
```

Add the clone as a local marketplace (`claude plugin marketplace add <path>`), install the plugin from it, and run `/reload-plugins` after each build.

`dist/` (bundled with esbuild, every npm dependency included) and `vendor/sqlite-vec/bin/` are **committed**: Claude Code installs plugins from git and never runs a build or install script. Run `npm run build` before every commit that touches `src/`; CI fails if `dist/` or the vendored binaries are out of date. The package version is the single source of truth: the build fails if `.claude-plugin/plugin.json` differs.

Technical details:

- TypeScript (ESM), bundled into `dist/index.js` (MCP server) and `dist/background-index.js` (hooks)
- No runtime dependency to install: `@modelcontextprotocol/server` and `zod` are bundled, SQLite is `node:sqlite`, sqlite-vec is vendored per platform (`vendor/sqlite-vec/README.md`)
- Auto-detected file categories: `.md .txt .rst .adoc` (doc), `.ts .tsx .js .jsx .mjs .cjs .py .go .rs .java .c .cpp .h .hpp .cs .rb .php .swift .kt .lua .sh .bash .ps1 .bat .vue .svelte .css .scss .less .html .xml .sql .graphql .gql .gd .gdshader` (code), `.json .yaml .yml .toml .ini .editorconfig` (config)

## Ecosystem

Souvenir is published in the [asymptomatik](https://github.com/djethino/asymptomatik-claude-plugins) marketplace, with [asymptomatik-cheatengine](https://github.com/djethino/claude-cheatengine).

It is one of ASymptOmatik's [open-source tools](https://asymptomatik.com/open-source); our applications are on [asymptomatik.com](https://asymptomatik.com).

The *when to search* used to come from a separate plugin, [asymptomatik-metacognition](https://github.com/djethino/claude-metacognition), now archived: Claude Code's larger context, better compaction and memory made it unnecessary. Its hints about souvenir moved into souvenir itself, as the instructions its MCP server gives Claude at the start of every session (see *What it does*).

## License

MIT — Copyright (c) 2025 ASymptOmatik
