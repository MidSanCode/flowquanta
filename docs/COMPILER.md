# FlowQuanta 编译与验收（M4–M13）

在桌面端打开 `examples/todo-api`，选中返回节点，切换到「生成代码」。顶部目标菜单切换 TypeScript、Python、Go、Java 21、C#/.NET 8、Rust 1.85、PHP 8.3、Dart 3。左侧选择文件，点击有节点映射的代码行可切换检查器；返回流程画布保留选择。预览从内存中的 IR 重新生成，不会执行任何代码。Flutter UI 工程由页面编辑器平台选择器导出，见 [Flutter 客户端](FLUTTER.md)。

「导出代码」写入 `dist/<target>/`，覆盖同名文件，不清空其他文件。不同入口模式的旧产物可能保留。「打包 LGDF」读取磁盘上的工程，请先保存。打包仅包含工程信息、登记表、资源、镜像元数据及 `spec/`；校验资源后写入 `dist/<name>.lgdf` 和同名 `.sha256`，不包含 `dist/`、`work/` 或 API Key 配置。

## 编译接口

```ts
import { compileProject, locateNode, nodeAtLine } from '@flowquanta/compiler';
const { files, diagnostics } = compileProject(
	{
		flows: [flow],
		entryFlow: flow.id,
		entryMode: 'script',
		commentPolicy: 'user-first',
		models: [{ id: 'todo', fields: { title: 'string', done: 'boolean' } }],
	},
	'typescript',
);
const hit = locateNode(files, flow.id, 'n_return_todos');
if (hit) console.log(nodeAtLine(hit.file, hit.range.startLine));
```

入口、模式、策略分别对应 LGDF `spec/config.json` 的 `entry_flow`、`entry_mode`、`comment_policy`。入口默认取第一个 Flow，模式默认 `script`。模型由 `assets/models/*.json` 的 `id` 和 `fields` 提供。`record` 对应 TypeScript interface、Python dataclass、Go struct、Java record 和 C# record。输入输出通过 JSON 对象传递，字段保留 IR 名称；动态变量以字典保存，函数名和模型名按语言规范转换。

每个节点的源位置包含 `flowId`、`nodeId` 和从 1 起计的闭区间 `startLine`/`endLine`。同一行属于多个嵌套块时选最内层。`# @node …` 或 `// @node …` 始终保留。`user-first` 优先发射非空用户注释，否则读取已有的 `autoComment`；`user-only` 只发射用户注释，`off` 关闭两类注释。说明节点本身仍保留。编译器不修改注释或锁定状态，AI 补全留给 M5。

## 运行已审阅的导出工程

脚本从标准输入读取 JSON；CLI 模式也接受首个位置参数中的 JSON。成功时标准输出是具名输出对象。示例输入 `{}` 返回 `{"todos":["plan M1"]}`。HTTP 模式使用 `POST /run`，传入同样的 JSON 对象。

| 目标         | 检查                                                             | 脚本或 CLI                                                     | HTTP（本地 8000 端口）                                                        |
| ------------ | ---------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| TypeScript   | `npm install` 后 `npm run check`                                 | `npm start`（tsx），或 `npm run build` 后 `node build/main.js` | `npm start`                                                                   |
| Python 3.10+ | `python -m compileall .`；如另有 pytest 用例，`python -m pytest` | `python main.py`                                               | 安装 `pyproject.toml` 声明的 FastAPI、uvicorn 后 `python -m uvicorn main:app` |
| Go 1.22+     | `go build ./...`、`go test ./...`                                | `go run .`                                                     | `go run .`                                                                    |
| Java 21      | `javac Main.java`                                                | `javac Main.java && java Main`                                 | JDK `HttpServer` 零依赖模板，运行 `java Main`                                 |
| C# / .NET 8  | `dotnet build -c Release`                                        | `dotnet run --project GeneratedFlow.csproj`                    | ASP.NET Core Minimal API 模板                                                 |
| Rust 1.85    | `cargo build --offline --release`                                | `cargo run --offline --quiet --release`                        | 本地 HTTP 模板；Cargo 不联网                                                  |
| PHP 8.3      | `php -l main.php`                                                | `php main.php`                                                 | `php -S 127.0.0.1:8000 main.php`                                              |
| Dart 3       | `dart analyze`                                                   | `dart run main.dart`                                           | `dart run main.dart`                                                          |

HTTP、文件、数据库和 AI 节点被发射为同步 `host(kind, request)` 回调。NL 节点仅在 `generated.status` 为 `verified` 且语言匹配时嵌入 helper，否则回退为 host 调用。默认入口没有外部访问适配器，集成时需传入自己的 host。桌面端打开项目时将已验证标记降级为待复验；直接使用编译器 API 的调用方应先处理不可信 IR。`custom` 在语言匹配时原样嵌入对应函数。请先审阅，切勿直接运行不可信项目。解释器不执行 custom 或高阶 lambda，二者不在可对拍子集中；Rust Profile 明确不声明 lambda 支持。编译错误返回诊断及空文件列表；生成器不代替目标语言编译器。

## 验收

M13 Flutter 工程生成与 M14 split-web 仍按显式工具链检查验证；M14 `compileSplitWebProject` 只生成 TypeScript/Python + React 原型，输出 OpenAPI 3.1、共享类型、runtime schema 与 deploy 模板。它不实现认证/持久化，也不代表 Docker、npm、pip 或真实服务部署已验证。详见 [Split Web](SPLIT-WEB.md)。
