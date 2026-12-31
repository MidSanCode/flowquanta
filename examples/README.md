# Examples

Open either directory in FlowQuanta, or run the commands below after `pnpm build` from the repository root.

| Project           | Try it                                                              | Expected result                                                                                             |
| ----------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `todo-api`        | `pnpm flowquanta run examples/todo-api`                             | `todos` contains `plan M1`.                                                                                 |
| `todo-web`        | `pnpm flowquanta build examples/todo-web --web --target typescript` | A Vite frontend, HTTP backend and shared contract. See the [page guide](../docs/PAGES.md).                  |
| `todo-api-java`   | `pnpm flowquanta build examples/todo-api-java --target java`        | Java 21 `Main.java` project; choose `script`, `cli`, or `http` in `spec/config.json`.                       |
| `todo-api-csharp` | `pnpm flowquanta build examples/todo-api-csharp --target csharp`    | .NET 8 `Program.cs` + `GeneratedFlow.csproj`; choose `cli` or `http` in `spec/config.json`.                 |
| `todo-api-rust`   | `pnpm flowquanta build examples/todo-api-rust --target rust`        | Rust 1.85 Cargo project; choose `script`, `cli`, or `http` in `spec/config.json`.                           |
| `todo-api-php`    | `pnpm flowquanta build examples/todo-api-php --target php`          | PHP 8.3 strict-types `main.php`; choose `script`, `cli`, or `http` in `spec/config.json`.                   |
| `todo-flutter`    | `pnpm flowquanta build examples/todo-flutter --target flutter --experimental` | Standard Flutter project generated from `assets/ui/todos.ui.json`; see [Flutter guide](../docs/FLUTTER.md). |
| `todo-web-split`  | `pnpm flowquanta build examples/todo-web-split --split`             | OpenAPI 3.1 contracts, independent TypeScript API, React frontend and Nginx/Compose deployment files.       |

The bundled examples omit interpreter test suites. `flowquanta test` still accepts an LGDF project with cases. `todo-flutter` generates a Flutter project with a widget test; an explicit trusted-local `build --check` checks the **generated project**, not this source distribution. The local runner is not an OS sandbox.

Use the LGDF writer to update assets and their mirrored metadata together. Git preserves asset bytes even on Windows; changing line endings by hand invalidates the registered size and SHA-256. Generated code under `dist/` and local history under `work/` are not project inputs.

`todo-web-split` stores its strict AppManifest at `spec/app.json`. It uses ephemeral in-memory behavior and no authentication; same-origin proxy only is the default, and any cross-origin allowlist is enforced as an Origin check. The generated Docker/Nginx files are development templates with mutable image/dependency inputs, not a production deployment.
