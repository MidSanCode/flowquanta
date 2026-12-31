# Mobile host contract and Flutter client

This directory has two slices. `native/` is the Flutter Android/iOS application,
while the package root remains a platform-neutral TypeScript host
contract. The Flutter app now provides a structured-first sequential
Flow view, JSON editing, multi-Flow selection, and bounded multi-resource LGDF
exchange; it still is not the full M18 editor or canonical TypeScript runtime.

The small seam in `src/index.ts` provides:

- the existing LGDF `ProjectFileAdapter` for open/create/read/write flows;
- `RuntimePreview`, which validates an IR `FlowDoc` and runs only with the
  existing no-host runtime (network/file/AI effects fail closed);
- `SecureCredentialStore`, an opaque credential reference plus scoped
  `withSecret` callback. A native adapter must use Keychain/Keystore;
- explicit `MobileCapabilities` so a UI can gate features instead of assuming
  desktop/Tauri APIs.

## Flutter native client

See [`native/README.md`](native/README.md) and
[`ADR-M18-04-mobile-client.md`](../../docs/ADR-M18-04-mobile-client.md). The
native client stores project JSON in the app-private support directory and can
exchange bounded LGDF ZIPs with multiple registered Flows/assets and metadata
mirrors. It validates registration, SHA-256 mirror, UTF-8, safe paths, ZIP CRC32
and expansion before storing; unsupported assets/spec paths and Flows outside
the safe subset are rejected rather than lost. The visual editor edits typed
inputs and safe return literals; other nodes remain read-only. Preview rejects
host effects and is not a sandbox or parity with the TypeScript IR interpreter.
Do not put credentials in project drafts.

Run from `native/` with Flutter 3.44.4 or compatible:

```text
flutter pub get
dart format lib
flutter analyze
flutter build apk --debug
```

An Android SDK and JDK 21 are needed for APK build. The iOS bridge is implemented but not verified on an Apple device.

Run the honest checks from the repository root:

```text
pnpm --filter @flowquanta/mobile-host typecheck
pnpm --filter @flowquanta/mobile-host lint
pnpm --filter @flowquanta/mobile-host build
```

## Not verified by this spike

- React Native/Expo (not selected); Flutter iOS build and simulator/device launch;
- platform Keychain/Keystore integration, biometrics, background execution,
  push/deep links, full Flow/UiDoc canvas interaction, uncapped/full LGDF version
  parity, and cloud sync;
- hard runtime isolation. The no-host preview is a capability restriction, not
  a sandbox for untrusted code.
