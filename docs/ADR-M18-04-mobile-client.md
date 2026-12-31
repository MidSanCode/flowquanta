# ADR-M18-04: Mobile client host

- Status: Accepted for the first native client slice; broader M18 acceptance remains open.
- Date: 2026-12-26

## Context

The existing `apps/mobile` package is a TypeScript host-contract fixture, not a
native application. The mobile milestone needs an installed application
surface, while desktop/browser share TypeScript and the IR interpreter.
`@xyflow/react` is not a mobile canvas, and Flutter-generated examples from M13
are output projects rather than a reusable FlowQuanta editor.

## Decision

Use Flutter for the first native client at `apps/mobile/native`, targeting
Android and iOS from one UI codebase. Flutter 3.44.4 / Dart 3.12.2 and a JDK 21
are available locally, and the repository contains Flutter-generated examples
that can inform platform constraints. The app keeps a local project shelf and
offers a structured-first sequential Flow view plus a JSON escape hatch. The
editor can change typed inputs and safe return literals; other nodes are
read-only. Its Dart checker previews only the bounded `return` + `lit`/`var`
subset and rejects host-effect nodes; it does not execute generated source or
claim parity with the TypeScript interpreter. The app-private store is a host
adapter. LGDF exchange retains bounded multiple registered assets/Flows and
metadata mirrors, plus optional config and overview. Every imported/exported
Flow must pass the no-host mobile subset; unknown asset/root/spec paths fail
closed rather than being dropped. The ZIP budget is 8 MiB compressed, 16
entries, 256 KiB per entry, 1 MiB total; each registered asset consumes two
entries, so at most seven fit without optional spec files. Exported JSON uses
tab indentation and snake_case keys. Android export creates a ZIP and SHA-256
sidecar in an SAF-selected directory. An iOS `UIDocumentPicker` bridge is
implemented but not built or device-verified here; the prior Android SAF path
passed export/import/restart checks.

## Alternatives and trade-offs

| Option              | Benefits                                                                                                  | Costs / risks                                                                                                                                                    | Decision                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| React Native / Expo | Could share TypeScript IR validation/runtime and existing project ports                                   | Adds a separate JS mobile runtime/tooling surface; desktop `@xyflow/react` UI still needs redesign; native setup and device loop are not present yet             | Revisit if TypeScript parity is more valuable than using the installed Flutter toolchain |
| Flutter             | Installed SDK; one Android/iOS UI; clear native app boundary; later iOS hand-off uses the same app source | Dart cannot import the TypeScript core; serializer/validator/interpreter parity must be maintained explicitly; plugin and platform storage need their own audits | Chosen for the first device-facing vertical slice                                        |

## Safety and storage

- Store initial drafts only in the app-private support directory; do not request
  broad external-storage permissions. Android Auto Backup is explicitly disabled
  for this local-draft slice.
- Do not place credentials in project files. No credential store or cloud auth
  UI is part of this slice.
- Preview is an allowlisted interpreter subset, not a sandbox for arbitrary
  code. `http`, file, AI, database, custom and other unsupported statements
  fail closed.
- Full canonical IR/UiDoc editing, cloud sync, and secure platform credential
  storage remain unimplemented. LGDF support is bounded and rejects unsupported
  assets rather than claiming complete format parity.

## Verification plan

- The expanded editor/archive suite passed 31/31 tests; analyzer reported no
  issues. A new debug APK built with Flutter 3.44.4 / Dart 3.12.2, Android SDK
  36, JDK 21.
- On Xiaomi M2007J22C (Android 12/API 31), ADB previously verified the older
  single-Flow app. The new multi-Flow visual/picker path still needs a device
  check. Current changes have not been pushed.

## Revisit when

The UI needs full Flow/UiDoc parity, or mobile maintenance would duplicate too
much of the evolving TypeScript IR/runtime. At that point compare a generated
protocol/bridge with React Native before expanding the Dart interpreter.
