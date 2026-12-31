import 'dart:convert';
import 'dart:io' as io;
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:crypto/crypto.dart';
import 'package:flutter/services.dart';

import 'flow_document.dart';
import 'project_store.dart';

const _maxArchiveBytes = 8 * 1024 * 1024;
const _maxArchiveFiles = 16;
// info.json + registry.json + one asset and mirror per resource.
const _maxRegisteredResources = (_maxArchiveFiles - 2) ~/ 2;
const _maxArchiveFileBytes = 256 * 1024;
const _maxExpandedBytes = 1024 * 1024;
const _lgdfSlug = r'^[a-z0-9_-]+$';
const _flowSlug = r'^[A-Za-z0-9_-]{1,96}$';

/// A bounded file-picker port used by the shelf and deterministic widget tests.
abstract interface class LgdfArchivePort {
  /// Lets the user select one `.lgdf` or `.zip` archive and returns its bytes.
  Future<Uint8List?> openArchive();

  /// Lets the user choose a destination and writes a complete ZIP archive.
  /// Saves the archive and its checksum sidecar using a platform file picker.
  Future<bool> saveArchive(
    String suggestedName,
    Uint8List bytes, {
    required String sha256,
  });
}

/// Android Storage Access Framework adapter for LGDF archive exchange.
class PlatformLgdfArchivePort implements LgdfArchivePort {
  static const _channel = MethodChannel('dev.flowquanta/lgdf_archive');

  void _requirePlatformPicker() {
    if (!io.Platform.isAndroid && !io.Platform.isIOS) {
      throw UnsupportedError('LGDF 系统文件选择器目前仅在 Android/iOS 可用。');
    }
  }

  @override
  Future<Uint8List?> openArchive() async {
    _requirePlatformPicker();
    return _channel.invokeMethod<Uint8List>('openArchive');
  }

  @override
  Future<bool> saveArchive(
    String suggestedName,
    Uint8List bytes, {
    required String sha256,
  }) async {
    _requirePlatformPicker();
    return await _channel.invokeMethod<bool>('saveArchive', {
          'suggestedName': suggestedName,
          'bytes': bytes,
          'sha256': sha256,
        }) ??
        false;
  }
}

/// Computes the lowercase hexadecimal SHA-256 digest used by LGDF sidecars.
String lgdfArchiveSha256(Uint8List bytes) => sha256.convert(bytes).toString();

/// Exports a bounded LGDF archive containing safe-subset Flows and inert assets.
///
/// Preserves supported project metadata and optional spec text. [now] is an
/// injectable UTC timestamp source for deterministic callers and tests.
Uint8List exportLgdfFlowProject(FlowProject project, {DateTime? now}) {
  final parsed = _parseObject(project.flowJson, 'Flow JSON');
  final flowId = parsed['id'];
  if (flowId is! String || !RegExp(_flowSlug).hasMatch(flowId)) {
    throw const FormatException('Flow id 不能作为 LGDF 资源文件名。');
  }
  _validateCanonicalFlow(project.flowJson, flowId);
  final projectName = project.lgdfName ?? project.id;
  if (!RegExp(_lgdfSlug).hasMatch(projectName)) {
    throw const FormatException('LGDF 工程标识名不符合格式约束。');
  }
  if (project.name.trim().isEmpty || project.name.runes.length > 120) {
    throw const FormatException('工程显示名必须是 1 到 120 个字符。');
  }

  final timestamp =
      (now ?? DateTime.now()).toUtc().millisecondsSinceEpoch ~/ 1000;
  final assetPath =
      project.lgdfSelectedFlowPath ?? 'assets/flow/$flowId.flow.json';
  _checkRegisteredAssetPath(assetPath);
  if (!assetPath.startsWith('assets/flow/') ||
      !assetPath.endsWith('.flow.json') ||
      assetPath != 'assets/flow/$flowId.flow.json') {
    throw const FormatException('所选 Flow 路径必须位于 assets/flow。');
  }
  final flowText = _encode(_parseObject(project.flowJson, 'Flow JSON'));
  _checkEncodedEntrySize('Flow JSON', flowText);
  final flowBytes = Uint8List.fromList(utf8.encode(flowText));
  final info = project.lgdfInfoJson == null
      ? <String, dynamic>{}
      : _parseObject(project.lgdfInfoJson!, 'info.json');
  info['format'] = 'lgdf';
  info['min_sdk'] = 1;
  info['name'] = projectName;
  info['display_name'] = project.name;
  info['description'] = info['description'] ?? '';
  final createdTime = info['created_time'];
  final version = info['version'];
  if (createdTime != null && (createdTime is! int || createdTime < 0)) {
    throw const FormatException('原始 LGDF created_time 无效。');
  }
  if (version != null && (version is! int || version < 1)) {
    throw const FormatException('原始 LGDF version 无效。');
  }
  info['created_time'] = createdTime ?? timestamp;
  info['last_update_time'] = timestamp < (createdTime as int? ?? timestamp)
      ? createdTime
      : timestamp;
  info['version'] = version ?? 1;
  final infoText = _encode(info);
  _checkEncodedEntrySize('info.json', infoText);
  final archive = Archive()..addFile(ArchiveFile.string('info.json', infoText));
  final resources = <String, LgdfResource>{
    for (final resource in project.lgdfResources) resource.path: resource,
  };
  resources[assetPath] = LgdfResource(
    path: assetPath,
    bytes: flowBytes,
    metadataJson: _encode({
      'path': assetPath,
      'type': 'text',
      'mime': 'application/json',
      'size': flowBytes.length,
      'sha256': sha256.convert(flowBytes).toString(),
      'hash_algorithm': 'sha256',
      'created_time': timestamp,
      'last_update_time': timestamp,
      'encoding': 'utf-8',
      'extra': <String, Object?>{},
    }),
  );
  final registered = <String>[];
  for (final resource in resources.values) {
    _checkRegisteredAssetPath(resource.path);
    if (resource.bytes.lengthInBytes > _maxArchiveFileBytes) {
      throw FormatException('${resource.path} 超过单文件大小限制。');
    }
    final mirror = _metadataPath(resource.path);
    final flowMatch = RegExp(
      r'^assets/flow/([A-Za-z0-9_-]{1,96})\.flow\.json$',
    ).firstMatch(resource.path);
    if (flowMatch != null) {
      _validateCanonicalFlow(
        utf8.decode(resource.bytes, allowMalformed: false),
        flowMatch.group(1)!,
      );
    }
    _validateResourceMetadata(
      resource.path,
      resource.bytes,
      resource.metadataJson,
    );
    registered.add(resource.path);
    archive
      ..addFile(ArchiveFile.bytes(resource.path, resource.bytes))
      ..addFile(ArchiveFile.string(mirror, resource.metadataJson));
  }
  registered.sort();
  archive.addFile(
    ArchiveFile.string(
      'registry.json',
      _encode({
        'registered_files': registered,
        'asset_count': registered.length,
      }),
    ),
  );
  final config =
      project.lgdfConfigJson ??
      (project.lgdfName == null
          ? _encode({
              'targets': ['typescript'],
              'default_target': 'typescript',
              'entry_flow': flowId,
              'entry_mode': 'script',
              'comment_policy': 'user-first',
            })
          : null);
  if (config != null) {
    final configText = _encode(_parseObject(config, 'spec/config.json'));
    _checkEncodedEntrySize('spec/config.json', configText);
    archive.addFile(ArchiveFile.string('spec/config.json', configText));
  }
  final overview =
      project.lgdfOverview ??
      (project.lgdfName == null
          ? '# ${project.name}\n\n由 FlowQuanta Mobile 导出的单 Flow LGDF 项目。\n'
          : null);
  if (overview != null) {
    if (utf8.encode(overview).length > _maxArchiveFileBytes) {
      throw const FormatException('spec/overview.md 超过单文件大小限制。');
    }
    archive.addFile(ArchiveFile.string('spec/overview.md', overview));
  }
  if (archive.files.length > _maxArchiveFiles) {
    throw const FormatException('LGDF 包含过多文件。');
  }
  final expandedBytes = archive.files.fold<int>(
    0,
    (total, file) => total + file.size,
  );
  if (expandedBytes > _maxExpandedBytes) {
    throw const FormatException('LGDF 解压内容超过总大小限制。');
  }
  final bytes = ZipEncoder().encodeBytes(archive);
  if (bytes.lengthInBytes > _maxArchiveBytes) {
    throw const FormatException('导出的 LGDF ZIP 超过 8 MiB 限制。');
  }
  return bytes;
}

/// Imports a bounded multi-resource LGDF subset without extracting paths.
///
/// Every registered asset and mirror is retained; unknown resources and Flow
/// constructs outside the no-host preview subset are rejected. [now] supplies
/// the timestamp for the local draft ID.
FlowProject importLgdfFlowProject(Uint8List bytes, {DateTime? now}) {
  if (bytes.isEmpty || bytes.lengthInBytes > _maxArchiveBytes) {
    throw const FormatException('LGDF ZIP 必须在 1 byte 到 8 MiB 之间。');
  }
  final rawEntries = _decodeBoundedZip(bytes);
  final entries = <String, String>{};
  for (final entry in rawEntries.entries) {
    if (entry.key == 'info.json' ||
        entry.key == 'registry.json' ||
        entry.key.startsWith('metadata/') ||
        entry.key.startsWith('spec/')) {
      entries[entry.key] = utf8.decode(entry.value, allowMalformed: false);
    }
  }
  final info = _parseObject(_required(entries, 'info.json'), 'info.json');
  final registry = _parseObject(
    _required(entries, 'registry.json'),
    'registry.json',
  );
  if (info['format'] != 'lgdf' ||
      info['min_sdk'] is! int ||
      info['min_sdk'] != 1) {
    throw const FormatException('只支持 LGDF min_sdk 1。');
  }
  final name = info['name'];
  final displayName = info['display_name'] ?? name;
  if (name is! String || !RegExp(_lgdfSlug).hasMatch(name)) {
    throw const FormatException('LGDF 工程 name 非法。');
  }
  if (displayName is! String ||
      displayName.trim().isEmpty ||
      displayName.runes.length > 120) {
    throw const FormatException('LGDF display_name 无效。');
  }
  final version = info['version'];
  final createdTime = info['created_time'];
  final updatedTime = info['last_update_time'];
  if (version is! int ||
      version < 1 ||
      createdTime is! int ||
      updatedTime is! int ||
      createdTime < 0 ||
      updatedTime < 0 ||
      updatedTime < createdTime) {
    throw const FormatException('LGDF 工程版本或时间字段无效。');
  }

  final paths = registry['registered_files'];
  if (paths is! List ||
      paths.isEmpty ||
      paths.any((path) => path is! String) ||
      paths.length > _maxRegisteredResources) {
    throw FormatException(
      'LGDF registered_files 必须是 1 到 $_maxRegisteredResources 个安全资源路径。',
    );
  }
  if (registry['asset_count'] != null &&
      (registry['asset_count'] is! int ||
          registry['asset_count'] != paths.length)) {
    throw const FormatException('LGDF asset_count 与 registered_files 不符。');
  }
  final registeredPaths = paths.cast<String>();
  if (registeredPaths.toSet().length != registeredPaths.length) {
    throw const FormatException('registered_files 含重复路径。');
  }
  for (final path in registeredPaths) {
    _checkRegisteredAssetPath(path);
  }
  final flowPaths =
      registeredPaths
          .where(
            (path) => RegExp(
              r'^assets/flow/[A-Za-z0-9_-]{1,96}\.flow\.json$',
            ).hasMatch(path),
          )
          .toList()
        ..sort();
  if (flowPaths.isEmpty) throw const FormatException('LGDF 至少需要一个已登记 Flow。');
  final assetPath = flowPaths.first;
  final flowId = RegExp(
    r'^assets/flow/([A-Za-z0-9_-]{1,96})\.flow\.json$',
  ).firstMatch(assetPath)!.group(1)!;
  final metadataPath = _metadataPath(assetPath);
  final allowed = {
    'info.json',
    'registry.json',
    'spec/config.json',
    'spec/overview.md',
    ...registeredPaths,
    ...registeredPaths.map(_metadataPath),
  };
  if (rawEntries.keys.any((path) => !allowed.contains(path)) ||
      !rawEntries.containsKey(assetPath) ||
      !entries.containsKey(metadataPath)) {
    throw const FormatException('归档包含缺失或当前移动端不支持的 LGDF 文件；未导入任何内容。');
  }

  final assetBytes = rawEntries[assetPath];
  if (assetBytes == null) throw const FormatException('registry 指向缺失的資源。');
  final asset = utf8.decode(assetBytes, allowMalformed: false);
  _validateResourceMetadata(assetPath, assetBytes, entries[metadataPath]!);
  final flow = _parseObject(asset, 'Flow asset');
  if (flow['id'] != flowId) {
    throw const FormatException('Flow id 与 LGDF 资源路径不一致。');
  }
  final resources = <LgdfResource>[];
  for (final path in registeredPaths) {
    final resourceBytes = rawEntries[path];
    final mirrorPath = _metadataPath(path);
    final mirrorJson = entries[mirrorPath];
    if (resourceBytes == null || mirrorJson == null) {
      throw FormatException('缺少 $path 或 $mirrorPath。');
    }
    _validateResourceMetadata(path, resourceBytes, mirrorJson);
    final flowMatch = RegExp(
      r'^assets/flow/([A-Za-z0-9_-]{1,96})\.flow\.json$',
    ).firstMatch(path);
    if (flowMatch != null) {
      _validateCanonicalFlow(
        utf8.decode(resourceBytes, allowMalformed: false),
        flowMatch.group(1)!,
      );
    }
    resources.add(
      LgdfResource(path: path, bytes: resourceBytes, metadataJson: mirrorJson),
    );
  }
  final config = entries['spec/config.json'];
  if (config != null) {
    final parsed = _parseObject(config, 'spec/config.json');
    if (parsed['targets'] != null && parsed['targets'] is! List) {
      throw const FormatException('spec/config.json 的 targets 必须是数组。');
    }
  }
  final suffix = (now ?? DateTime.now()).toUtc().microsecondsSinceEpoch;
  final shortName = name.length <= 60 ? name : name.substring(0, 60);
  return FlowProject(
    id: 'lgdf_${shortName}_$suffix',
    name: displayName,
    flowJson: asset,
    lgdfName: name,
    lgdfInfoJson: _encode(info),
    lgdfConfigJson: config,
    lgdfOverview: entries['spec/overview.md'],
    lgdfResources: resources,
    lgdfSelectedFlowPath: assetPath,
  );
}

void _checkRegisteredAssetPath(String path) {
  if (!RegExp(r'^assets/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_.-]+)*$').hasMatch(path) ||
      path.split('/').any((part) => part == '.' || part == '..') ||
      path.length > 240) {
    throw FormatException('LGDF resource path is unsafe or unsupported: $path');
  }
}

String _metadataPath(String assetPath) =>
    'metadata/${assetPath.substring('assets/'.length)}.json';

Map<String, dynamic> _validateResourceMetadata(
  String path,
  Uint8List bytes,
  String metadataJson,
) {
  final metadata = _parseObject(metadataJson, _metadataPath(path));
  final created = metadata['created_time'];
  final updated = metadata['last_update_time'];
  final type = metadata['type'];
  const resourceTypes = {
    'image',
    'audio',
    'video',
    'model',
    'text',
    'binary',
    'other',
  };
  if (type == 'text') {
    try {
      utf8.decode(bytes, allowMalformed: false);
    } on FormatException {
      throw FormatException('Text resource $path is not valid UTF-8.');
    }
  }
  if (metadata['path'] != path ||
      metadata['size'] != bytes.lengthInBytes ||
      metadata['sha256'] != sha256.convert(bytes).toString() ||
      metadata['hash_algorithm'] != 'sha256' ||
      type is! String ||
      !resourceTypes.contains(type) ||
      metadata['mime'] is! String ||
      !RegExp(
        r'^[a-z0-9.+-]+/[a-z0-9.+-]+$',
      ).hasMatch(metadata['mime'] as String) ||
      (path.startsWith('assets/flow/') &&
          (metadata['type'] != 'text' ||
              metadata['mime'] != 'application/json' ||
              metadata['encoding'] != 'utf-8')) ||
      (type == 'text' && metadata['encoding'] != 'utf-8') ||
      (metadata.containsKey('extra') &&
          metadata['extra'] is! Map<String, dynamic>) ||
      created is! int ||
      updated is! int ||
      created < 0 ||
      updated < created) {
    throw FormatException('资源 $path 的 metadata 镜像或 SHA-256 校验失败。');
  }
  return metadata;
}

void _validateCanonicalFlow(String source, String expectedId) {
  if (utf8.encode(source).length > 64 * 1024 ||
      exceedsMobileJsonDepth(source)) {
    throw const FormatException('Flow JSON 超过移动端 64 KiB/64 层保留上限。');
  }
  final flow = _parseObject(source, 'Flow JSON');
  final version = flow['ir_version'] ?? flow['irVersion'];
  if (version != 1 || flow['id'] != expectedId) {
    throw const FormatException('Flow 必须为 IR version 1，且 id 与资源路径一致。');
  }
  for (final field in ['inputs', 'outputs']) {
    final declarations = flow[field];
    if (declarations is! List) continue; // checkFlowDocument reports the shape.
    for (final declaration in declarations) {
      if (declaration is Map<String, dynamic> &&
          declaration.containsKey('default')) {
        throw const FormatException(
          '移动端安全子集不接受 input/output default expression。',
        );
      }
    }
  }
  final safeSubset = checkFlowDocument(source);
  if (!safeSubset.canPreview) {
    throw FormatException(
      'Flow 不符合移动端受限 no-host 子集：${safeSubset.diagnostics.join('；')}',
    );
  }
}

String _encode(Object? value) =>
    '${const JsonEncoder.withIndent('\t').convert(_toSnakeCaseKeys(value))}\n';

Object? _toSnakeCaseKeys(Object? value) {
  if (value is List) return value.map(_toSnakeCaseKeys).toList();
  if (value is Map<String, dynamic>) {
    final result = <String, dynamic>{};
    for (final entry in value.entries) {
      final snake = entry.key
          .replaceAllMapped(
            RegExp(r'([A-Z]+)([A-Z][a-z])'),
            (match) => '${match[1]}_${match[2]}',
          )
          .replaceAllMapped(
            RegExp(r'([a-z0-9])([A-Z])'),
            (match) => '${match[1]}_${match[2]}',
          )
          .toLowerCase();
      if (result.containsKey(snake)) {
        throw FormatException(
          'JSON key collision after snake_case conversion: $snake',
        );
      }
      result[snake] = _toSnakeCaseKeys(entry.value);
    }
    return result;
  }
  return value;
}

void _checkEncodedEntrySize(String label, String text) {
  if (utf8.encode(text).length > _maxArchiveFileBytes) {
    throw FormatException('$label 超过单文件大小限制。');
  }
}

String _required(Map<String, String> entries, String path) {
  final value = entries[path];
  if (value == null) throw FormatException('LGDF 缺少 $path。');
  return value;
}

Map<String, dynamic> _parseObject(String text, String label) {
  if (utf8.encode(text).length > _maxArchiveFileBytes) {
    throw FormatException('$label 超过单文件大小限制。');
  }
  if (exceedsMobileJsonDepth(text)) {
    throw FormatException('$label 的 JSON 嵌套过深。');
  }
  final value = jsonDecode(text);
  if (value is! Map<String, dynamic>) {
    throw FormatException('$label 必须是 JSON object。');
  }
  return value;
}

Map<String, Uint8List> _decodeBoundedZip(Uint8List bytes) {
  final data = ByteData.sublistView(bytes);
  int u16(int offset) => data.getUint16(offset, Endian.little);
  int u32(int offset) => data.getUint32(offset, Endian.little);

  final eocd = _findEndOfDirectory(bytes, u32);
  final count = u16(eocd + 10);
  final centralSize = u32(eocd + 12);
  final centralOffset = u32(eocd + 16);
  if (count == 0 ||
      count > _maxArchiveFiles ||
      u16(eocd + 4) != 0 ||
      u16(eocd + 6) != 0 ||
      u16(eocd + 8) != count ||
      centralOffset + centralSize != eocd) {
    throw const FormatException('ZIP central directory 不受支持或超出边界。');
  }

  final descriptors = <_ZipEntry>[];
  final names = <String>{};
  var cursor = centralOffset;
  var totalSize = 0;
  for (var index = 0; index < count; index++) {
    if (cursor + 46 > eocd || u32(cursor) != 0x02014b50) {
      throw const FormatException('ZIP central directory 条目损坏。');
    }
    final madeBy = u16(cursor + 4);
    final flags = u16(cursor + 8);
    final method = u16(cursor + 10);
    final compressedSize = u32(cursor + 20);
    final expandedSize = u32(cursor + 24);
    final nameLength = u16(cursor + 28);
    final extraLength = u16(cursor + 30);
    final commentLength = u16(cursor + 32);
    final disk = u16(cursor + 34);
    final externalAttributes = u32(cursor + 38);
    final localOffset = u32(cursor + 42);
    final recordEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > eocd ||
        nameLength == 0 ||
        expandedSize > _maxArchiveFileBytes ||
        compressedSize == 0xffffffff ||
        expandedSize == 0xffffffff ||
        localOffset == 0xffffffff ||
        disk != 0 ||
        (flags & 1) != 0 ||
        (method != 0 && method != 8)) {
      throw const FormatException('ZIP 条目加密、过大或使用不受支持的编码。');
    }
    final nameBytes = bytes.sublist(cursor + 46, cursor + 46 + nameLength);
    final path = (flags & 0x800) != 0
        ? utf8.decode(nameBytes, allowMalformed: false)
        : ascii.decode(nameBytes);
    _checkArchivePath(path);
    if (!names.add(path)) throw FormatException('ZIP 中存在重复文件：$path');
    final unixType = (madeBy >> 8) == 3
        ? ((externalAttributes >> 16) & 0xf000)
        : 0;
    if ((unixType != 0 && unixType != 0x8000) || path.endsWith('/')) {
      throw const FormatException('ZIP 不允许符号链接或目录条目。');
    }
    totalSize += expandedSize;
    if (totalSize > _maxExpandedBytes) {
      throw const FormatException('LGDF ZIP 解压后超过 1 MiB 限制。');
    }
    descriptors.add(
      _ZipEntry(
        path: path,
        flags: flags,
        method: method,
        crc32: u32(cursor + 16),
        compressedSize: compressedSize,
        expandedSize: expandedSize,
        localOffset: localOffset,
      ),
    );
    cursor = recordEnd;
  }
  if (cursor != eocd) {
    throw const FormatException('ZIP central directory 长度不一致。');
  }

  final spans = <(int, int)>[];
  for (final entry in descriptors) {
    final local = entry.localOffset;
    if (local + 30 > centralOffset || u32(local) != 0x04034b50) {
      throw const FormatException('ZIP local header 无效。');
    }
    final localFlags = u16(local + 6);
    final localMethod = u16(local + 8);
    final localCrc32 = u32(local + 14);
    final localCompressedSize = u32(local + 18);
    final localExpandedSize = u32(local + 22);
    final localNameLength = u16(local + 26);
    final localExtraLength = u16(local + 28);
    final nameEnd = local + 30 + localNameLength;
    final contentStart = nameEnd + localExtraLength;
    final contentEnd = contentStart + entry.compressedSize;
    if (contentStart > centralOffset ||
        contentEnd > centralOffset ||
        localFlags != entry.flags ||
        localMethod != entry.method ||
        ((entry.flags & 8) == 0 &&
            (localCrc32 != entry.crc32 ||
                localCompressedSize != entry.compressedSize ||
                localExpandedSize != entry.expandedSize)) ||
        localNameLength != entry.path.length ||
        ascii.decode(bytes.sublist(local + 30, nameEnd)) != entry.path) {
      throw const FormatException('ZIP local header 与 central directory 不匹配。');
    }
    spans.add((local, contentEnd));
    entry.contentStart = contentStart;
  }
  spans.sort((left, right) => left.$1.compareTo(right.$1));
  for (var index = 1; index < spans.length; index++) {
    if (spans[index].$1 < spans[index - 1].$2) {
      throw const FormatException('ZIP 文件数据区相互重叠。');
    }
  }

  final result = <String, Uint8List>{};
  for (final entry in descriptors) {
    final compressed = bytes.sublist(
      entry.contentStart,
      entry.contentStart + entry.compressedSize,
    );
    final decoded = entry.method == 0
        ? Uint8List.fromList(compressed)
        : _inflateBounded(compressed, entry.expandedSize);
    if (decoded.lengthInBytes != entry.expandedSize ||
        _crc32(decoded) != entry.crc32) {
      throw FormatException('ZIP 文件 ${entry.path} 的长度或 CRC32 无效。');
    }
    result[entry.path] = decoded;
  }
  return result;
}

int _findEndOfDirectory(Uint8List bytes, int Function(int) readU32) {
  final start = bytes.lengthInBytes > 65557 ? bytes.lengthInBytes - 65557 : 0;
  for (var offset = bytes.lengthInBytes - 22; offset >= start; offset--) {
    if (readU32(offset) == 0x06054b50) {
      final commentLength = ByteData.sublistView(
        bytes,
      ).getUint16(offset + 20, Endian.little);
      if (offset + 22 + commentLength == bytes.lengthInBytes) return offset;
    }
  }
  throw const FormatException('不是有效的单段 ZIP 文件。');
}

void _checkArchivePath(String path) {
  if (path.isEmpty ||
      path.startsWith('/') ||
      path.contains('\\') ||
      path.contains(':') ||
      path
          .split('/')
          .any(
            (segment) => segment.isEmpty || segment == '.' || segment == '..',
          )) {
    throw const FormatException('ZIP 包含不安全的相对路径。');
  }
  if (!RegExp(r'^[\x20-\x7e]+$').hasMatch(path)) {
    throw const FormatException('LGDF subset 文件路径只接受 ASCII 字符。');
  }
}

Uint8List _inflateBounded(Uint8List compressed, int limit) {
  final output = _BoundedInflateSink(limit);
  final decoder = io.ZLibDecoder(raw: true).startChunkedConversion(output);
  // Feed limited input chunks so the native decoder cannot buffer the entire
  // expanded entry before the output limit is checked.
  for (var start = 0; start < compressed.length; start += 1024) {
    final end = (start + 1024).clamp(0, compressed.length);
    decoder.add(Uint8List.sublistView(compressed, start, end));
  }
  decoder.close();
  return output.bytes.takeBytes();
}

int _crc32(List<int> bytes) {
  var crc = 0xffffffff;
  for (final byte in bytes) {
    crc ^= byte;
    for (var bit = 0; bit < 8; bit++) {
      crc = (crc & 1) == 1 ? (crc >> 1) ^ 0xedb88320 : crc >> 1;
    }
  }
  return (crc ^ 0xffffffff) & 0xffffffff;
}

class _ZipEntry {
  _ZipEntry({
    required this.path,
    required this.flags,
    required this.method,
    required this.crc32,
    required this.compressedSize,
    required this.expandedSize,
    required this.localOffset,
  });

  final String path;
  final int flags;
  final int method;
  final int crc32;
  final int compressedSize;
  final int expandedSize;
  final int localOffset;
  int contentStart = 0;
}

class _BoundedInflateSink implements Sink<List<int>> {
  _BoundedInflateSink(this.limit);

  final int limit;
  final bytes = BytesBuilder();

  @override
  void add(List<int> chunk) {
    if (bytes.length + chunk.length > limit) {
      throw const FormatException('ZIP 解压内容超过声明大小。');
    }
    bytes.add(chunk);
  }

  @override
  void close() {}
}
