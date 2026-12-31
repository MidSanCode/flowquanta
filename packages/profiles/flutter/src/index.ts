import {
	UiDocSchema,
	UiPageNodeSchema,
	validateUiDoc,
	type PageDoc,
	type UiDoc,
	type UiPageNode,
	type UiResource,
	type Diagnostic,
	type TypeRef,
} from '@flowquanta/ir';
import {
	type EmitProject,
	type GeneratedFile,
	type GeneratedProject,
	type Profile,
	type Project,
} from '@flowquanta/shared';
import { flutterPubspecLock } from './pubspec-lock.js';

export type FlutterUiCapabilities = {
	platform: 'flutter';
	toolchainVerified: false;
	supportedComponents: readonly UiPageNode['kind'][];
	unsupportedComponents: readonly UiPageNode['kind'][];
};

const supportedComponents: readonly UiPageNode['kind'][] = Object.freeze([
	'container',
	'row',
	'col',
	'card',
	'text',
	'heading',
	'button',
	'input',
	'select',
	'table',
	'list',
	'form',
	'image',
	'link',
	'appBar',
	'drawer',
	'tabBar',
	'listView',
	'textField',
	'switch',
	'slider',
	'dialog',
	'snackbar',
	'datePicker',
]);

export const flutterUiCapabilities: FlutterUiCapabilities = Object.freeze({
	platform: 'flutter',
	toolchainVerified: false,
	supportedComponents,
	unsupportedComponents: Object.freeze(['webView'] as const),
});

const supportedSet = new Set<string>(supportedComponents);
const quote = (value: string): string =>
	`'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('$', '\\$').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')}'`;
const numberText = (value: number): string =>
	Number.isInteger(value) ? `${value}.0` : String(value);

function safeClassName(value: string, index: number): string {
	const words = value.match(/[A-Za-z0-9]+/g) ?? [];
	const normalized = words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join('');
	return `UiPage${index + 1}${normalized}`;
}

function dartData(value: unknown): string {
	if (value === null) return 'null';
	if (typeof value === 'string') return quote(value);
	if (typeof value === 'boolean') return String(value);
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	if (Array.isArray(value)) return `<dynamic>[${value.map(dartData).join(', ')}]`;
	if (value && typeof value === 'object') {
		return `<String, dynamic>{${Object.entries(value)
			.map(([key, item]) => `${quote(key)}: ${dartData(item)}`)
			.join(', ')}}`;
	}
	return 'null';
}

function parseLength(value: string | number | undefined): number | undefined {
	if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined;
	if (typeof value !== 'string') return undefined;
	const match = /^\s*(\d+(?:\.\d+)?)\s*(?:px|dp|logical)?\s*$/i.exec(value);
	return match ? Number(match[1]) : undefined;
}

const namedColors: Record<string, string> = {
	black: 'ff000000',
	white: 'ffffffff',
	transparent: '00000000',
	red: 'fff44336',
	blue: 'ff2196f3',
	green: 'ff4caf50',
	teal: 'ff008577',
	grey: 'ff808080',
	gray: 'ff808080',
};

function colorLiteral(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	if (/^#[0-9a-f]{6}$/i.test(normalized)) return `Color(0xff${normalized.slice(1)})`;
	if (/^#[0-9a-f]{8}$/i.test(normalized)) {
		const rgba = normalized.slice(1);
		return `Color(0x${rgba.slice(6, 8)}${rgba.slice(0, 6)})`;
	}
	const named = namedColors[normalized];
	return named ? `Color(0x${named})` : undefined;
}

function flutterWeight(value: string | number | undefined): string | undefined {
	if (typeof value === 'number' && Number.isFinite(value)) {
		const weight = Math.max(100, Math.min(900, Math.round(value / 100) * 100));
		return `FontWeight.w${weight}`;
	}
	if (typeof value !== 'string') return undefined;
	const normalized = value.toLowerCase();
	if (normalized === 'bold') return 'FontWeight.bold';
	if (normalized === 'normal') return 'FontWeight.normal';
	const number = Number(normalized);
	return Number.isFinite(number) ? flutterWeight(number) : undefined;
}

function tokenColor(doc: UiDoc, key: string | undefined): string | undefined {
	return key ? colorLiteral(doc.designTokens?.colors?.[key]) : undefined;
}

function resourceById(doc: UiDoc, id: string | undefined): UiResource | undefined {
	return id ? doc.resources?.find((item) => item.id === id) : undefined;
}

function resourcePaths(pages: readonly UiDoc[]): string[] {
	return [
		...new Set(pages.flatMap((page) => (page.resources ?? []).map((resource) => resource.path))),
	].sort();
}

function tokenDiagnostics(doc: UiDoc): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const fail = (nodeId: string, message: string): void => {
		diagnostics.push({ severity: 'error', code: 'FLUTTER_TOKEN_VALUE', nodeId, message });
	};
	const checkColor = (nodeId: string, key: string | undefined): void => {
		if (key && !colorLiteral(doc.designTokens?.colors?.[key]))
			fail(nodeId, `Flutter 暂不支持颜色 token「${key}」的值。`);
	};
	checkColor(doc.id, doc.theme?.backgroundColor);
	checkColor(doc.id, doc.theme?.foregroundColor);
	checkColor(doc.id, doc.theme?.primaryColor);
	for (const node of doc.components.flatMap(flatten)) {
		const tokens = node.style.tokens;
		checkColor(node.id, tokens?.color);
		checkColor(node.id, tokens?.backgroundColor);
		if (tokens?.spacing && parseLength(doc.designTokens?.spacing?.[tokens.spacing]) === undefined)
			fail(node.id, `Flutter 间距 token「${tokens.spacing}」必须是非负数字或 dp 字符串。`);
		if (tokens?.radius && parseLength(doc.designTokens?.radii?.[tokens.radius]) === undefined)
			fail(node.id, `Flutter 圆角 token「${tokens.radius}」必须是非负数字或 dp 字符串。`);
		if (tokens?.typography) {
			const typography = doc.designTokens?.typography?.[tokens.typography];
			if (typography?.fontSize !== undefined && parseLength(typography.fontSize) === undefined)
				fail(node.id, `Flutter 字号 token「${tokens.typography}」必须是非负数字或 dp 字符串。`);
			if (typography?.fontWeight !== undefined && !flutterWeight(typography.fontWeight))
				fail(node.id, `Flutter 字重 token「${tokens.typography}」无法转换。`);
		}
		if (tokens?.shadow) {
			const shadow = doc.designTokens?.shadows?.[tokens.shadow];
			if (!shadow || !parseShadow(shadow))
				fail(node.id, `Flutter 阴影 token「${tokens.shadow}」格式不支持。`);
		}
	}
	return diagnostics;
}

function flatten(node: UiPageNode): UiPageNode[] {
	return [node, ...node.children.flatMap(flatten)];
}

function parseShadow(
	value: string,
): { x: number; y: number; blur: number; color: string } | undefined {
	const parts = value.trim().split(/\s+/u);
	if (parts.length < 3) return undefined;
	const x = parseLength(parts[0]);
	const y = parseLength(parts[1]);
	const blur = parseLength(parts[2]);
	if (x === undefined || y === undefined || blur === undefined) return undefined;
	const color = colorLiteral(parts[3] ?? '#00000040');
	return color ? { x, y, blur, color } : undefined;
}

function nodeStyle(node: UiPageNode, doc: UiDoc, child: string): string {
	const tokens = node.style.tokens;
	if (!tokens) return child;
	const padding = tokens.spacing
		? parseLength(doc.designTokens?.spacing?.[tokens.spacing])
		: undefined;
	const radius = tokens.radius ? parseLength(doc.designTokens?.radii?.[tokens.radius]) : undefined;
	const color = tokenColor(doc, tokens.color);
	const background = tokenColor(doc, tokens.backgroundColor);
	const shadow = tokens.shadow
		? parseShadow(doc.designTokens?.shadows?.[tokens.shadow] ?? '')
		: undefined;
	const decoration: string[] = [];
	if (background) decoration.push(`color: ${background}`);
	if (radius !== undefined)
		decoration.push(`borderRadius: BorderRadius.circular(${numberText(radius)})`);
	if (shadow)
		decoration.push(
			`boxShadow: [BoxShadow(color: ${shadow.color}, offset: Offset(${numberText(shadow.x)}, ${numberText(shadow.y)}), blurRadius: ${numberText(shadow.blur)})]`,
		);
	let styled = `Container(${padding === undefined ? '' : `padding: EdgeInsets.all(${numberText(padding)}), `}${decoration.length ? `decoration: BoxDecoration(${decoration.join(', ')}), ` : ''}child: ${child})`;
	if (tokens.typography) {
		const typography = doc.designTokens?.typography?.[tokens.typography];
		const props: string[] = [];
		if (typography?.fontFamily) props.push(`fontFamily: ${quote(typography.fontFamily)}`);
		const fontSize = parseLength(typography?.fontSize);
		if (fontSize !== undefined) props.push(`fontSize: ${numberText(fontSize)}`);
		const weight = flutterWeight(typography?.fontWeight);
		if (weight) props.push(`fontWeight: ${weight}`);
		if (typography?.lineHeight !== undefined) {
			const lineHeight = parseLength(typography.lineHeight);
			if (lineHeight !== undefined && fontSize)
				props.push(`height: ${numberText(lineHeight / fontSize)}`);
		}
		if (props.length)
			styled = `DefaultTextStyle.merge(style: TextStyle(${props.join(', ')}), child: ${styled})`;
	}
	if (color) styled = `IconTheme(data: IconThemeData(color: ${color}), child: ${styled})`;
	return styled;
}

function stateValue(binding: string | undefined, fallback: unknown): string {
	return binding ? `(_state[${quote(binding)}] ?? ${dartData(fallback)})` : dartData(fallback);
}

function invokeChange(node: UiPageNode, valueName: string): string {
	const binding = node.props.binding;
	const lines: string[] = [];
	if (binding) lines.push(`setState(() => _state[${quote(binding)}] = ${valueName});`);
	if (node.events?.change) lines.push(`_runAction(${quote(node.events.change)});`);
	return `(${valueName}) { ${lines.join(' ')} }`;
}

function renderNode(
	node: UiPageNode,
	doc: UiDoc,
	resources: ReadonlyMap<string, UiResource>,
): string {
	const children = node.children.map((child) => renderNode(child, doc, resources));
	const text = quote(node.props.text ?? node.accessibility?.label ?? node.id);
	const binding = node.props.binding;
	const state = stateValue(binding, node.props.text ?? '');
	const action = node.events?.click;
	const change = (valueName: string) => invokeChange(node, valueName);
	let widget: string;
	switch (node.kind) {
		case 'container':
		case 'col':
			widget = `Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [${children.join(', ')}])`;
			break;
		case 'row':
			widget = `Row(mainAxisSize: MainAxisSize.min, children: [${children.join(', ')}])`;
			break;
		case 'card':
			widget = `Card(child: Padding(padding: const EdgeInsets.all(12), child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [${children.join(', ')}])))`;
			break;
		case 'text':
			widget = `Text(${state})`;
			break;
		case 'heading':
			widget = `Text(${state}, style: Theme.of(context).textTheme.headlineSmall)`;
			break;
		case 'button':
			widget = `ElevatedButton(onPressed: ${action ? `() => _runAction(${quote(action)})` : 'null'}, child: Text(${state}))`;
			break;
		case 'input':
		case 'textField':
			widget = `TextFormField(initialValue: ${binding ? `(_state[${quote(binding)}] ?? '').toString()` : quote('')}, decoration: InputDecoration(labelText: ${quote(node.accessibility?.label ?? node.props.placeholder ?? node.props.text ?? node.id)}), onChanged: ${change('value')})`;
			break;
		case 'select': {
			const options = node.props.options ?? [];
			const selected = binding
				? `(_state[${quote(binding)}] ?? ${dartData(options[0] ?? '')}).toString()`
				: dartData(options[0] ?? '');
			widget = `DropdownButtonFormField<String>(value: ${selected}, decoration: InputDecoration(labelText: ${quote(node.accessibility?.label ?? node.props.placeholder ?? node.id)}), items: [${options.map((option) => `DropdownMenuItem<String>(value: ${quote(option)}, child: Text(${quote(option)}))`).join(', ')}], onChanged: ${change('value')})`;
			break;
		}
		case 'list':
		case 'listView':
			widget = `Builder(builder: (context) { final items = ${binding ? `(_state[${quote(binding)}] as List?)` : 'null'} ?? const <dynamic>[]; return ListView(shrinkWrap: true, physics: const NeverScrollableScrollPhysics(), children: items.map<Widget>((item) => ListTile(title: Text(item.toString()))).toList()); })`;
			break;
		case 'table':
			widget = `Builder(builder: (context) { final rows = ${binding ? `(_state[${quote(binding)}] as List?)` : 'null'} ?? const <dynamic>[]; if (rows.isEmpty) return const SizedBox.shrink(); final first = rows.first; final columns = first is Map ? first.keys.toList() : <dynamic>['Item']; return SingleChildScrollView(scrollDirection: Axis.horizontal, child: DataTable(columns: columns.map<DataColumn>((column) => DataColumn(label: Text(column.toString()))).toList(), rows: rows.map<DataRow>((row) => DataRow(cells: columns.map<DataCell>((column) => DataCell(Text((row is Map ? row[column] : row).toString()))).toList())).toList())); })`;
			break;
		case 'form':
			widget = `Form(child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [${children.join(', ')}]))`;
			break;
		case 'image': {
			const resource = resourceById(doc, node.props.resourceId);
			const alt = node.accessibility?.label ?? node.props.alt ?? '';
			widget = resource
				? `Image.asset(${quote(resource.path)}, semanticLabel: ${quote(alt)}, errorBuilder: (context, error, stack) => const Icon(Icons.broken_image_outlined))`
				: `Image.network(${quote(node.props.src ?? '')}, semanticLabel: ${quote(alt)}, errorBuilder: (context, error, stack) => const Icon(Icons.broken_image_outlined))`;
			break;
		}
		case 'link':
			widget = `TextButton(onPressed: ${action ? `() => _runAction(${quote(action)})` : 'null'}, child: Text(${state}))`;
			break;
		case 'appBar':
			widget = `AppBar(title: Text(${text}))`;
			break;
		case 'drawer':
			widget = `Drawer(child: ListView(padding: EdgeInsets.zero, children: [${children.join(', ')}]))`;
			break;
		case 'tabBar': {
			const options = node.props.options ?? [];
			widget = `Wrap(spacing: 8, children: [${options
				.map(
					(option, index) =>
						`ChoiceChip(label: Text(${quote(option)}), selected: _state[${quote(`${node.id}_tab`)}] == ${quote(option)} || (_state[${quote(`${node.id}_tab`)}] == null && ${index === 0}), onSelected: (value) => setState(() => _state[${quote(`${node.id}_tab`)}] = ${quote(option)}))`,
				)
				.join(', ')}])`;
			break;
		}
		case 'switch':
			widget = `SwitchListTile(title: Text(${quote(node.accessibility?.label ?? node.props.text ?? node.id)}), value: ${state} == true, onChanged: ${change('value')})`;
			break;
		case 'slider':
			widget = `Slider(value: ((${state} is num) ? (${state} as num).toDouble() : 0.0).clamp(0.0, 1.0).toDouble(), onChanged: ${change('value')})`;
			break;
		case 'dialog':
			widget = `OutlinedButton(onPressed: () => showDialog<void>(context: context, builder: (context) => AlertDialog(title: Text(${text}), content: Column(mainAxisSize: MainAxisSize.min, children: [${children.join(', ')}]), actions: [TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('Close'))])), child: Text(${quote(node.props.text ?? 'Open dialog')}))`;
			break;
		case 'snackbar':
			widget = `TextButton(onPressed: () => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(${text}))), child: Text(${quote(node.props.text ?? 'Show message')}))`;
			break;
		case 'datePicker':
			widget = `OutlinedButton(onPressed: () async { final now = DateTime.now(); final picked = await showDatePicker(context: context, initialDate: DateTime.tryParse((${state}).toString()) ?? now, firstDate: DateTime(1900), lastDate: DateTime(2200)); if (picked != null) { setState(() => _state[${quote(binding ?? node.id)}] = picked.toIso8601String().split('T').first); ${node.events?.change ? `_runAction(${quote(node.events.change)});` : ''} } }, child: Text((${state}).toString().isEmpty ? ${quote(node.accessibility?.label ?? node.props.text ?? 'Choose date')} : (${state}).toString()))`;
			break;
		case 'webView':
			widget = 'const SizedBox.shrink()';
			break;
	}
	const semantics: string[] = [];
	if (node.accessibility?.label) semantics.push(`label: ${quote(node.accessibility.label)}`);
	if (node.accessibility?.hint) semantics.push(`hint: ${quote(node.accessibility.hint)}`);
	if (node.accessibility?.decorative) semantics.push('excludeSemantics: true');
	if (node.accessibility?.role === 'button') semantics.push('button: true');
	if (node.accessibility?.role === 'link') semantics.push('link: true');
	if (node.accessibility?.role === 'heading') semantics.push('header: true');
	if (node.accessibility?.role === 'navigation' || node.accessibility?.role === 'group')
		semantics.push('container: true');
	if (node.accessibility?.role === 'status') semantics.push('liveRegion: true');
	if (semantics.length) widget = `Semantics(${semantics.join(', ')}, child: ${widget})`;
	const styled = nodeStyle(node, doc, widget);
	return node.kind === 'appBar'
		? `PreferredSize(preferredSize: const Size.fromHeight(kToolbarHeight), child: ${styled})`
		: styled;
}

function actionMethod(doc: UiDoc): string {
	const cases: string[] = [];
	for (const action of doc.actions) {
		if (action.kind === 'callFlow') {
			const inputs = action.inputs
				.map((input) => `${quote(input.field)}: _state[${quote(input.binding)}]`)
				.join(', ');
			const assignments = doc.dataBindings
				.filter((binding) => binding.source === 'output' && binding.flowId === action.flowId)
				.map((binding) => `_state[${quote(binding.id)}] = result[${quote(binding.field ?? '')}];`);
			if (action.append)
				assignments.push(
					`(_state[${quote(action.append.binding)}] as List).add(result[${quote(action.append.field)}]);`,
				);
			cases.push(
				`case ${quote(action.id)}: { final result = await FlowClient.call(${quote(action.flowId)}, <String, dynamic>{${inputs}}); if (!mounted) return; setState(() { ${assignments.join(' ')} }); break; }`,
			);
		} else if (action.kind === 'setState') {
			cases.push(
				`case ${quote(action.id)}: setState(() => _state[${quote(action.binding)}] = ${dartData(action.value)}); break;`,
			);
		} else if (action.kind === 'navigate') {
			cases.push(
				`case ${quote(action.id)}: Navigator.of(context).pushNamed(${quote(action.route)}); break;`,
			);
		}
	}
	return `Future<void> _runAction(String id) async { switch (id) { ${cases.join(' ')} default: break; } }`;
}

function pageSource(doc: UiDoc, index: number, pages: readonly UiDoc[]): string {
	const className = safeClassName(doc.id, index);
	const appBar = doc.components.find((node) => node.kind === 'appBar');
	const drawer = doc.components.find((node) => node.kind === 'drawer');
	const bodyNodes = doc.components.filter(
		(node) => node.kind !== 'appBar' && node.kind !== 'drawer',
	);
	const children = bodyNodes.map((node) => renderNode(node, doc, new Map()));
	const maxWidth = doc.layout === 'compact' ? '680.0' : '1200.0';
	const breakpointCode = (doc.responsive ?? [])
		.map((point) => {
			const condition = [
				point.minWidth !== undefined ? `width >= ${numberText(point.minWidth)}` : undefined,
				point.maxWidth !== undefined ? `width <= ${numberText(point.maxWidth)}` : undefined,
			]
				.filter(Boolean)
				.join(' && ');
			return condition
				? `if (${condition}) contentWidth = ${numberText(point.maxWidth ?? Number(maxWidth))};`
				: '';
		})
		.join(' ');
	const init = Object.fromEntries(doc.dataBindings.map((binding) => [binding.id, binding.initial]));
	const routes = pages.map((page) => `// route ${page.route}`).join('\n');
	return `class ${className} extends StatefulWidget { const ${className}({super.key}); @override State<${className}> createState() => _${className}State(); }
class _${className}State extends State<${className}> {
  final Map<String, dynamic> _state = ${dartData(init)};
	${actionMethod(doc)}
  @override Widget build(BuildContext context) {
    final mediaWidth = MediaQuery.sizeOf(context).width;
    return LayoutBuilder(builder: (context, constraints) {
      final width = constraints.maxWidth.isFinite ? constraints.maxWidth : mediaWidth;
      var contentWidth = ${maxWidth};
      ${breakpointCode}
      return Semantics(${doc.accessibility?.label ? `label: ${quote(doc.accessibility.label)}, ` : ''}container: true, child: Scaffold(
        ${appBar ? `appBar: ${renderNode(appBar, doc, new Map())},` : `appBar: AppBar(title: Text(${quote(doc.title)})),`}
        ${drawer ? `drawer: ${renderNode(drawer, doc, new Map())},` : ''}
        body: Center(child: ConstrainedBox(constraints: BoxConstraints(maxWidth: contentWidth), child: SingleChildScrollView(padding: const EdgeInsets.all(16), child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [${children.join(', ')}])))),
      ));
    });
  }
}
${routes}`;
}

function appSource(pages: readonly UiDoc[], packageName: string): string {
	const imports = pages.map((_, index) => `import 'pages/page_${index + 1}.dart';`).join('\n');
	const initial = pages.find((page) => page.route === '/')?.route ?? pages[0]?.route ?? '/';
	const theme = pages[0]?.theme;
	const seed = tokenColor(pages[0]!, theme?.primaryColor) ?? 'const Color(0xff008577)';
	const background = tokenColor(pages[0]!, theme?.backgroundColor);
	const dark = theme?.mode === 'dark' ? 'Brightness.dark' : 'Brightness.light';
	const routes = pages
		.map(
			(page, index) =>
				`${quote(page.route)}: (context) => UiPage${index + 1}${
					page.id
						.match(/[A-Za-z0-9]+/g)
						?.map((word) => word[0]!.toUpperCase() + word.slice(1))
						.join('') ?? ''
				}()`,
		)
		.join(',\n        ');
	return `import 'package:flutter/material.dart';
${imports}

void main() => runApp(const FlowQuantaApp());

class FlowQuantaApp extends StatelessWidget {
  const FlowQuantaApp({super.key});
  @override Widget build(BuildContext context) => MaterialApp(
    title: ${quote(pages[0]?.title ?? packageName)},
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      colorScheme: ColorScheme.fromSeed(seedColor: ${seed}, brightness: ${dark}),
      ${background ? `scaffoldBackgroundColor: ${background},` : ''}
    ),
    initialRoute: ${quote(initial)},
    routes: <String, WidgetBuilder>{
        ${routes}
    },
  );
}`;
}

function pubspec(pages: readonly UiDoc[], packageName: string): string {
	const assets = resourcePaths(pages);
	return `name: ${packageName}\ndescription: Generated by FlowQuanta from UiDoc.\npublish_to: none\nversion: 0.1.0+1\nenvironment:\n  sdk: '>=3.10.0 <4.0.0'\ndependencies:\n  flutter:\n    sdk: flutter\n  http: ^1.2.2\ndev_dependencies:\n  flutter_test:\n    sdk: flutter\nflutter:\n  uses-material-design: true${assets.length ? `\n  assets:\n${assets.map((path) => `    - ${path}`).join('\n')}` : ''}\n`;
}

function clientSource(): string {
	return `import 'dart:convert';\nimport 'package:http/http.dart' as http;\n\n/// Change this URL for an emulator or deployed API. It is never auto-discovered.\nclass FlowClient {\n  static Uri baseUri = Uri.parse(const String.fromEnvironment('FLOWQUANTA_API_BASE', defaultValue: 'http://127.0.0.1:8000/api/'));\n  static Future<Map<String, dynamic>> call(String flowId, Map<String, dynamic> input) async {\n    final response = await http.post(baseUri.resolve(Uri.encodeComponent(flowId)), headers: const {'content-type': 'application/json'}, body: jsonEncode(input));\n    if (response.statusCode < 200 || response.statusCode >= 300) throw StateError('Flow API returned \${response.statusCode}');\n    final value = jsonDecode(response.body);\n    if (value is! Map<String, dynamic>) throw const FormatException('Flow API response must be an object');\n    return value;\n  }\n}\n`;
}

function widgetTest(pages: readonly UiDoc[]): string {
	const title = pages[0]?.title ?? 'FlowQuanta';
	return `import 'package:flutter_test/flutter_test.dart';\nimport 'package:flowquanta_generated/main.dart';\n\nvoid main() {\n  testWidgets('renders the generated application title', (tester) async {\n    await tester.pumpWidget(const FlowQuantaApp());\n    expect(find.text(${quote(title)}), findsWidgets);\n  });\n}\n`;
}

function readme(pages: readonly UiDoc[], resources: readonly string[]): string {
	return `# FlowQuanta Flutter client\n\nGenerated from UiDoc. This is a standard Flutter project; the Flutter SDK is not bundled.\n\n## Build locally\n\n1. Install a Flutter stable SDK with Dart 3.\n2. Copy referenced LGDF assets into the paths below if present: ${resources.length ? resources.join(', ') : 'none'}.\n3. Configure the Flow API endpoint with --dart-define=FLOWQUANTA_API_BASE=https://your-host/api/.\n4. Run flutter pub get, flutter analyze, flutter test, then flutter run.\n\nThe generator does not run Flutter commands or download dependencies. Toolchain verification is not included.\n\nPages: ${pages.map((page) => `${page.title} (${page.route})`).join(', ')}\n`;
}

/** Generate a standard Flutter project from validated, Flutter-targeted UiDocs. */
export function compileFlutterProject(
	project: Project,
	pages: readonly (UiDoc | PageDoc)[],
): GeneratedProject {
	const diagnostics: Diagnostic[] = [];
	const normalized: UiDoc[] = [];
	for (const [index, input] of pages.entries()) {
		const parsed = UiDocSchema.safeParse(input);
		if (!parsed.success) {
			diagnostics.push(
				...parsed.error.issues.map((issue) => ({
					severity: 'error' as const,
					code: 'UI_SCHEMA',
					message: `pages.${index}.${issue.path.join('.')}: ${issue.message}`,
				})),
			);
			continue;
		}
		const doc = parsed.data;
		if (doc.platform !== 'flutter')
			diagnostics.push({
				severity: 'error',
				code: 'UI_PLATFORM_UNSUPPORTED',
				message: `Flutter Profile 只消费 platform="flutter" 的 UiDoc；收到 ${doc.platform ?? '未指定'}。`,
				nodeId: doc.id,
			});
		diagnostics.push(
			...validateUiDoc(doc, project.flows, { routes: pages.map((page) => page.route) }),
		);
		for (const node of doc.components.flatMap(flatten)) {
			if (!supportedSet.has(node.kind))
				diagnostics.push({
					severity: 'error',
					code: 'FLUTTER_UNSUPPORTED_COMPONENT',
					message: `Flutter 生成器不支持组件 ${node.kind}。`,
					nodeId: node.id,
				});
			if (node.kind === 'image' && !node.props.resourceId && !node.props.src)
				diagnostics.push({
					severity: 'error',
					code: 'FLUTTER_IMAGE_SOURCE',
					message: 'Image 组件需要 resourceId 或 HTTPS/HTTP src。',
					nodeId: node.id,
				});
		}
		diagnostics.push(...tokenDiagnostics(doc));
		for (const action of doc.actions)
			if (action.kind === 'openLink')
				diagnostics.push({
					severity: 'error',
					code: 'FLUTTER_UNSUPPORTED_ACTION',
					message: 'openLink 需要显式的 URL launcher 平台插件；当前生成器不会添加该权限或依赖。',
					nodeId: action.id,
				});
		normalized.push(doc);
	}
	if (!normalized.length)
		diagnostics.push({
			severity: 'error',
			code: 'UI_PAGES_REQUIRED',
			message: '至少需要一个 Flutter UiDoc 页面。',
		});
	if (new Set(normalized.map((page) => page.id)).size !== normalized.length)
		diagnostics.push({
			severity: 'error',
			code: 'UI_PAGE_DUPLICATE',
			message: 'Flutter 页面 ID 必须唯一。',
		});
	if (new Set(normalized.map((page) => page.route)).size !== normalized.length)
		diagnostics.push({
			severity: 'error',
			code: 'UI_ROUTE_DUPLICATE',
			message: 'Flutter 页面路由必须唯一。',
		});
	if (diagnostics.some((item) => item.severity === 'error')) return { files: [], diagnostics };

	const packageName = 'flowquanta_generated';
	const resources = resourcePaths(normalized);
	const files: GeneratedFile[] = [
		{ path: 'pubspec.yaml', content: pubspec(normalized, packageName) },
		{ path: 'pubspec.lock', content: flutterPubspecLock },
		{
			path: 'analysis_options.yaml',
			content:
				'analyzer:\n  language:\n    strict-casts: true\nlinter:\n  rules:\n    avoid_print: true\n',
		},
		{ path: 'lib/main.dart', content: appSource(normalized, packageName) + '\n' },
		{ path: 'lib/flow_client.dart', content: clientSource() },
		...normalized.map((page, index) => ({
			path: `lib/pages/page_${index + 1}.dart`,
			content: `import 'package:flutter/material.dart';\n${page.actions.some((action) => action.kind === 'callFlow') ? "import '../flow_client.dart';\n" : ''}\n${pageSource(page, index, normalized)}\n`,
		})),
		{ path: 'test/widget_test.dart', content: widgetTest(normalized) },
		{ path: 'README.md', content: readme(normalized, resources) },
	];
	return {
		files,
		diagnostics: [
			...diagnostics,
			{
				severity: 'warning',
				code: 'FLUTTER_TOOLCHAIN_UNVERIFIED',
				message: '只生成 Flutter 源文件；未执行 Flutter SDK、pub get、analyze、test 或设备验证。',
			},
		],
	};
}

function typeName(type: TypeRef): string {
	if (typeof type === 'object')
		return type.kind === 'list'
			? `List<${typeName(type.item)}>`
			: type.kind === 'map'
				? `Map<String, ${typeName(type.value)}>`
				: 'Map<String, dynamic>';
	return type === 'any'
		? 'dynamic'
		: type === 'integer'
			? 'int'
			: type === 'number'
				? 'num'
				: type === 'null'
					? 'Null'
					: type;
}

function emitEmptyProfileShell(project: EmitProject): GeneratedFile[] {
	const page: UiDoc = UiDocSchema.parse({
		irVersion: 1,
		id: 'home',
		platform: 'flutter',
		route: '/',
		title: project.flows[0]?.name ?? 'FlowQuanta',
		layout: 'compact',
		components: [],
		dataBindings: [],
		actions: [],
	});
	return compileFlutterProject(project, [page]).files;
}

/**
 * Compiler registry descriptor for empty UI shells. Real UiDoc pages are emitted by
 * compileFlutterProject(project, pages); this profile intentionally advertises no
 * Flow-node support rather than pretending to generate Dart logic.
 */
export const flutterProfile: Profile = {
	target: 'flutter',
	metadata: {
		id: 'flutter',
		displayName: 'Flutter UI (Dart 3)',
		version: '0.1.0',
		fileExtensions: ['.dart', '.yaml'],
		languageLevel: 'Dart 3 / Flutter stable',
		toolchainVersions: { flutter: 'stable', dart: '3.x' },
		experimental: true,
	},
	capabilities: {
		types: [],
		expressions: [],
		statements: [],
		builtins: [],
		entryModes: ['script'],
		dependencyManagement: {
			manager: 'Flutter pub',
			manifest: 'pubspec.yaml',
			installCommand: ['flutter', 'pub', 'get'],
		},
		testCommands: ['flutter analyze', 'flutter test'],
		formatCommands: ['dart format .'],
		lintCommands: ['flutter analyze'],
		sandbox: { image: 'ghcr.io/cirruslabs/flutter:stable', architectures: ['amd64', 'arm64'] },
		fieldNameStyle: 'identity',
		semanticNotes: [
			'Use compileFlutterProject(project, pages) for UiDoc-driven clients.',
			'This Profile emits an empty UI shell only; it does not compile Flow logic.',
			'Flutter SDK and generated output have not been toolchain-verified.',
		],
	},
	builtins: Object.freeze({}),
	typeName,
	emit: emitEmptyProfileShell,
	check: ['flutter analyze', 'flutter test'],
	usage: {
		script: 'flutter pub get && flutter run',
	},
};

export { UiDocSchema, UiPageNodeSchema };
