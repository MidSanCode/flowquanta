# UiDoc v1

UiDoc is FlowQuanta's cross-client page contract. It keeps the existing `PageDoc`
components, bindings, actions, and route semantics, then adds optional presentation
and client metadata. Existing `assets/pages/*.page.json` files remain valid; new
projects may store the same contract under `assets/ui/<screen-id>.ui.json`.

## Contract

`UiDocSchema` and `validateUiDoc(input, flows, { routes })` are exported by
`@flowquanta/ir`. `upgradePageDocToUiDoc(page)` preserves the original document,
adds `platform: "web"` when absent, and keeps optional UiDoc fields.

Optional fields:

- `platform`: `web`, `flutter`, or `desktop`.
- `designTokens`: named colors, spacing, radii, typography, and shadows. Nodes
  refer to names through `style.tokens`; generated CSS uses `--fq-*` variables.
- `responsive`: named min/max-width breakpoints.
- `navigation`: initial route and labelled route items with optional resource icons.
- `theme`: light/dark/system mode and token references for foreground, background,
  and primary colors.
- `accessibility`: document language and label. Nodes can declare a label, hint,
  semantic role, or `decorative` state.
- `resources`: safe `assets/` references for images, icons, fonts, and files.

`validateUiDoc` checks schema shape, binding types and Flow fields, action and
navigation targets, duplicate IDs, resources, token references, breakpoint
ranges, and accessibility guidance. It never executes UI actions or resource
code. Accessibility findings that are recommendations are warnings so old pages
remain loadable.

## Components and platform status

`uiComponentKinds` contains the original 14 PageDoc kinds plus semantic kinds:
`appBar`, `drawer`, `tabBar`, `listView`, `textField`, `switch`, `slider`,
`dialog`, `snackbar`, `datePicker`, and restricted `webView`.

The capability matrix is explicit:

| Platform    | Embedded renderer status | Project generator status | Components                       |
| ----------- | ------------------------ | ------------------------ | -------------------------------- |
| Web / React | available                | available                | the original 14 PageDoc kinds    |
| Flutter     | not implemented          | available in M13         | all UiDoc kinds except `webView` |
| Desktop     | not implemented          | not implemented          | none                             |

The React adapter rejects non-web UiDocs and reports unsupported semantic kinds
before emitting files. `rendererStatus` means in-app/desktop preview capability;
`generatorStatus` means source project export. The Flutter generator can export
standard source even though the Tauri editor does not embed a Flutter renderer.
The Flutter generator explicitly rejects `webView` rather than silently dropping it.

## React output

For a web UiDoc, `compileFullStack` preserves the M6 React output for legacy
PageDoc-compatible nodes. It additionally emits token CSS variables, responsive
media rules, and document/node accessibility attributes. The restricted `webView`
source policy only allows credential-free HTTPS, but `webView` is currently not
part of the React renderer's supported component set and therefore reports a
component diagnostic instead of silently emitting an iframe.

## Migration and storage

The desktop editor upgrades legacy pages on load, keeps old `assets/pages` paths
when they already exist, and writes new UI documents to `assets/ui` when no old
path is known. Page editing remains the existing three-column workbench: platform,
breakpoint, tokens, and accessibility are metadata controls rather than a second
SaaS-style editor. Saving still uses LGDF metadata mirrors and the registry.

M12/M13 do not embed Flutter SDKs or execute generated client code automatically.
M13 source export and its explicit toolchain check are described in
[`FLUTTER.md`](FLUTTER.md). LGDF resources remain data files, never executable scripts.
