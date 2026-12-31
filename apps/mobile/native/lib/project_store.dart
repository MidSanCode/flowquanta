import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:path_provider/path_provider.dart';

import 'flow_document.dart';

/// One registered LGDF asset and its metadata mirror, retained as inert bytes.
/// The archive importer never executes or interprets non-Flow asset contents.
class LgdfResource {
  LgdfResource({
    required this.path,
    required List<int> bytes,
    required this.metadataJson,
  }) : bytes = Uint8List.fromList(bytes);

  final String path;
  final Uint8List bytes;
  final String metadataJson;

  Map<String, Object?> toJson() => {
    'path': path,
    'bytes': base64Encode(bytes),
    'metadataJson': metadataJson,
  };

  factory LgdfResource.fromJson(Map<String, dynamic> json) => LgdfResource(
    path: json['path'] as String,
    bytes: base64Decode(json['bytes'] as String),
    metadataJson: json['metadataJson'] as String,
  );
}

// Account for JSON escaping in the stored Flow and optional LGDF text files.
const _maxRecordBytes = 3 * 1024 * 1024;

/// Local project record. This first native slice persists a Flow JSON draft,
/// not a complete LGDF project archive.
class FlowProject {
  /// Creates a local draft, optionally preserving supported LGDF fields.
  const FlowProject({
    required this.id,
    required this.name,
    required this.flowJson,
    this.lgdfName,
    this.lgdfInfoJson,
    this.lgdfConfigJson,
    this.lgdfOverview,
    this.lgdfResources = const [],
    this.lgdfSelectedFlowPath,
  });

  /// Stable local identifier used for the draft's private storage filename.
  final String id;

  /// User-facing project name.
  final String name;

  /// Serialized Flow document edited by the native app.
  final String flowJson;

  /// Original portable LGDF identifier, preserved through local edits.
  final String? lgdfName;

  /// Original LGDF info fields retained when importing an archive.
  final String? lgdfInfoJson;

  /// Optional spec/config.json text preserved for archive round-trips.
  final String? lgdfConfigJson;

  /// Optional spec/overview.md text preserved for archive round-trips.
  final String? lgdfOverview;

  /// Registered archive assets retained byte-for-byte, except selected Flow.
  final List<LgdfResource> lgdfResources;

  /// Registered path mirrored by [flowJson], when loaded from LGDF.
  final String? lgdfSelectedFlowPath;

  /// Additional registered Flow documents available to a multi-Flow editor.
  List<LgdfResource> get lgdfFlowResources => lgdfResources
      .where(
        (resource) => RegExp(
          r'^assets/flow/[A-Za-z0-9_-]{1,96}\.flow\.json$',
        ).hasMatch(resource.path),
      )
      .toList(growable: false);

  /// Current selected Flow id, or null when the draft JSON is not an object.
  String? get currentFlowId {
    try {
      final decoded = jsonDecode(flowJson);
      return decoded is Map<String, dynamic> && decoded['id'] is String
          ? decoded['id'] as String
          : null;
    } on FormatException {
      return null;
    }
  }

  /// Returns a project with a registered Flow selected as the active document.
  FlowProject selectFlow(String resourcePath) {
    for (final resource in lgdfFlowResources) {
      if (resource.path == resourcePath) {
        return copyWith(
          flowJson: utf8.decode(resource.bytes, allowMalformed: false),
          lgdfSelectedFlowPath: resource.path,
        );
      }
    }
    throw const FormatException('所选资源不是已登记的 Flow。');
  }

  /// Creates a draft with the app's safe starter Flow.
  factory FlowProject.newDraft(String name) => FlowProject(
    id: 'flow_${DateTime.now().microsecondsSinceEpoch}',
    name: name,
    flowJson: starterFlowJson(),
  );

  /// Creates the built-in example draft with the safe starter Flow.
  factory FlowProject.newStarter() => FlowProject(
    id: 'todo_${DateTime.now().microsecondsSinceEpoch}',
    name: 'Echo task example',
    flowJson: starterFlowJson(),
  );

  /// Decodes a locally stored JSON record into a project draft.
  factory FlowProject.fromJson(Map<String, dynamic> json) => FlowProject(
    id: json['id'] as String,
    name: json['name'] as String,
    flowJson: json['flowJson'] as String,
    lgdfName: json['lgdfName'] as String?,
    lgdfInfoJson: json['lgdfInfoJson'] as String?,
    lgdfConfigJson: json['lgdfConfigJson'] as String?,
    lgdfOverview: json['lgdfOverview'] as String?,
    lgdfResources: (json['lgdfResources'] as List<dynamic>? ?? const [])
        .map((item) => LgdfResource.fromJson(item as Map<String, dynamic>))
        .toList(growable: false),
    lgdfSelectedFlowPath: json['lgdfSelectedFlowPath'] as String?,
  );

  /// Copies the draft while retaining its supported LGDF metadata fields.
  FlowProject copyWith({
    String? name,
    String? flowJson,
    List<LgdfResource>? lgdfResources,
    String? lgdfSelectedFlowPath,
  }) {
    final nextFlowJson = flowJson ?? this.flowJson;
    var nextResources = lgdfResources ?? this.lgdfResources;
    final selectedPath = lgdfSelectedFlowPath ?? this.lgdfSelectedFlowPath;
    if (flowJson != null && selectedPath != null) {
      nextResources = _replaceSelectedFlowResource(
        nextResources,
        selectedPath,
        nextFlowJson,
      );
    }
    return FlowProject(
      id: id,
      name: name ?? this.name,
      flowJson: nextFlowJson,
      lgdfName: lgdfName,
      lgdfInfoJson: lgdfInfoJson,
      lgdfConfigJson: lgdfConfigJson,
      lgdfOverview: lgdfOverview,
      lgdfResources: nextResources,
      lgdfSelectedFlowPath: lgdfSelectedFlowPath ?? this.lgdfSelectedFlowPath,
    );
  }

  /// Explicitly edits the current registered Flow and its mirrored bytes.
  FlowProject withSelectedFlowJson(String value) => copyWith(flowJson: value);

  /// Serializes the local draft and its supported optional LGDF text fields.
  Map<String, Object?> toJson() => {
    'id': id,
    'name': name,
    'flowJson': flowJson,
    if (lgdfName != null) 'lgdfName': lgdfName,
    if (lgdfInfoJson != null) 'lgdfInfoJson': lgdfInfoJson,
    if (lgdfConfigJson != null) 'lgdfConfigJson': lgdfConfigJson,
    if (lgdfOverview != null) 'lgdfOverview': lgdfOverview,
    if (lgdfResources.isNotEmpty)
      'lgdfResources': lgdfResources
          .map((resource) => resource.toJson())
          .toList(),
    if (lgdfSelectedFlowPath != null)
      'lgdfSelectedFlowPath': lgdfSelectedFlowPath,
  };
}

List<LgdfResource> _replaceSelectedFlowResource(
  List<LgdfResource> resources,
  String? selectedPath,
  String flowJson,
) {
  if (selectedPath == null) return resources;
  final bytes = Uint8List.fromList(utf8.encode(flowJson));
  return [
    for (final resource in resources)
      if (resource.path == selectedPath)
        LgdfResource(
          path: selectedPath,
          bytes: bytes,
          metadataJson: _updatedMetadata(
            resource.metadataJson,
            selectedPath,
            bytes,
          ),
        )
      else
        resource,
  ];
}

String _updatedMetadata(String source, String path, Uint8List bytes) {
  try {
    final decoded = jsonDecode(source);
    if (decoded is Map<String, dynamic>) {
      decoded['path'] = path;
      decoded['size'] = bytes.lengthInBytes;
      decoded['sha256'] = sha256.convert(bytes).toString();
      decoded['hash_algorithm'] = 'sha256';
      return jsonEncode(decoded);
    }
  } on FormatException {
    // Archive export will reject the malformed mirror; preserve it for repair.
  }
  return source;
}

/// Persistence boundary used by the app and its deterministic widget tests.
abstract interface class FlowProjectStore {
  /// Lists locally available drafts.
  Future<List<FlowProject>> list();

  /// Persists [project], rejecting drafts that exceed the local size limits.
  Future<void> save(FlowProject project);
}

/// App-private local JSON storage; no cloud or backup sync is implied.
class LocalFlowProjectStore implements FlowProjectStore {
  /// Uses the app support directory unless a test directory is supplied.
  LocalFlowProjectStore({Future<Directory> Function()? supportDirectory})
    : _supportDirectory = supportDirectory ?? getApplicationSupportDirectory;

  final Future<Directory> Function() _supportDirectory;

  Future<Directory> _directory() async {
    final root = await _supportDirectory();
    final directory = Directory(
      '${root.path}${Platform.pathSeparator}projects',
    );
    await directory.create(recursive: true);
    return directory;
  }

  String _filename(FlowProject project) {
    if (!RegExp(r'^[A-Za-z0-9_-]{1,96}$').hasMatch(project.id)) {
      throw const FormatException('项目 id 不符合本地文件名约束。');
    }
    return '${project.id}.json';
  }

  @override
  Future<List<FlowProject>> list() async {
    final directory = await _directory();
    final projects = <FlowProject>[];
    await for (final entity in directory.list(followLinks: false)) {
      if (entity is! File || !entity.path.endsWith('.json')) continue;
      try {
        if (await entity.length() > _maxRecordBytes) continue;
        final decoded = jsonDecode(await entity.readAsString());
        if (decoded is Map<String, dynamic>) {
          projects.add(FlowProject.fromJson(decoded));
        }
      } on FormatException {
        // A corrupt local draft is skipped; it is never interpreted as code.
      } on TypeError {
        // Malformed record shape is skipped and can be replaced by a new draft.
      }
    }
    projects.sort((left, right) => right.id.compareTo(left.id));
    return projects;
  }

  @override
  Future<void> save(FlowProject project) async {
    if (utf8.encode(project.flowJson).length > 128 * 1024) {
      throw const FormatException('草稿超过本机保存的 128 KiB 限制。');
    }
    final encoded = utf8.encode(jsonEncode(project.toJson()));
    if (encoded.length > _maxRecordBytes) {
      throw const FormatException('草稿及 LGDF 附件超过本机保存限制。');
    }
    final directory = await _directory();
    final target = File(
      '${directory.path}${Platform.pathSeparator}${_filename(project)}',
    );
    await target.writeAsBytes(encoded, flush: true);
  }
}

/// In-memory store for widget tests; not used by the released app.
class MemoryFlowProjectStore implements FlowProjectStore {
  final Map<String, FlowProject> _projects = {};

  @override
  Future<List<FlowProject>> list() async =>
      _projects.values.toList()
        ..sort((left, right) => right.id.compareTo(left.id));

  @override
  Future<void> save(FlowProject project) async =>
      _projects[project.id] = project;
}
