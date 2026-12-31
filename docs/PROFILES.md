# Language Profiles

FlowQuanta compiles the validated IR through a registered `LanguageProfile`. A Profile describes the target language and its emitter; it does not change IR semantics, load project-supplied code, or run a compiler by itself.

## Bundled profiles

| ID           | Language level / toolchain   | Entry modes       | Dependency manager              | Test / format / lint hints                                              | Sandbox image                       |
| ------------ | ---------------------------- | ----------------- | ------------------------------- | ----------------------------------------------------------------------- | ----------------------------------- |
| `typescript` | ES2022; Node.js 22+, pnpm 9+ | script, cli, http | pnpm / `package.json`           | none / none / none                                                      | `flowquanta-ts:5`                   |
| `python`     | Python 3.10+                 | script, cli, http | pip / `pyproject.toml`          | `python -m pytest` / none / none                                        | `python:3.12-slim`                  |
| `go`         | Go 1.22+                     | script, cli, http | Go modules / `go.mod`           | `go test ./...` / `gofmt -d .` / `go vet ./...`                         | `golang:1.23`                       |
| `java`       | Java 21; Maven 3.9 hint      | script, cli, http | JDK single-file / none          | `javac --release 21 Main.java` / none / none                            | `eclipse-temurin:21-jdk`            |
| `csharp`     | C# 12 / .NET 8               | script, cli, http | dotnet / `GeneratedFlow.csproj` | `dotnet test` / `dotnet format` / none                                  | `mcr.microsoft.com/dotnet/sdk:8.0`  |
| `rust`       | Rust 1.85 / edition 2024     | script, cli, http | Cargo / `Cargo.toml`            | `cargo test --offline` / `cargo fmt --check` / `cargo clippy --offline` | `rust:1.85-slim`                    |
| `php`        | PHP 8.3                      | script, cli, http | none / `main.php`               | `php -l main.php` / none / none                                         | `php:8.3-cli`                       |
| `dart`       | Dart 3                       | script, cli, http | Dart pub / `pubspec.yaml`       | `dart test` / `dart format .` / `dart analyze`                          | `dart:stable`                       |
| `flutter`    | Flutter stable / Dart 3      | script            | Flutter pub / `pubspec.yaml`    | `flutter test` / `dart format .` / `flutter analyze`                    | `ghcr.io/cirruslabs/flutter:stable` |
| `ruby`       | Ruby 3.x                     | script, cli, http | Bundler / `Gemfile`             | `ruby -c` / none / none                                                 | `ruby:3.3-slim`                     |
| `kotlin`     | Kotlin 2.x / JVM 17          | script, cli       | Gradle / `build.gradle.kts`     | `./gradlew test` / none / none                                          | `eclipse-temurin:17-jdk`            |
| `swift`      | Swift 5.9+                   | script, cli       | SwiftPM / `Package.swift`       | `swift test` / `swift format` / none                                    | `swift:5.9`                         |

The image and architecture fields are declarations, not a promise that a matching image is installed. The sandbox runner currently has adapters only for the original nine profiles; Ruby/Kotlin/Swift are emission-only until a dedicated runner adapter is added. Flutter UI execution still requires a device or emulator; the runner refuses to pretend otherwise. The AI adapter intentionally remains limited to TypeScript, Python and Go. Do not pass an extension Profile to a runner or AI adapter unless that adapter explicitly adds support.

Rust does not declare `lambda` expression support: its current standalone runtime cannot invoke the emitted lambda descriptor as a closure. PHP represents Flow maps as `stdClass` objects and lists as PHP arrays so JSON objects with numeric keys and empty objects remain distinct from lists.

## API and compatibility

`ProfileId` is a string and `Target` remains an alias for source compatibility. Existing calls such as `compileProject(project, 'typescript')` keep working. `profiles` remains a read-only compatibility view of the twelve bundled definitions; new code should use the registry APIs. M9 is an SDK-v2 boundary: callers that previously constructed the old `Profile` interface must migrate to `LanguageProfile` and add metadata/capabilities; the two-argument `compileProject` call and `Target` alias are the specifically retained compatibility points.

`dart` emits Flow logic as a standard Dart project. `flutter` is intentionally UI-oriented: generic `compileProject(project, 'flutter')` only emits an empty UI shell, while `compileFlutterProject(project, pages)` consumes Flutter-platform UiDocs and generates the actual pages/client. It does not claim Flow-node support through the generic compiler.

UiDoc capabilities distinguish `rendererStatus` from `generatorStatus`. Flutter project generation is available for declared components, while the desktop editor has no embedded Flutter renderer; desktop preview remains unavailable. The editor can still modify UiDoc and export `dist/flutter-app`. The generator warns that it does not run the SDK; CLI `build --check` is a separate, explicit SDK check.

```ts
import {
	getProfile,
	getProfileCapabilities,
	listProfiles,
	registerProfile,
	compileProject,
	type LanguageProfile,
} from '@flowquanta/compiler';

const profiles = listProfiles();
const typescript = getProfile('typescript');
const capabilities = getProfileCapabilities('typescript');
if (typescript && capabilities?.entryModes.includes('http')) {
	const result = compileProject(project, typescript.metadata.id);
}
```

`registerProfile(profile)` adds trusted code to the process-wide registry. For tests and isolated hosts, create a `ProfileRegistry` and pass it to `registerProfile(profile, registry)` or `compileProject(project, profileId, registry)`. Profile IDs use lowercase letters/digits/hyphens, begin with a letter, and cannot be registered twice in one registry.

Each definition has `metadata` (`id`, display name, Profile version, extensions, language level, toolchain versions, optional web framework and experimental marker), `capabilities`, a `builtins` implementation map, `typeName`, and `emit`. Capabilities name supported IR types, expressions, statements and built-ins; entry modes; dependency manager and install command; test/format/lint command hints; sandbox image/architectures; generated field naming style; and optional `semanticNotes` for language-specific behavior such as Rust ownership/clone tradeoffs. `check` and `usage` are optional human-readable hints. The registration API validates declarations and freezes a detached copy of metadata; host functions remain host-owned.

Example skeleton (fill in a real deterministic emitter before registering it):

```ts
const profile: LanguageProfile = {
	metadata: {
		id: 'example',
		displayName: 'Example',
		version: '0.1.0',
		fileExtensions: ['.ex'],
		languageLevel: '1.0',
		toolchainVersions: { example: '>=1.0' },
		experimental: true,
	},
	capabilities: {
		types: ['string', 'number'],
		expressions: ['lit', 'var'],
		statements: ['return'],
		builtins: [],
		entryModes: ['script'],
		dependencyManagement: { manager: 'none', manifest: 'example.json', installCommand: [] },
		testCommands: [],
		formatCommands: [],
		lintCommands: [],
		sandbox: { image: 'example:1', architectures: ['amd64'] },
		fieldNameStyle: 'identity',
	},
	builtins: {},
	typeName: (type) => String(type),
	emit: () => [{ path: 'main.ex', content: '# generated\n' }],
};
registerProfile(profile);
```

Do not register code loaded from an LGDF project, remote URL, or unreviewed package. A Profile emitter is executable host code; metadata commands are strings for display only and are never spawned by registration or `profiles check`.

### Community packages and experimental profiles

Community packages use `@flowquanta/profile-<name>` and publish a `flowquanta.profile.json` manifest with `schemaVersion`, package `name`/semver, `profileApiVersion`, a package-relative JS/MJS `module`, Profile metadata/capabilities, and at least one package-relative fixture declaration. Validate this inert JSON before trusting a package:

```sh
flowquanta profiles validate ./flowquanta.profile.json
flowquanta profiles list --profile-module @flowquanta/profile-example
flowquanta build examples/todo-api --target example --profile-module @flowquanta/profile-example
```

`profiles validate` parses and validates JSON only; it never imports the module or runs manifest commands. `--profile-module` is an explicit trust decision: Node imports the installed package, so its code executes with CLI process permissions. Only load packages reviewed and installed by the host; never infer modules from LGDF, URLs, package metadata, or project-controlled config. A module must export `profile`, `default`, or `profiles[]`; the normal `ProfileRegistry` validation still applies.

For `metadata.experimental: true`, the desktop selector shows a warning and requires confirmation; selecting it does not save it as the project default. CLI export requires both an explicit `--target <id>` and `--experimental`; `profiles check` remains an emission-only report and does not grant production/toolchain verification.

## Capability diagnostics

`compileProject` checks the selected Profile before calling `emit`. Unsupported features produce a node-localized error and no generated files:

- `PROFILE_UNSUPPORTED_ENTRY_MODE`
- `PROFILE_UNSUPPORTED_TYPE`
- `PROFILE_UNSUPPORTED_EXPRESSION`
- `PROFILE_UNSUPPORTED_STATEMENT`
- `PROFILE_UNSUPPORTED_BUILTIN`

An unknown ID returns `UNKNOWN_PROFILE`; invalid or inconsistent declarations are rejected as `INVALID_PROFILE`. Other ordinary IR validation diagnostics remain unchanged. New Profiles should list only features their emitter actually handles.

## Conformance and CLI

`flowquanta profiles list` returns the registry metadata and capability matrix. `flowquanta profiles check <id>` attempts small IR fixtures for declared types, expressions, statements, builtins and entry modes. If a fixture needs a prerequisite capability the Profile did not declare, that case is reported as `skipped`, not failed. The check verifies that exercised fixtures can be emitted to non-empty output, requested type names are non-empty, and repeated emission is deterministic. It does **not** inspect whether generated source actually implements each feature: `capabilitySemanticsVerified` is always `false`. It is an **emission-only** check: no generated source is run, no test/format/lint command is executed, and `toolchainVerified` remains `false`. A passing report means no exercised fixture failed; skipped coverage is visible in the report and a pass is not evidence that a compiler or runtime is installed.

The compiler test suite also exercises built-in profiles against broader nested control-flow, exceptions, subflows, type mappings and all IR built-ins. External toolchain conformance remains a separate integration test and must report missing tools as unverified/skipped, not as success.
