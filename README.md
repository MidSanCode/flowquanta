# FlowQuanta

FlowQuanta is a desktop-first, flowchart-based no-code programming environment. Its long-term
architecture keeps LGDF project files and language-neutral IR as the source of truth, with
deterministic code generation and optional remote AI for ambiguous tasks.
## About this source snapshot

This distribution omits repository tests, test artifacts and internal development records. The desktop and CLI project-test features still run cases from your own LGDF projects. No open-source license is included.

## Development setup

- Node.js 22 or later (the repository targets Node 22 in CI).
- pnpm 9.15.4 (`corepack enable` and `corepack prepare pnpm@9.15.4 --activate`).
- Rust stable + platform prerequisites are needed only for the Tauri desktop shell.

Install dependencies and run checks:

```sh
pnpm install
pnpm dev                 # React/Vite preview, no Rust required
pnpm web:dev             # Optional M16 browser client
pnpm build
pnpm lint
pnpm typecheck
```

Try the CLI after building:

```sh
pnpm flowquanta validate examples/todo-api
pnpm flowquanta run examples/todo-api
pnpm flowquanta build examples/todo-web --web --target python
pnpm flowquanta build examples/todo-web-split --split --out dist/todo-web-split
```

Run the native shell when Rust and Tauri prerequisites are installed:

```sh
pnpm --filter @flowquanta/desktop tauri dev
```

## Repository map

- `apps/desktop`: React + Vite preview and Tauri 2 shell.
- `apps/web`: offline-first browser MVP; see [Web guide](docs/WEB.md).
- `apps/mobile`: TypeScript `@flowquanta/mobile-host` contract plus `native/`, a Flutter Android/iOS app with a structured-first Flow view and bounded multi-resource LGDF subset. Android SAF exchange/restart was exercised on a physical device for the earlier slice; new visual/multi-Flow changes need re-test, and iOS bridge remains unverified on Apple hardware. See [`apps/mobile/README.md`](apps/mobile/README.md) and [mobile ADR](docs/ADR-M18-04-mobile-client.md).
- `apps/server`, `packages/platform-server`: optional in-memory M15 service prototype; see [Server guide](docs/SERVER.md).
- `apps/cli`: `flowquanta` command-line entry point.
- `packages/ir`, `lgdf`, `runtime`, `compiler`, `profiles/*`, `ai`, `skills`: project format, validation, interpreter, language backends and reviewed AI generation.
- `docs/IR-SPEC.md`: IR reference.
- `examples/todo-api`, `examples/todo-web`: Runnable LGDF projects.
- `packages/sandbox`, `packages/cloud-api`: limited toolchain runners and offline collaboration interfaces.

## Architecture and safety

Core packages are framework-independent TypeScript. Project persistence must go through
`@flowquanta/lgdf`; API keys belong in OS credential storage, never project files. Imported Skills
are previewed and confirmed, then treated as text only. The app sends the disclosed node summary,
declared types/test examples, data-model declarations and selected Skills, not project files or
host request parameters. Generated helpers are checked only in Docker with no network or host
mount; missing Docker/images leave the candidate unverified rather than running code on the host.
