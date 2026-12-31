# FlowQuanta IR 规格

> 版本：IR v1（实现阶段 M1）
> 本文描述 `@flowquanta/ir` 的当前 schema 与基础静态语义。IR 是项目逻辑的唯一真相源；编辑器画布、Profile 和生成代码都只是 IR 的视图或派生产物。

## 页面 IR v1

`PageDocSchema` 和 `validatePage(page, flows, routes)` 与 Flow IR 同包。页面由 `id`、`irVersion: 1`、`title`、`route`、`layout`、`components`、`dataBindings`、`actions` 组成。子组件只在布局容器或表单中嵌套。绑定引用 ID，动作使用字段数组而非动态 JSON 键，避免改变 Flow 参数名。见[页面生成指南](PAGES.md)。

## 1. 顶层 FlowDoc

```json
{
	"irVersion": 1,
	"id": "flow_list_todos",
	"name": "listTodos",
	"description": "返回待办事项",
	"inputs": [],
	"outputs": [{ "name": "todos", "type": { "kind": "list", "item": "string" } }],
	"body": [{ "id": "n_return", "kind": "return", "value": { "kind": "list", "items": [] } }]
}
```

`id` 与节点 ID 是稳定标识，不随视觉位置改变。`name` 为语言无关标识符，使用 ASCII 标识符形式。`inputs`、`outputs` 是 `{name,type,optional?,default?}` 声明。`body` 是按顺序执行的 Statement 数组。

### 类型

原语：`string | number | integer | boolean | null | any`。复合类型以结构表示：`{kind:"list",item:TypeRef}`、`{kind:"map",value:TypeRef}`、`{kind:"record",modelId:string}`。`number` 为 IEEE-754 double；`integer` 表示无小数整数，目标语言溢出范围另由 Profile 声明；`any` 是显式逃生舱。

## 2. 表达式 AST

表达式以 JSON AST 保存，不保存目标语言表达式文本。支持：

- `lit`：`{kind:"lit",type:"string|number|integer|boolean|null",value}`。
- `var`：`{kind:"var",name}`；`field`：`{kind:"field",object,name}`；`index`：`{kind:"index",object,index}`。
- `binop`：`+ - * / % == != < <= > >= and or ??`；`unop`：`not | -`；`ternary`：`cond/then/otherwise`。
- `call`：`fn + args`；调用仅限内置函数、签名已声明的 helper 或子流程。`list`、`map`、受限制用途的 `lambda`。

### 已登记内置函数（M1 最小集）

`str.contains`, `str.length`, `list.length`, `math.round`, `math.abs`, `json.parse`, `safeGet`, `idiv`。Profile 必须为每个函数提供映射；M1 只建立名称表，不代表 emitter 已实现。

## 3. 语句与结构化作用域

所有节点至少有 `id`、`kind`，并可有 `label`。容器通过内嵌数组表达子作用域，不用跨槽连线：

- `if {cond,then[],else[]}`；`switch {value,cases:[{match,body[]}],default[]}`。
- `foreach {item,index?,collection,body[]}`；`while/doWhile {cond,body[]}`。
- `try {body[],catch?:{errorVar,body[]},finally[]}`。
- 简单节点：`let {name,type?,init}`、`assign {target,value}`、`exprStmt {expr}`、`return {value?}`、`break`、`continue`、`throw {value}`、`subflowCall {flowId,args,assignTo?}`。
- 集成节点：`http {method,url,headers?,body?,timeoutMs?,assignTo?}`、`file {op,path,encoding?,content?,assignTo?}`、`db {connection,query,params?,assignTo?}`、`ai {prompt,model?,schema?,assignTo?}`。
- 扩展：`nl {intent,inputTypes,outputType,constraints[],examples[],generated?,locked?,skills?}`、`custom {language,code,inputs,outputs}`、`note {text}`。

M1 schema 接受全部节点形式；解释执行、Profile emitter 由后续里程碑提供。

## 4. 注释元数据与生成策略

Flow 与节点可携带 `comment`（用户注释）、`autoComment`（AI 生成/回写注释）、`commentLocked`（用户锁定）；表达式也可保留这三类注释元数据。`commentPolicy` 可为 `user-first`（默认）、`off`、`user-only`。M1 只定义 IR 字段和配置值；具体注释生成在 M5。

规则：用户注释不被 AI 覆盖；自动注释写 `autoComment`。`off` 禁止 AI 补注释；`user-only` 只发射 `comment`。锁定注释不可由自动流程重写。

## 5. 基础校验及诊断码

`validateFlow(flow, options?)` 返回 `{severity,nodeId?,code,message}[]`。当前检查包括 schema、重复节点 ID、未声明变量、同一词法作用域变量遮蔽、循环外 break/continue、缺少全路径 return、终止语句后不可达警告和未知子流程引用（传入 flows 时）。

| code                                          | severity | 规则                                                             |
| --------------------------------------------- | -------- | ---------------------------------------------------------------- |
| `IR_SCHEMA`                                   | error    | 文档/表达式/节点不符合 schema                                    |
| `DUPLICATE_NODE_ID`                           | error    | 节点 ID 在全 Flow 重复                                           |
| `UNDECLARED_VARIABLE`                         | error    | 读取未声明的变量                                                 |
| `TYPE_MISMATCH`                               | error    | 可推断的 return、let 初始化、赋值或控制条件类型不匹配            |
| `UNSUPPORTED_BUILTIN`                         | error    | 提供 `supportedBuiltins` 时，目标 Profile 未实现被调用的内置函数 |
| `DUPLICATE_VARIABLE`                          | error    | 输入/输出声明名称重复                                            |
| `VARIABLE_SHADOWING`                          | error    | 同一/外层词法绑定被重复声明                                      |
| `BREAK_OUTSIDE_LOOP`, `CONTINUE_OUTSIDE_LOOP` | error    | 循环外控制语句                                                   |
| `MISSING_RETURN`                              | error    | 有输出声明但当前检查无法证明每条路径返回                         |
| `UNREACHABLE`                                 | warning  | 无条件终止节点后的语句                                           |
| `NL_TYPES_REQUIRED`                           | error    | NL 节点缺类型（schema 已要求，保留诊断码供未来迁移/输入兼容）    |
| `UNKNOWN_SUBFLOW`                             | error    | 已提供 Flow 集合时找不到被调用子流程                             |
| `SUBFLOW_CYCLE`                               | error    | 提供 Flow 集合时检测到子流程调用环                               |

> IR 校验器负责结构、作用域、返回路径、基础类型与子流程引用/调用环检查；它不替代后续完整类型推断和 Profile 能力校验。

## 6. 运行语义约定（供解释器/Profile 实现）

1. 数字 `number` 使用 IEEE-754 double；`integer` 溢出由 Profile 报告差异或编译诊断。
2. 字符串比较基于 Unicode 码点序；`==` 为值比较（复合值深比较），不提供引用相等操作符。
3. 访问 null 的字段/下标在运行时错误；可用 `safeGet` 明确安全访问。
4. `/` 恒为浮点除法；整数除法通过 `idiv`，两个参数必须是整数，向零截断；零除数报运行时错误。
5. 列表按索引顺序遍历；map 按插入顺序遍历，Profile 需模拟或发出差异警告。
6. 词法作用域：容器内 `let` 不泄漏；内层可读取外层值；变量遮蔽禁止。
7. 返回路径检查在条件两支、switch default 与 try/catch 等容器中递归；无限循环不作为静态 return 证明。
8. `null` 是显式值；optional 输入未给值时若无 default 则读取为 null（具体接口层约束由执行器实施）。

M3 参考解释器已在 `packages/runtime` 实现上述表达式和核心控制流。运行 trace 以 `nodeId/status/varsSnapshot/output` 标识每步；`maxSteps`、`timeoutMs` 与子流程递归限制提供 fail-closed 保护。HTTP、file、DB、AI、NL 副作用只能经 host adapter 注入，不由解释器直接访问网络、文件系统或模型服务。

### 项目运行用例

运行用例保存在 LGDF 描述层 `spec/tests/<id>.json`，其键名遵循 snake_case：

```json
{
	"flow_id": "flow_list_todos",
	"cases": [
		{
			"name": "default todo listing",
			"inputs": {},
			"expected_outputs": { "todos": ["plan M1"] }
		}
	]
}
```

`parseTestCaseDocument` 将文件对象变成解释器 API 的 camelCase 形状；`runTestCases` 按同一 Flow 顺序执行用例并报告实际输出，供 M4/M7 复用。

## 7. 稳定序列化与迁移

`stableStringify` 对对象键按 Unicode 字典序排列，保留数组顺序且不添加无意义空白，供 hash/cache 输入使用。M1 `migrateFlow` 只解析当前 v1 schema；未来版本需按 `irVersion` 执行明确迁移，不得静默丢弃未知字段。

## 8. LGDF 项目持久化

Flow JSON 是 `assets/flow/<flow-id>.flow.json` 文本资源，需登记 `registry.json`，并有 `metadata/flow/<flow-id>.flow.json.json` 镜像。工程内所有 JSON（包括嵌套对象键）使用 UTF-8、Tab 缩进和 snake_case；TypeScript IR API 继续使用 camelCase，由 `@flowquanta/lgdf` 的 `serializeLgdfJson` / `parseLgdfJson` 在读写边界递归转换键名，字符串值不改写。前端 Tauri 写入经同包的 `browser` 适配器。应用通过 `@flowquanta/lgdf` load/save/register/validate/export/import，不直接裸写工程资源。缓存进 `work/`，代码产物进 `dist/`，两者不打包。

## 附录 A：SKILL.md frontmatter 约定

```yaml
---
name: python-fastapi
description: FastAPI 服务生成约定
version: 1.0.0
applies_to: [python]
tags: [http, api]
priority: 50
max_tokens: 4000
---
```

正文为 Markdown 指导文本。可选 `references/` 与 `templates/` 不默认整篇注入。项目级 skill 位于 `spec/skills/<skill-id>/`，全局 skill 位于应用数据目录。Skill 是提示材料，不是可执行代码；任何 skill 脚本均不得执行。M5 的 `@flowquanta/skills` 校验 frontmatter、项目覆盖全局同名项、按语言/tag/优先级选择、预算裁剪及有限的明确文本引用，并以 SHA-256 追踪内容；导入需先审阅与确认。

自然语言节点可存 `generated.language/status/cacheKey/skillsUsed`。只有与当前 target 匹配且 `status: "verified"` 的实现会由确定性 Profile 替换 host NL 调用。调用输入只从 `inputTypes` 指定的变量绑定；`assignTo` 存放结果。节点、测试、目标语言、模型/版本或技能 fingerprint 变化都会改变缓存键。界面必须在用户采纳前展示实现、测试、假设和验证诊断。
