# FlowQuanta native mobile client (first slice)

Flutter app scaffolded for Android and iOS. The local shelf supports a
structured-first sequential Flow view with typed input and safe return-literal
editing, a JSON escape hatch, validation, and a no-host preview limited to a
last `return` using a `lit` or declared `var` expression. Unsupported nodes are
read-only and are not executed. Generated source is never executed.

The editor shows whether the local draft has unsaved changes. “校验并保存” checks
the selected Flow and every registered Flow before persisting; ordinary “保存”
keeps an editable draft but reports that no validation ran. Edits made while a
save is in flight remain dirty, and Back offers stay, discard, or “保存草稿并返回”.

The data store is app-private JSON project storage. The native picker
imports/exports a bounded multi-resource LGDF subset: multiple registered Flows
plus inert registered assets and metadata mirrors; optional
`spec/config.json` and `spec/overview.md` are retained. Unknown root/spec files,
invalid mirror pairs, and every Flow outside the local no-host preview subset
are rejected as a whole, never silently dropped. ZIP limits are 8 MiB
compressed, 16 entries, 256 KiB per expanded entry, and 1 MiB total expansion;
with two manifests and one mirror per resource, at most seven registered assets
fit (fewer when optional spec files are present). Paths, central/local headers,
CRC32, UTF-8, metadata size and SHA-256 are checked before storing the project.
This is not complete LGDF parity, secure credential storage, or cloud sync.
UiDoc editing and full Flow editing are not implemented; unsupported nodes stay
read-only in the visual view. The Dart validator is intentionally narrower than
the canonical TypeScript validator; see
[`ADR-M18-04-mobile-client.md`](../../../docs/ADR-M18-04-mobile-client.md).
Android uses SAF and iOS has a `UIDocumentPicker` bridge, but the iOS bridge has
not been built or exercised on an Apple device in this environment.

## Local checks

```text
flutter pub get
dart format lib
flutter analyze
flutter build apk --debug
```

Android APK builds need Flutter, an Android SDK and JDK 21. Android export writes the ZIP and `<archive>.sha256` into a user-selected SAF directory.
