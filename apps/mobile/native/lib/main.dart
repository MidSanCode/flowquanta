import 'dart:convert';

import 'package:flutter/material.dart';

import 'flow_document.dart';
import 'lgdf_archive.dart';
import 'project_store.dart';

const _ink = Color(0xFF17343A);
const _teal = Color(0xFF087E83);
const _paper = Color(0xFFF5F5EF);
const _line = Color(0xFFD8DED8);

void main() => runApp(const FlowQuantaMobileApp());

/// Root Flutter application for the local mobile draft workflow.
class FlowQuantaMobileApp extends StatelessWidget {
  /// Uses platform defaults unless test-specific storage/picker ports are given.
  const FlowQuantaMobileApp({super.key, this.store, this.archivePort});

  /// Optional local draft store override for tests or host composition.
  final FlowProjectStore? store;

  /// Optional LGDF picker-port override for tests or host composition.
  final LgdfArchivePort? archivePort;

  @override
  Widget build(BuildContext context) {
    final colors = ColorScheme.fromSeed(
      seedColor: _teal,
      brightness: Brightness.light,
      surface: _paper,
    );
    return MaterialApp(
      title: 'FlowQuanta',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        colorScheme: colors,
        scaffoldBackgroundColor: _paper,
        appBarTheme: const AppBarTheme(
          backgroundColor: _paper,
          foregroundColor: _ink,
        ),
        textTheme: const TextTheme(
          headlineMedium: TextStyle(
            color: _ink,
            fontWeight: FontWeight.w700,
            height: 1.08,
          ),
          titleLarge: TextStyle(color: _ink, fontWeight: FontWeight.w700),
          bodyLarge: TextStyle(color: _ink, height: 1.45),
          bodyMedium: TextStyle(color: Color(0xFF526368), height: 1.4),
        ),
        inputDecorationTheme: InputDecorationTheme(
          filled: true,
          fillColor: Colors.white,
          border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
          enabledBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(12),
            borderSide: const BorderSide(color: _line),
          ),
          focusedBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(12),
            borderSide: const BorderSide(color: _teal, width: 2),
          ),
        ),
        useMaterial3: true,
      ),
      home: ProjectShelf(
        store: store ?? LocalFlowProjectStore(),
        archivePort: archivePort ?? PlatformLgdfArchivePort(),
      ),
    );
  }
}

/// Lists local drafts and starts import, export, create, and edit actions.
class ProjectShelf extends StatefulWidget {
  /// Builds the shelf with explicit storage and LGDF picker ports.
  const ProjectShelf({
    super.key,
    required this.store,
    required this.archivePort,
  });

  /// Storage for this shelf's local Flow drafts.
  final FlowProjectStore store;

  /// Platform file-picker boundary for bounded LGDF exchange.
  final LgdfArchivePort archivePort;

  @override
  State<ProjectShelf> createState() => _ProjectShelfState();
}

class _ProjectShelfState extends State<ProjectShelf> {
  List<FlowProject> _projects = const [];
  String? _error;
  bool _loading = true;
  bool _archiveBusy = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final projects = await widget.store.list();
      if (!mounted) return;
      setState(() {
        _projects = projects;
        _error = null;
        _loading = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _error = '无法读取本机项目：$error';
        _loading = false;
      });
    }
  }

  Future<void> _createProject() async {
    final controller = TextEditingController();
    final name = await showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('新建 Flow 项目'),
        content: TextField(
          controller: controller,
          autofocus: true,
          maxLength: 80,
          decoration: const InputDecoration(labelText: '项目名称'),
          onSubmitted: (value) => Navigator.pop(context, value.trim()),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, controller.text.trim()),
            child: const Text('创建'),
          ),
        ],
      ),
    );
    controller.dispose();
    if (name == null || name.isEmpty || !mounted) return;
    final project = FlowProject.newDraft(name);
    try {
      await widget.store.save(project);
      if (!mounted) return;
      setState(() => _projects = [project, ..._projects]);
      await _open(project);
    } catch (error) {
      if (mounted) setState(() => _error = '项目未保存：$error');
    }
  }

  Future<void> _addExample() async {
    final project = FlowProject.newStarter();
    try {
      await widget.store.save(project);
      if (!mounted) return;
      setState(() => _projects = [project, ..._projects]);
      await _open(project);
    } catch (error) {
      if (mounted) setState(() => _error = '示例未保存：$error');
    }
  }

  Future<void> _importArchive() async {
    setState(() {
      _archiveBusy = true;
      _error = null;
    });
    try {
      final bytes = await widget.archivePort.openArchive();
      if (bytes == null || !mounted) return;
      final project = importLgdfFlowProject(bytes);
      await widget.store.save(project);
      if (!mounted) return;
      setState(() => _projects = [project, ..._projects]);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('已导入 ${project.name}，仅保存于本机')));
    } catch (error) {
      if (mounted) setState(() => _error = 'LGDF 导入失败：$error');
    } finally {
      if (mounted) setState(() => _archiveBusy = false);
    }
  }

  Future<void> _exportArchive(FlowProject project) async {
    setState(() {
      _archiveBusy = true;
      _error = null;
    });
    try {
      final bytes = exportLgdfFlowProject(project);
      final safeName = project.lgdfName ?? project.id;
      final saved = await widget.archivePort.saveArchive(
        '$safeName.lgdf',
        bytes,
        sha256: lgdfArchiveSha256(bytes),
      );
      if (mounted && saved) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('已导出 $safeName.lgdf 与 SHA-256 伴生文件')),
        );
      }
    } catch (error) {
      if (mounted) setState(() => _error = 'LGDF 导出失败：$error');
    } finally {
      if (mounted) setState(() => _archiveBusy = false);
    }
  }

  Future<void> _open(FlowProject project) async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (context) =>
            FlowEditorScreen(project: project, store: widget.store),
      ),
    );
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('FlowQuanta'),
        centerTitle: false,
        actions: [
          IconButton(
            tooltip: '导入 LGDF',
            onPressed: _loading || _archiveBusy ? null : _importArchive,
            icon: _archiveBusy
                ? const SizedBox.square(
                    dimension: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.file_open_outlined),
          ),
        ],
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(22, 16, 22, 32),
          children: [
            const Text(
              '流程，随身可改。',
              style: TextStyle(
                fontSize: 29,
                color: _ink,
                fontWeight: FontWeight.w700,
              ),
            ),
            const SizedBox(height: 8),
            const Text(
              '在设备本地创建、检查和预览简单 Flow。',
              style: TextStyle(color: Color(0xFF526368)),
            ),
            const SizedBox(height: 24),
            Row(
              children: [
                Expanded(
                  child: FilledButton.icon(
                    onPressed: _loading || _archiveBusy ? null : _createProject,
                    icon: const Icon(Icons.add),
                    label: const Text('新建项目'),
                  ),
                ),
                const SizedBox(width: 10),
                OutlinedButton.icon(
                  onPressed: _loading || _archiveBusy ? null : _addExample,
                  icon: const Icon(Icons.playlist_add),
                  label: const Text('示例'),
                ),
              ],
            ),
            if (_error != null) ...[
              const SizedBox(height: 16),
              _MessageStrip(text: _error!, isError: true),
            ],
            const SizedBox(height: 30),
            const _SectionHeading(title: '本机项目', trailing: '只保存在此设备'),
            const SizedBox(height: 10),
            if (_loading)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 28),
                child: Center(child: CircularProgressIndicator()),
              )
            else if (_projects.isEmpty)
              const _EmptyProjects()
            else
              ..._projects.map(
                (project) => _ProjectRow(
                  project: project,
                  onTap: _archiveBusy ? null : () => _open(project),
                  onExport: _archiveBusy ? null : () => _exportArchive(project),
                ),
              ),
            const SizedBox(height: 24),
            const _MessageStrip(
              text:
                  'LGDF 交换接受有界的多个受限 Flow 与登记资源；unsupported Flow 节点和资源会拒绝导入，不会静默丢弃。',
            ),
          ],
        ),
      ),
    );
  }
}

/// Edits a project's Flow JSON and offers the restricted no-host preview.
class FlowEditorScreen extends StatefulWidget {
  /// Opens [project] with the same local persistence boundary as the shelf.
  const FlowEditorScreen({
    super.key,
    required this.project,
    required this.store,
  });

  /// Draft currently open in the editor.
  final FlowProject project;

  /// Store used to persist edits before returning to the project shelf.
  final FlowProjectStore store;

  @override
  State<FlowEditorScreen> createState() => _FlowEditorScreenState();
}

class _FlowEditorScreenState extends State<FlowEditorScreen> {
  late final TextEditingController _flowController;
  late final TextEditingController _inputController;
  late FlowProject _activeProject;
  FlowCheckResult? _result;
  String? _saveMessage;
  bool _busy = false;
  bool _jsonMode = false;
  bool _dirty = false;
  int _draftRevision = 0;

  @override
  void initState() {
    super.initState();
    _activeProject = widget.project;
    _flowController = TextEditingController(text: _activeProject.flowJson);
    _inputController = TextEditingController(
      text: '{\n  "task": "Write mobile tests"\n}',
    );
  }

  @override
  void dispose() {
    _flowController.dispose();
    _inputController.dispose();
    super.dispose();
  }

  Future<bool> _save({bool checked = false}) async {
    final capturedRevision = _draftRevision;
    final snapshot = _activeProject.copyWith(
      flowJson: _flowController.text,
      lgdfSelectedFlowPath: _activeProject.lgdfSelectedFlowPath,
    );
    _activeProject = snapshot;
    setState(() {
      _busy = true;
      _saveMessage = null;
    });
    try {
      await widget.store.save(snapshot);
      if (mounted) {
        setState(() {
          if (_draftRevision == capturedRevision) _dirty = false;
          _saveMessage = _draftRevision == capturedRevision
              ? checked
                    ? '已通过移动端受限检查并保存在本机'
                    : '已保存在本机（未执行校验）'
              : '较早版本已保存在本机；更新仍未保存';
        });
      }
      return _draftRevision == capturedRevision;
    } catch (error) {
      if (mounted) setState(() => _saveMessage = '保存失败：$error');
      return false;
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _confirmLeave() async {
    if (_busy || !_dirty) return;
    final choice = await showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('更改尚未保存'),
        content: const Text('返回项目列表前，要先保存这份 Flow 吗？'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, 'stay'),
            child: const Text('继续编辑'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(context, 'discard'),
            child: const Text('放弃更改'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, 'save'),
            child: const Text('保存草稿并返回'),
          ),
        ],
      ),
    );
    if (!mounted || choice == null || choice == 'stay') return;
    if (choice == 'discard') {
      setState(() => _dirty = false);
      Navigator.of(context).pop();
      return;
    }
    if (choice == 'save' && await _save() && mounted) {
      Navigator.of(context).pop();
    }
  }

  Future<void> _checkAndSave() async {
    if (_busy) return;
    final diagnostics = <String>[];
    final selectedPath = _activeProject.lgdfSelectedFlowPath;
    var selectedResourceFound = false;
    for (final resource in _activeProject.lgdfFlowResources) {
      if (resource.path == selectedPath) selectedResourceFound = true;
      String source;
      try {
        source = resource.path == selectedPath
            ? _flowController.text
            : utf8.decode(resource.bytes, allowMalformed: false);
      } on FormatException {
        diagnostics.add('${resource.path}: Flow 不是有效的 UTF-8。');
        continue;
      }
      final result = checkFlowDocument(source);
      final pathId = resource.path
          .substring('assets/flow/'.length)
          .replaceFirst('.flow.json', '');
      if (result.diagnostics.isNotEmpty) {
        diagnostics.addAll(
          result.diagnostics.map((message) => '${resource.path}: $message'),
        );
      }
      try {
        final decoded = jsonDecode(source);
        final id = decoded is Map<String, dynamic> ? decoded['id'] : null;
        if (id != pathId) {
          diagnostics.add('${resource.path}: Flow id 必须与路径前缀 $pathId 一致。');
        }
      } on FormatException {
        // The bounded checker already reports malformed JSON with this path.
      }
    }
    if (!selectedResourceFound) {
      diagnostics.addAll(
        checkFlowDocument(
          _flowController.text,
        ).diagnostics.map((message) => '当前 Flow: $message'),
      );
      if (selectedPath != null) {
        diagnostics.add('当前 Flow: 所选路径 $selectedPath 未登记。');
      }
    }
    setState(() {
      _result = FlowCheckResult(diagnostics: diagnostics);
      _saveMessage = null;
    });
    if (diagnostics.isEmpty) await _save(checked: true);
  }

  void _check({required bool preview}) {
    final result = checkFlowDocument(
      _flowController.text,
      inputJson: preview ? _inputController.text : null,
    );
    setState(() => _result = result);
  }

  Map<String, dynamic>? get _flow {
    try {
      final value = jsonDecode(_flowController.text);
      return value is Map<String, dynamic> ? value : null;
    } on FormatException {
      return null;
    }
  }

  void _replaceFlow(Map<String, dynamic> flow) {
    final text = const JsonEncoder.withIndent('\t').convert(flow);
    final oldOffset = _flowController.selection.extentOffset;
    _flowController.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(
        offset: oldOffset < 0 ? text.length : oldOffset.clamp(0, text.length),
      ),
    );
    setState(() {
      _draftRevision++;
      _result = null;
      _saveMessage = null;
      _dirty = true;
    });
  }

  void _editLiteral(Map<String, dynamic> flow, String type, String text) {
    final body = flow['body'];
    if (body is! List || body.isEmpty) return;
    final last = body.last;
    if (last is! Map<String, dynamic> || last['kind'] != 'return') return;
    final expression = last['value'];
    if (expression is! Map<String, dynamic> || expression['kind'] != 'lit') {
      return;
    }
    Object? value;
    switch (type) {
      case 'string':
        value = text;
      case 'number':
        value = num.tryParse(text);
      case 'integer':
        value = int.tryParse(text);
      case 'boolean':
        value = text == 'true';
      case 'null':
        value = null;
    }
    if (type == 'number' && value == null ||
        type == 'integer' && value == null) {
      return;
    }
    final updated = Map<String, dynamic>.from(flow);
    final updatedBody = List<dynamic>.from(body);
    final updatedReturn = Map<String, dynamic>.from(last);
    updatedReturn['value'] = {
      ...Map<String, dynamic>.from(expression),
      'type': type,
      'value': value,
    };
    updatedBody[updatedBody.length - 1] = updatedReturn;
    updated['body'] = updatedBody;
    _replaceFlow(updated);
  }

  void _editInput(
    Map<String, dynamic> flow,
    int index, {
    String? name,
    String? type,
  }) {
    final inputs = flow['inputs'];
    if (inputs is! List || index < 0 || index >= inputs.length) return;
    final input = inputs[index];
    if (input is! Map<String, dynamic>) return;
    final updated = Map<String, dynamic>.from(flow);
    final updatedInputs = List<dynamic>.from(inputs);
    final updatedInput = Map<String, dynamic>.from(input);
    if (name != null) updatedInput['name'] = name;
    if (type != null) updatedInput['type'] = type;
    updatedInputs[index] = updatedInput;
    updated['inputs'] = updatedInputs;
    _replaceFlow(updated);
  }

  @override
  Widget build(BuildContext context) {
    final flow = _flow;
    final body = flow?['body'];
    return PopScope(
      canPop: !_dirty && !_busy,
      onPopInvokedWithResult: (didPop, result) {
        if (!didPop && _dirty && !_busy) _confirmLeave();
      },
      child: Scaffold(
        appBar: AppBar(
          title: Text(
            widget.project.name,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          actions: [
            IconButton(
              tooltip: '保存到本机',
              onPressed: _busy ? null : _save,
              icon: _busy
                  ? const SizedBox.square(
                      dimension: 20,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.save_outlined),
            ),
          ],
        ),
        body: SafeArea(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(18, 6, 18, 30),
            children: [
              const Text(
                'Flow',
                style: TextStyle(
                  fontSize: 25,
                  fontWeight: FontWeight.w700,
                  color: _ink,
                ),
              ),
              const SizedBox(height: 5),
              const Text(
                '项目中的流程文档。编辑后可校验并保存，或运行受限预览；未支持的节点会保留原样。',
                style: TextStyle(color: Color(0xFF526368)),
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  Icon(
                    _dirty ? Icons.edit_note : Icons.cloud_done_outlined,
                    size: 18,
                    color: _dirty ? const Color(0xFF8A5A00) : _teal,
                  ),
                  const SizedBox(width: 7),
                  Expanded(
                    child: Text(
                      _dirty ? '有未保存更改 · 仅保存在本机' : '已保存到本机',
                      key: const Key('flow-save-state'),
                      style: TextStyle(
                        color: _dirty ? const Color(0xFF704800) : _teal,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 14),
              SegmentedButton<bool>(
                key: const Key('flow-editor-mode'),
                segments: const [
                  ButtonSegment(
                    value: false,
                    label: Text('结构化'),
                    icon: Icon(Icons.account_tree_outlined),
                  ),
                  ButtonSegment(
                    value: true,
                    label: Text('JSON'),
                    icon: Icon(Icons.data_object),
                  ),
                ],
                selected: {_jsonMode},
                onSelectionChanged: (selection) =>
                    setState(() => _jsonMode = selection.first),
              ),
              const SizedBox(height: 14),
              if (_activeProject.lgdfFlowResources.length > 1) ...[
                DropdownButtonFormField<String>(
                  key: const Key('lgdf-flow-selection'),
                  initialValue: _activeProject.lgdfSelectedFlowPath,
                  decoration: const InputDecoration(labelText: '当前 Flow 文档'),
                  items: _activeProject.lgdfFlowResources.map((resource) {
                    final name = resource.path.split('/').last;
                    return DropdownMenuItem(
                      value: resource.path,
                      child: Text(name, overflow: TextOverflow.ellipsis),
                    );
                  }).toList(),
                  onChanged: (path) {
                    if (path == null) return;
                    final hasUnsavedChanges =
                        _dirty ||
                        _flowController.text != _activeProject.flowJson;
                    // Keep edits in the current document before changing selection.
                    final updatedCurrent = _activeProject.copyWith(
                      flowJson: _flowController.text,
                      lgdfSelectedFlowPath: _activeProject.lgdfSelectedFlowPath,
                    );
                    final selected = updatedCurrent.selectFlow(path);
                    setState(() {
                      _draftRevision++;
                      _activeProject = selected;
                      _flowController.text = selected.flowJson;
                      _dirty = hasUnsavedChanges;
                      _result = null;
                      _saveMessage = null;
                    });
                  },
                ),
                const SizedBox(height: 14),
              ],
              if (_jsonMode)
                TextField(
                  key: const Key('flow-source'),
                  controller: _flowController,
                  minLines: 10,
                  maxLines: 18,
                  keyboardType: TextInputType.multiline,
                  autocorrect: false,
                  enableSuggestions: false,
                  style: const TextStyle(
                    fontFamily: 'monospace',
                    fontSize: 13,
                    height: 1.45,
                  ),
                  decoration: const InputDecoration(
                    labelText: 'Flow JSON',
                    alignLabelWithHint: true,
                  ),
                  onChanged: (_) => setState(() {
                    _draftRevision++;
                    _result = null;
                    _saveMessage = null;
                    _dirty = true;
                  }),
                )
              else if (flow == null)
                const _MessageStrip(
                  text: '当前内容不是有效的 JSON object。切换到 JSON 修复；源文本不会被覆盖。',
                  isError: true,
                )
              else ...[
                _FlowOverview(
                  flow: flow,
                  onInputChanged: (index, {name, type}) =>
                      _editInput(flow, index, name: name, type: type),
                ),
                const SizedBox(height: 12),
                _FlowSequence(
                  body: body is List ? body : const [],
                  onLiteralChanged: (type, text) =>
                      _editLiteral(flow, type, text),
                ),
              ],
              const SizedBox(height: 14),
              Wrap(
                spacing: 10,
                runSpacing: 8,
                children: [
                  OutlinedButton.icon(
                    onPressed: _busy ? null : _checkAndSave,
                    icon: const Icon(Icons.fact_check_outlined),
                    label: const Text('校验并保存'),
                  ),
                  FilledButton.icon(
                    onPressed: () => _check(preview: true),
                    icon: const Icon(Icons.play_arrow),
                    label: const Text('受限预览'),
                  ),
                  FilledButton.tonalIcon(
                    onPressed: _busy ? null : _save,
                    icon: const Icon(Icons.save_outlined),
                    label: const Text('保存'),
                  ),
                ],
              ),
              if (_saveMessage != null) ...[
                const SizedBox(height: 10),
                Text(
                  _saveMessage!,
                  style: TextStyle(
                    color: _saveMessage!.startsWith('保存失败')
                        ? Colors.red.shade800
                        : _teal,
                  ),
                ),
              ],
              if (_result != null) ...[
                const SizedBox(height: 20),
                _CheckPanel(result: _result!),
              ],
              if (flow != null) ...[
                const SizedBox(height: 12),
                TextField(
                  key: const Key('flow-inputs'),
                  controller: _inputController,
                  minLines: 2,
                  maxLines: 5,
                  style: const TextStyle(fontFamily: 'monospace', fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: '输入（JSON object）',
                  ),
                  onChanged: (_) => setState(() {
                    _result = null;
                    _saveMessage = null;
                  }),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _FlowOverview extends StatelessWidget {
  const _FlowOverview({required this.flow, required this.onInputChanged});
  final Map<String, dynamic> flow;
  final void Function(int index, {String? name, String? type}) onInputChanged;

  @override
  Widget build(BuildContext context) {
    final inputs = flow['inputs'] is List ? flow['inputs'] as List : const [];
    final outputs = flow['outputs'] is List
        ? flow['outputs'] as List
        : const [];
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: Colors.white,
        border: Border.all(color: _line),
        borderRadius: BorderRadius.circular(14),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            flow['name']?.toString() ?? '未命名 Flow',
            style: Theme.of(context).textTheme.titleLarge,
          ),
          const SizedBox(height: 10),
          const Text('输入', style: TextStyle(fontWeight: FontWeight.w600)),
          const SizedBox(height: 6),
          if (inputs.isEmpty)
            const Text('无', style: TextStyle(color: Color(0xFF526368)))
          else
            for (var index = 0; index < inputs.length; index++)
              _InputDeclaration(
                index: index,
                raw: inputs[index],
                onChanged: onInputChanged,
              ),
          const SizedBox(height: 7),
          _PortLine(icon: Icons.output, title: '输出', values: outputs),
        ],
      ),
    );
  }
}

class _InputDeclaration extends StatelessWidget {
  const _InputDeclaration({
    required this.index,
    required this.raw,
    required this.onChanged,
  });

  final int index;
  final Object? raw;
  final void Function(int index, {String? name, String? type}) onChanged;

  @override
  Widget build(BuildContext context) {
    if (raw is! Map<String, dynamic>) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Text('未支持的输入声明：${raw.runtimeType}'),
      );
    }
    final input = raw as Map<String, dynamic>;
    final type = input['type'] is String ? input['type'] as String : 'string';
    const supportedTypes = [
      'string',
      'number',
      'integer',
      'boolean',
      'null',
      'any',
    ];
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(
        children: [
          TextFormField(
            key: Key('input-name-$index'),
            initialValue: input['name']?.toString() ?? '',
            decoration: const InputDecoration(labelText: '输入名称'),
            onChanged: (name) => onChanged(index, name: name),
          ),
          const SizedBox(height: 7),
          DropdownButtonFormField<String>(
            key: Key('input-type-$index'),
            initialValue: supportedTypes.contains(type) ? type : 'any',
            decoration: const InputDecoration(labelText: '输入类型'),
            items: supportedTypes
                .map(
                  (value) => DropdownMenuItem(value: value, child: Text(value)),
                )
                .toList(),
            onChanged: (next) {
              if (next != null) onChanged(index, type: next);
            },
          ),
        ],
      ),
    );
  }
}

class _PortLine extends StatelessWidget {
  const _PortLine({
    required this.icon,
    required this.title,
    required this.values,
  });
  final IconData icon;
  final String title;
  final List values;

  @override
  Widget build(BuildContext context) => Row(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      SizedBox(
        width: 72,
        child: Row(
          children: [
            Icon(icon, size: 17, color: _teal),
            const SizedBox(width: 5),
            Text(title, style: const TextStyle(fontWeight: FontWeight.w600)),
          ],
        ),
      ),
      const SizedBox(width: 8),
      Expanded(
        child: values.isEmpty
            ? const Text('无', style: TextStyle(color: Color(0xFF526368)))
            : Wrap(
                spacing: 6,
                runSpacing: 4,
                children: values.map((item) {
                  final map = item is Map ? item : const {};
                  return Chip(
                    label: Text(
                      '${map['name'] ?? '未知'}  ${map['type'] ?? '?'}',
                    ),
                    visualDensity: VisualDensity.compact,
                    padding: EdgeInsets.zero,
                  );
                }).toList(),
              ),
      ),
    ],
  );
}

class _FlowSequence extends StatelessWidget {
  const _FlowSequence({required this.body, required this.onLiteralChanged});
  final List body;
  final void Function(String type, String text) onLiteralChanged;

  @override
  Widget build(BuildContext context) {
    if (body.isEmpty) {
      return const _MessageStrip(text: '顺序链为空。当前移动端支持查看；暂无可执行步骤。');
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (var index = 0; index < body.length; index++) ...[
          _FlowNodeCard(
            index: index,
            raw: body[index],
            onLiteralChanged: onLiteralChanged,
          ),
          if (index < body.length - 1)
            const Padding(
              padding: EdgeInsets.only(left: 24),
              child: SizedBox(
                height: 20,
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: SizedBox(
                    height: 20,
                    child: VerticalDivider(width: 1, color: _teal),
                  ),
                ),
              ),
            ),
        ],
      ],
    );
  }
}

class _FlowNodeCard extends StatelessWidget {
  const _FlowNodeCard({
    required this.index,
    required this.raw,
    required this.onLiteralChanged,
  });
  final int index;
  final Object? raw;
  final void Function(String type, String text) onLiteralChanged;

  @override
  Widget build(BuildContext context) {
    final node = raw is Map<String, dynamic>
        ? raw as Map<String, dynamic>
        : null;
    final kind = node?['kind']?.toString() ?? '未知';
    final rawExpression = node?['value'];
    final editable =
        kind == 'return' &&
        rawExpression is Map<String, dynamic> &&
        rawExpression['kind'] == 'lit';
    final expression = rawExpression is Map<String, dynamic>
        ? rawExpression
        : null;
    final type = expression?['type']?.toString() ?? 'string';
    final supported =
        kind == 'return' && (editable || expression?['kind'] == 'var');
    final summary = kind == 'return'
        ? editable
              ? '返回一个 $type 字面值'
              : '返回 ${expression?['name'] ?? '表达式'}'
        : '此节点仅展示，不在移动端编辑或预览';
    final value = expression?['value'];
    return Container(
      padding: const EdgeInsets.fromLTRB(13, 11, 13, 13),
      decoration: BoxDecoration(
        color: supported ? Colors.white : const Color(0xFFF0F1ED),
        border: Border.all(color: supported ? const Color(0xFF9ABAB2) : _line),
        borderRadius: BorderRadius.circular(14),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 28,
                height: 28,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: supported
                      ? const Color(0xFFE1F0EC)
                      : const Color(0xFFE5E7E3),
                  shape: BoxShape.circle,
                ),
                child: Text(
                  '${index + 1}',
                  style: const TextStyle(
                    fontWeight: FontWeight.w700,
                    color: _ink,
                  ),
                ),
              ),
              const SizedBox(width: 9),
              Expanded(
                child: Text(
                  kind == 'return' ? '返回' : kind,
                  style: const TextStyle(
                    fontWeight: FontWeight.w700,
                    color: _ink,
                  ),
                ),
              ),
              if (!supported)
                const Icon(
                  Icons.lock_outline,
                  size: 18,
                  color: Color(0xFF687477),
                ),
              if (supported)
                const Icon(Icons.check_circle_outline, size: 18, color: _teal),
            ],
          ),
          const SizedBox(height: 8),
          Text(summary, style: const TextStyle(color: Color(0xFF526368))),
          if (editable) ...[
            const SizedBox(height: 12),
            DropdownButtonFormField<String>(
              key: Key('literal-type-$index'),
              initialValue:
                  const {
                    'string',
                    'number',
                    'integer',
                    'boolean',
                    'null',
                  }.contains(type)
                  ? type
                  : 'string',
              decoration: const InputDecoration(labelText: '字面值类型'),
              items: const ['string', 'number', 'integer', 'boolean', 'null']
                  .map(
                    (item) => DropdownMenuItem(value: item, child: Text(item)),
                  )
                  .toList(),
              onChanged: (next) {
                if (next != null) {
                  onLiteralChanged(next, value?.toString() ?? '');
                }
              },
            ),
            if (type == 'string' || type == 'number' || type == 'integer') ...[
              const SizedBox(height: 8),
              TextFormField(
                key: Key('literal-value-$index'),
                initialValue: value?.toString() ?? '',
                keyboardType: type == 'string'
                    ? TextInputType.text
                    : const TextInputType.numberWithOptions(
                        decimal: true,
                        signed: true,
                      ),
                decoration: const InputDecoration(labelText: '返回值'),
                onChanged: (text) => onLiteralChanged(type, text),
              ),
            ] else if (type == 'boolean') ...[
              const SizedBox(height: 8),
              SwitchListTile.adaptive(
                contentPadding: EdgeInsets.zero,
                title: const Text('返回 true'),
                value: value == true,
                onChanged: (next) => onLiteralChanged(type, next.toString()),
              ),
            ] else
              const Padding(
                padding: EdgeInsets.only(top: 8),
                child: Text(
                  '返回 null',
                  style: TextStyle(fontWeight: FontWeight.w600),
                ),
              ),
          ],
        ],
      ),
    );
  }
}

class _CheckPanel extends StatelessWidget {
  const _CheckPanel({required this.result});

  final FlowCheckResult result;

  @override
  Widget build(BuildContext context) {
    final valid = result.diagnostics.isEmpty;
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      decoration: BoxDecoration(
        border: Border.all(
          color: valid ? const Color(0xFF9ABAB2) : const Color(0xFFCF8B77),
        ),
        borderRadius: BorderRadius.circular(12),
        color: valid ? const Color(0xFFEAF2ED) : const Color(0xFFFFF0E8),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            valid ? '移动端受限检查通过' : '需要修正',
            style: const TextStyle(fontWeight: FontWeight.w700, color: _ink),
          ),
          if (result.previewOutputs != null) ...[
            const SizedBox(height: 8),
            const Text('预览输出', style: TextStyle(fontWeight: FontWeight.w600)),
            SelectableText(
              const JsonEncoder.withIndent('  ').convert(result.previewOutputs),
            ),
          ],
          ...result.diagnostics.map(
            (message) => Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                message,
                style: TextStyle(color: Colors.red.shade900),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _ProjectRow extends StatelessWidget {
  const _ProjectRow({
    required this.project,
    required this.onTap,
    required this.onExport,
  });

  final FlowProject project;
  final VoidCallback? onTap;
  final VoidCallback? onExport;

  @override
  Widget build(BuildContext context) {
    return ListTile(
      contentPadding: const EdgeInsets.symmetric(horizontal: 2, vertical: 2),
      leading: const Icon(Icons.account_tree_outlined, color: _teal),
      title: Text(
        project.name,
        style: const TextStyle(color: _ink, fontWeight: FontWeight.w600),
      ),
      subtitle: const Text('本机 Flow 草稿'),
      trailing: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          IconButton(
            tooltip: '导出 LGDF',
            onPressed: onExport,
            icon: const Icon(Icons.ios_share_outlined, color: _teal),
          ),
          const Icon(Icons.chevron_right, color: _teal),
        ],
      ),
      onTap: onTap,
    );
  }
}

class _SectionHeading extends StatelessWidget {
  const _SectionHeading({required this.title, required this.trailing});

  final String title;
  final String trailing;

  @override
  Widget build(BuildContext context) => Row(
    children: [
      Expanded(
        child: Text(
          title,
          style: const TextStyle(color: _ink, fontWeight: FontWeight.w700),
        ),
      ),
      Text(
        trailing,
        style: const TextStyle(fontSize: 12, color: Color(0xFF526368)),
      ),
    ],
  );
}

class _EmptyProjects extends StatelessWidget {
  const _EmptyProjects();

  @override
  Widget build(BuildContext context) => const Padding(
    padding: EdgeInsets.symmetric(vertical: 28),
    child: Column(
      children: [
        Icon(Icons.account_tree_outlined, size: 36, color: _teal),
        SizedBox(height: 10),
        Text(
          '还没有项目',
          style: TextStyle(fontWeight: FontWeight.w600, color: _ink),
        ),
        SizedBox(height: 4),
        Text('创建一个空白 Flow，或打开示例。', style: TextStyle(color: Color(0xFF526368))),
      ],
    ),
  );
}

class _MessageStrip extends StatelessWidget {
  const _MessageStrip({required this.text, this.isError = false});

  final String text;
  final bool isError;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.all(12),
    decoration: BoxDecoration(
      border: const Border(left: BorderSide(color: _teal, width: 3)),
      color: isError ? const Color(0xFFFFECE7) : const Color(0xFFEAF0EA),
    ),
    child: Text(text, style: const TextStyle(color: _ink, fontSize: 13)),
  );
}
