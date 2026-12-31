import 'dart:convert';

const _maxDocumentBytes = 64 * 1024;
const _maxJsonDepth = 64;

/// Returns whether JSON source exceeds the shared 64-level mobile depth cap.
bool exceedsMobileJsonDepth(String source) {
  var depth = 0;
  var quoted = false;
  var escaped = false;
  for (final unit in source.codeUnits) {
    if (quoted) {
      if (escaped) {
        escaped = false;
      } else if (unit == 0x5c) {
        escaped = true;
      } else if (unit == 0x22) {
        quoted = false;
      }
      continue;
    }
    if (unit == 0x22) {
      quoted = true;
    } else if (unit == 0x7b || unit == 0x5b) {
      depth++;
      if (depth > _maxJsonDepth) return true;
    } else if (unit == 0x7d || unit == 0x5d) {
      depth--;
    }
  }
  return false;
}

/// Result of the Android/iOS app's deliberately small, no-host Flow subset.
class FlowCheckResult {
  /// Creates a checker result with diagnostics and optional preview outputs.
  const FlowCheckResult({required this.diagnostics, this.previewOutputs});

  /// Human-readable validation failures; an empty list means the subset passed.
  final List<String> diagnostics;

  /// Evaluated return values when preview inputs were supplied and valid.
  final Map<String, Object?>? previewOutputs;

  /// Whether the document passed this app's restricted validation subset.
  bool get canPreview => diagnostics.isEmpty;
}

/// Validates a bounded Flow JSON subset and optionally evaluates a return node.
///
/// This is not the canonical TypeScript validator. It intentionally rejects
/// control flow and host effects rather than trying to approximate them.
FlowCheckResult checkFlowDocument(String source, {String? inputJson}) {
  if (utf8.encode(source).length > _maxDocumentBytes) {
    return const FlowCheckResult(diagnostics: ['Flow JSON 超过 64 KiB 限制。']);
  }
  if (exceedsMobileJsonDepth(source)) {
    return const FlowCheckResult(diagnostics: ['Flow JSON 嵌套超过 64 层限制。']);
  }

  Object? decoded;
  try {
    decoded = jsonDecode(source);
  } on FormatException catch (error) {
    return FlowCheckResult(diagnostics: ['JSON 格式错误：${error.message}']);
  }
  if (decoded is! Map<String, dynamic>) {
    return const FlowCheckResult(diagnostics: ['Flow 顶层必须是 JSON object。']);
  }

  final flow = decoded;
  final version = flow['ir_version'] ?? flow['irVersion'];
  if (version != 1) {
    return const FlowCheckResult(diagnostics: ['只支持 IR version 1。']);
  }
  final id = flow['id'];
  final name = flow['name'];
  if (id is! String || id.isEmpty) {
    return const FlowCheckResult(diagnostics: ['Flow id 必须是非空字符串。']);
  }
  if (name is! String || !RegExp(r'^[A-Za-z_][A-Za-z0-9_]*$').hasMatch(name)) {
    return const FlowCheckResult(diagnostics: ['Flow name 必须是标识符。']);
  }

  final rawInputs = flow['inputs'];
  final rawOutputs = flow['outputs'];
  final body = flow['body'];
  if (rawInputs is! List || rawOutputs is! List || body is! List) {
    return const FlowCheckResult(diagnostics: ['inputs、outputs 和 body 必须是数组。']);
  }
  if (body.length > 256) {
    return const FlowCheckResult(diagnostics: ['Flow 语句数量超过 256 限制。']);
  }

  final inputs = <String>{};
  final inputTypes = <String, String>{};
  for (final item in rawInputs) {
    if (item is! Map<String, dynamic> ||
        item['name'] is! String ||
        item['type'] is! String ||
        !_isSupportedType(item['type'] as String)) {
      return const FlowCheckResult(
        diagnostics: ['每个 input 都必须包含 name 和受支持的 type。'],
      );
    }
    if (!RegExp(r'^[A-Za-z_][A-Za-z0-9_]*$').hasMatch(item['name'] as String)) {
      return const FlowCheckResult(diagnostics: ['input 名称必须是标识符。']);
    }
    if (!inputs.add(item['name'] as String)) {
      return const FlowCheckResult(diagnostics: ['input 名称重复。']);
    }
    inputTypes[item['name'] as String] = item['type'] as String;
  }
  if (rawOutputs.length > 1) {
    return const FlowCheckResult(diagnostics: ['当前预览只支持零个或一个 output。']);
  }
  final output = rawOutputs.isEmpty ? null : rawOutputs.single;
  if (output != null &&
      (output is! Map<String, dynamic> ||
          output['name'] is! String ||
          output['type'] is! String ||
          !_isSupportedType(output['type'] as String))) {
    return const FlowCheckResult(diagnostics: ['output 必须包含 name 和受支持的 type。']);
  }
  final outputName = output == null
      ? null
      : (output as Map<String, dynamic>)['name'] as String;
  final outputType = output == null
      ? null
      : (output as Map<String, dynamic>)['type'] as String;
  if (outputName != null &&
      !RegExp(r'^[A-Za-z_][A-Za-z0-9_]*$').hasMatch(outputName)) {
    return const FlowCheckResult(diagnostics: ['output name 必须是标识符。']);
  }

  final nodeIds = <String>{};
  Map<String, dynamic>? returnNode;
  final nodes = <Map<String, dynamic>>[];
  for (final candidate in body) {
    if (candidate is! Map<String, dynamic>) {
      return const FlowCheckResult(diagnostics: ['body 中的语句必须是 JSON object。']);
    }
    final nodeId = candidate['id'];
    if (nodeId is! String || nodeId.isEmpty || !nodeIds.add(nodeId)) {
      return const FlowCheckResult(diagnostics: ['语句 id 必须非空且不能重复。']);
    }
    nodes.add(candidate);
  }

  for (var index = 0; index < nodes.length; index++) {
    final node = nodes[index];
    if (node['kind'] != 'return') {
      return FlowCheckResult(
        diagnostics: ['不支持 ${node['kind'] ?? '未知'} 语句；只允许 return，无宿主副作用。'],
      );
    }
    if (returnNode != null || index != body.length - 1) {
      return const FlowCheckResult(diagnostics: ['只支持最后一条语句为 return。']);
    }
    returnNode = node;
  }

  if (returnNode == null) {
    if (rawOutputs.isNotEmpty) {
      return const FlowCheckResult(
        diagnostics: ['声明 output 的 Flow 必须以 return 结束。'],
      );
    }
    return const FlowCheckResult(diagnostics: []);
  }
  final expression = returnNode['value'];
  Object? value;
  String valueType;
  if (expression is! Map<String, dynamic>) {
    return const FlowCheckResult(
      diagnostics: ['return.value 必须是 lit 或 var 表达式。'],
    );
  }
  switch (expression['kind']) {
    case 'lit':
      final literalType = expression['type'];
      if (literalType is! String ||
          !_isLiteralType(literalType) ||
          !_valueMatchesType(expression['value'], literalType)) {
        return const FlowCheckResult(
          diagnostics: ['lit 必须包含与 value 相符的受支持 type。'],
        );
      }
      valueType = literalType;
      value = expression['value'];
      break;
    case 'var':
      final variable = expression['name'];
      if (variable is! String || !inputs.contains(variable)) {
        return const FlowCheckResult(diagnostics: ['return 引用了未声明的 input。']);
      }
      valueType = inputTypes[variable]!;
      if (outputType != null && valueType != outputType) {
        return FlowCheckResult(
          diagnostics: ['return 表达式类型 $valueType 与 output 类型 $outputType 不符。'],
        );
      }
      if (inputJson == null) return const FlowCheckResult(diagnostics: []);
      if (utf8.encode(inputJson).length > _maxDocumentBytes) {
        return const FlowCheckResult(diagnostics: ['预览输入超过 64 KiB 限制。']);
      }
      if (exceedsMobileJsonDepth(inputJson)) {
        return const FlowCheckResult(diagnostics: ['预览输入嵌套超过 64 层限制。']);
      }
      Object? rawInput;
      try {
        rawInput = jsonDecode(inputJson);
      } on FormatException catch (error) {
        return FlowCheckResult(diagnostics: ['输入 JSON 格式错误：${error.message}']);
      }
      if (rawInput is! Map<String, dynamic>) {
        return const FlowCheckResult(diagnostics: ['输入必须是 JSON object。']);
      }
      if (!rawInput.containsKey(variable)) {
        return FlowCheckResult(diagnostics: ['缺少输入：$variable']);
      }
      value = rawInput[variable];
      if (!_valueMatchesType(value, valueType)) {
        return FlowCheckResult(
          diagnostics: ['输入 $variable 与声明的 $valueType 类型不符。'],
        );
      }
      break;
    default:
      return const FlowCheckResult(
        diagnostics: ['预览只支持 lit 与 var 表达式；不会执行任意代码。'],
      );
  }

  if (outputType != null && valueType != outputType) {
    return FlowCheckResult(
      diagnostics: ['return 表达式类型 $valueType 与 output 类型 $outputType 不符。'],
    );
  }

  if (inputJson == null) return const FlowCheckResult(diagnostics: []);
  final outputs = <String, Object?>{};
  if (rawOutputs.isNotEmpty) {
    outputs[outputName!] = value;
  }
  if (utf8.encode(jsonEncode(outputs)).length > 64 * 1024) {
    return const FlowCheckResult(diagnostics: ['预览输出超过 64 KiB 限制。']);
  }
  return FlowCheckResult(diagnostics: const [], previewOutputs: outputs);
}

bool _isSupportedType(String type) => const {
  'string',
  'number',
  'integer',
  'boolean',
  'null',
  'any',
}.contains(type);

bool _isLiteralType(String type) =>
    const {'string', 'number', 'integer', 'boolean', 'null'}.contains(type);

bool _valueMatchesType(Object? value, String type) => switch (type) {
  'any' => true,
  'string' => value is String,
  'number' => value is num,
  'integer' => value is int,
  'boolean' => value is bool,
  'null' => value == null,
  _ => false,
};

/// A small starter document using the same wire spelling as saved LGDF JSON.
String starterFlowJson() =>
    '${const JsonEncoder.withIndent('\t').convert({
      'ir_version': 1,
      'id': 'echo_task',
      'name': 'echoTask',
      'inputs': [
        {'name': 'task', 'type': 'string'},
      ],
      'outputs': [
        {'name': 'result', 'type': 'string'},
      ],
      'body': [
        {
          'id': 'return_task',
          'kind': 'return',
          'value': {'kind': 'var', 'name': 'task'},
        },
      ],
    })}\n';
