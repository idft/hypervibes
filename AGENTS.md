# HyperVibes

HyperVibes is a framework for AI agents to trade crypto on Hyperliquid exchange.

If `.pi/AGENTS.md` exists, read it for additional machine-local instructions.

## Current application

HyperVibes is a TypeScript application built with TanStack Start, Fastify, and
Pi Durable. See `pi.md` for design research and history; use the root
`package.json` for current commands.

* Source files live in `src/`. Use descriptive filenames (e.g. `database.ts`,
  `app.ts`) rather than generic module names.
* Use the existing root `package.json` and pnpm; do not create a separate backend package.

## Application architecture (current)

* **Host:** Fastify (`src/web/app.ts`) owns the process, serving the TanStack
  Start SSR build, static assets, auth, and API routes. Importing modules must
  not start servers or open databases; `src/main.ts` owns listening/shutdown.
* **Frontend:** TanStack Start + React, built with Vite (`vite.app.config.ts`,
  output in `.build/`). Routes live in `src/routes/`; the generated route tree is
  `src/routeTree.gen.ts` (`pnpm generate:routes`).
* **Live updates — no polling:** Use the existing multiplexed SSE events system
  (`src/web/agent-events.ts`, `src/components/agent-events.tsx`) for application
  updates. Agent pages share one connection through `AgentEventsProvider`;
  subscribe with `useAgentEvent`. Notify subscribers after committed changes,
  then update or invalidate the relevant TanStack Query caches from the event.
  Extend the existing event flow when a change is not covered. Do not add polling,
  `refetchInterval`, or timer-based data refreshes as a shortcut. Initial loads
  and event-triggered refetches are fine; local display timers are not polling.
* **Auth:** better-auth with the document adapter (`src/auth-document-adapter.ts`).
* **Storage:** Pi Durable documents persist application data in one SQLite file.
  `src/db/database.ts` opens the native Durable adapter; `SharedDatabase`
  (`src/db/shared-database.ts`) owns the connection, application session, and
  isolated agent storage namespaces. Domain services use `documents` transactions
  and typed document definitions, not SQL or Drizzle.
* **Agent execution:** Pi Durable (`@earendil-works/pi-durable`) is integrated.
  Each application agent owns a harness. Use application services (`src/agents/`)
  and public Durable APIs. Never read or write Pi's private storage directly,
  including for coding-agent diagnostics. Use authenticated application reads
  and supported run inspection instead.
* **Domain features implemented so far:** per-user provider connections
  (`src/providers/`), agent dashboard/chat with history and compaction,
  configurable sub-agents with schedules and delegation
  (`src/db/subagent-schema.ts`), Hyperliquid account streaming and order/account
  tools (`src/hyperliquid/`), and the trade journal with account-history sync.

## Development storage

The dev data file is a single SQLite file (no containers). This document-based
version requires a fresh start: it does not migrate or import the previous SQL
application database. Keep old data and secrets backed up; never point this
version at the old file or delete it to make startup succeed.

* **Location:** `APP_SQLITE_PATH` overrides the OS-dependent default. Consult
  `defaultDatabasePath` in `src/config.ts` for the authoritative resolution:
  * Linux/other Unix: `$XDG_DATA_HOME/hypervibes/hypervibes-documents.sqlite` when
    `XDG_DATA_HOME` is absolute; otherwise
    `$HOME/.local/share/hypervibes/hypervibes-documents.sqlite`.
  * macOS: `$HOME/Library/Application Support/HyperVibes/hypervibes-documents.sqlite`.
  * Windows: `%APPDATA%\HyperVibes\hypervibes-documents.sqlite` when `APPDATA` is absolute;
    otherwise `<home>\AppData\Roaming\HyperVibes\hypervibes-documents.sqlite`.
  The dev server loads `.env`; relative path overrides resolve from the repo root.
* The executable calls `initializeConfig` before constructing the runtime. It saves
  first-run secrets in the per-user `config.json` (see `src/initialize-config.ts`).
  `loadConfig` remains pure; imports must not initialize configuration. Tests must
  use disposable configuration paths, never the real user configuration.
* No `.env` file is required. Preserve existing encryption keys when upgrading.
  A missing saved key with an existing database requires the original environment
  key; startup must not silently generate a replacement. OS user-cache defaults
  are defined by `defaultCacheDirectory` in `src/config.ts`.
* **Diagnostics:** use authenticated application HTTP/server-function reads and
  supported inspection in `src/agents/run-inspection.ts`. Do not query former
  `hv_*` tables or inspect Durable's private tables or document storage.
  Do not construct another runtime/harness against the live data file.
  If supported evidence is unavailable, report the gap instead of bypassing it.
* Never write to live storage from scripts, tests, or ad-hoc commands. Tests
  must use disposable SQLite files (`src/test-config.ts`). Never remove lock
  files as part of inspection.

## Running and building

* Backend dev server: `pnpm dev` (port 3003, loads `.env`).
* Source startup: `pnpm start` builds and runs the compiled application.
  `pnpm start:built` runs an existing build. `pnpm build` creates frontend assets
  in `.build/` and structure-preserving backend JavaScript in `dist/`.
  `pnpm build:server` copies bundled Pine sources beside the
  compiled modules. Keep these runtime resources when changing the build.
* The npm executable is `bin/hypervibes.js`; it uses compiled code, not `tsx`.
  `pnpm pack` builds first. Package files use an explicit allowlist.
  Run `pnpm test:startup` when changing packaging or startup scripts.
  After `pnpm build`, run `pnpm test:build` to check the compiled application
  with disposable data and injected HTTP requests, without a listening port.
* Frontend build: `pnpm build:app` (Vite/TanStack Start). Don't test web UI
  changes with browser-mcp; the user will test.
* Buttons should change the cursor on mouseover.
* Do not add descriptive subtext under UI headings or sections. Use concise labels
  without explanatory descriptions unless the user explicitly requests them.

## Testing

* Run backend checks from the repo root: `pnpm typecheck:server`,
  `pnpm lint:server`, and `pnpm test:server`.
* Backend tests use disposable SQLite files and injected HTTP requests, without
  opening a listening port or depending on containers or model calls.
* For frontend changes, run the same checks; they cover `src/**/*.tsx` and
  browser-behavior tests.
* Never point tests at the running application's database or use real exchange
  credentials.
* Use a 240 second timeout for tests.

## Coding agent rules

* Don't guess. Consult the documentation or source code if you are unsure.
* Never `git push` without permission.
* Do not create database migrations without permission, unless a plan
  specifically mentions creating it.

## Documentation

* Update documentation when a change affects the overall user-facing concept,
  setup, or essential usage. No separate user request is required. Routine code
  changes and minor behavior changes do not need documentation edits.
* Cosmetic UI changes, such as colors, spacing, typography, styling, or layout
  adjustments, do not require documentation updates.
* `docs/` is the public user guide shown on the website. Document the current
  application.
* Keep user documentation simple, concise, and organized by feature. Explain
  what a feature is for and its main capabilities, not every detail of how it works.
* Do not turn feature pages into exhaustive references. Omit field-by-field
  descriptions, every button or option, internal mechanics, edge-case catalogs,
  and implementation or test details unless the user explicitly requests them.
* Include only the steps needed to get started and essential safety warnings.
  Prefer a short overview or a few bullets over detailed walkthroughs.
* Make the smallest necessary documentation change. Do not append a paragraph
  for each fix or expand nearby sections just because you worked on the code.
* Keep installation instructions accurate. Mark unreleased packages, builds,
  and installation methods as coming soon rather than inventing commands.
* Check affected links and website navigation when adding or renaming pages.
* Maintain `AGENTS.md` when the user requests changes to coding-agent instructions.

## Code Quality & Linting Standards

* Use strict TypeScript types and keep backend Node configuration separate from
  browser configuration.
* Keep application construction separate from listening; importing modules must
  not start servers, open databases, or launch agent work.
* Close owned resources on shutdown and on initialization failure.
* Remove unreachable, unused, or unreferenced code. Do not add speculative
  feature scaffolding or suppress diagnostics without a documented reason.
* Preserve explicit error handling and domain/security boundaries. Do not use
  floating-point numbers as financial authority.
* Keep application document definitions separate from Pi Durable's internal storage;
  never read or write its private tables directly.

### Run before commits affecting the TypeScript backend

```sh
pnpm typecheck:server
pnpm lint:server
pnpm test:server
```

Run the relevant frontend checks when changing frontend code. The TypeScript
checks cover both the server and frontend sources.

Definition of Done: Relevant TypeScript checks pass, with no new diagnostics or
dead code. Update documentation only when the overall user-facing concept,
setup, or essential usage changes. Keep those updates brief.