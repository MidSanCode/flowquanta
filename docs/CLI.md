# 测试、导出和 CLI

在仓库根目录执行 `pnpm install` 和 `pnpm build`。下列命令使用工作区脚本；CI 也可直接运行 `node apps/cli/dist/index.js`。需要 Node 22+。成功返回 JSON、退出码 0；校验错误、没有用例、结果不符或工具链失败以非零状态退出，错误写入 stderr。

```sh
pnpm flowquanta validate examples/todo-api
pnpm flowquanta run examples/todo-api --input '{}'
pnpm flowquanta build examples/todo-api --target go --mode cli --archive
pnpm flowquanta build examples/todo-web --target python --web
pnpm flowquanta build examples/todo-web-split --split --target typescript --out dist/todo-web-split
pnpm flowquanta profiles list
pnpm flowquanta profiles check typescript
```

`validate` 读取 LGDF、Flow、模型、页面和测试描述。`--target <registered Profile ID>`、`--entry <Flow ID>`、`--mode script|cli|http` 覆盖项目设置。`test` 未指定入口时运行全部套件。此源码快照的示例不附带测试套件；请将 `pnpm flowquanta test <project>` 指向包含 `spec/tests/*.json` 的自有 LGDF 工程。`run` 接收一个 JSON 对象；它和 `test` 默认使用无外部 host 的 IR 解释器，不启动 HTTP 监听。选择外部工具链时 HTTP 入口在测试中改为单次脚本调用。

`build` 只生成代码。`--check` 额外在指定后端检查生成的后端代码，默认选择 Docker；不安装依赖、不启动服务、不构建 React。`--split` 从 `spec/app.json` 读取 AppManifest，生成 `backend/`、`frontend/`、`contracts/` 和 `deploy/`，与 `--web` 互斥；当前仅支持 TypeScript/Python 后端、React 前端、无认证和 memory 数据库。详细边界见 [分离 Web 应用](SPLIT-WEB.md)。`--web` 生成 React 和 TypeScript/Python HTTP 后端，前端联调见[页面指南](PAGES.md)。CLI 不会调用 AI、执行 Skill 脚本或自动信任磁盘上的 NL 验证状态。需要已验证 helper 的工程应在桌面复验后从内存导出。`--out` 要求新目录，默认在项目 `dist/` 下创建唯一目录。`--archive` 同时输出磁盘工程 ZIP 和 SHA-256 伴生文件。

## 语言 Profile

`flowquanta profiles list` 不需要 LGDF 工程，返回已注册 Profile 的 JSON `metadata` 与 `capabilities`（类型、IR 能力、内置函数、入口模式、依赖管理及工具命令声明等）。`flowquanta profiles check <id>` 也不读取工程；它只在进程内检查已执行 fixture 的非空、确定性代码生成。成功报告标记 `verification: "emission-only"`、`capabilitySemanticsVerified: false` 和 `toolchainVerified: false`：命令不验证生成代码是否真正实现各项声明能力，也不代表本机已编译、测试或安装依赖。缺少 fixture 前置能力的组合标为 `status: "skipped"`。Profile 中的 test/format/lint 命令只是元数据，不会被执行；失败检查以非零状态退出。

常规 `--target` 必须对应已注册的 Profile。React 全栈生成仅支持 TypeScript/Python；Flutter 通过 `assets/ui/*.ui.json` 生成独立的 Flutter 工程（不能与 `--web` 同用）。沙箱检查支持 TypeScript、Python、Go、Java 21、C#/.NET 8、Rust 1.85、PHP 8.3、Dart 3 和 Flutter stable。Rust 与 Flutter 检查依赖离线模式；Flutter runner 可执行 `pub get --offline`、`flutter analyze` 和 `flutter test`，但不能运行 Flutter UI（需要设备或模拟器）。Windows 本地 Flutter 检查通过 `cmd.exe` 调用固定 `.bat` 工具与只对 Flutter 进程开放的 Pub 缓存/镜像变量；仍需显式 `--trust-local`，不是 OS 沙箱。对注册但无沙箱适配器的目标，CLI 在调用沙箱前返回 `SANDBOX_PROFILE_UNAVAILABLE`，不会尝试执行 Profile 声明的命令。

## 执行边界

| 方式     | 行为                                                                                                                                                                                                                                                                                                                                                              |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 解释器   | 只执行支持的 IR；有步数、时间与深度上限，不执行任意目标语言代码。                                                                                                                                                                                                                                                                                                 |
| Docker   | 本地已有 `python:3.12-slim`、`golang:1.23`、`flowquanta-ts:5`、`eclipse-temurin:21-jdk`、`mcr.microsoft.com/dotnet/sdk:8.0`、`rust:1.85-slim` 或 `php:8.3-cli`，禁止自动拉取。非 root、只读根、无主机挂载、临时 tmpfs 256 MiB、1 CPU、512 MiB、64 进程。默认禁网；Rust Cargo 额外固定离线，只有显式 `--network` 才允许容器使用 bridge；这不会自动提供 HTTP host。 |
| 本地进程 | 仅限已审阅的可信工程。必须显式 `--sandbox local --trust-local`；CLI 拒绝含 custom 或 NL 的工程。隔离工作目录，环境变量白名单，逐进程超时和输出限额。**不能隔离网络、系统文件或所有后代进程**。不等价于 Docker。临时构建物留在系统临时目录 `flowquanta-*`，可在进程结束后检查。                                                                                    |

工具进程默认超时 60 秒，可设 `--timeout 10..120000` 毫秒，Docker 内按秒向上取整，外层额外留出启动时间。超时返回 `SANDBOX_TIMEOUT`，单通道超出 1 MiB 返回 `SANDBOX_OUTPUT`。Docker 不可用时明确报错，不会擅自转成本地运行。TypeScript 镜像按 [Dockerfile](../apps/desktop/src-tauri/sandbox/typescript.Dockerfile) 构建，需包含 Node 类型。AI 候选验证仍由 Tauri 原生 Docker 命令执行，禁止降级到本地进程。

## 桌面操作

在「测试与导出」选流程，填写名称、输入对象和预期输出对象，添加后运行全部；点用例名可修改。失败时显示预期和实际结果或运行错误。保存工程会写入 `spec/tests/*.json`，保留原文件路径和用户数据字段；删除最后一个用例留下空套件。默认入口及入口模式也随工程保存。导出面板可另选目标语言、包含页面、设置 `dist/` 下的子目录。导出前运行解释器测试，失败时不写代码；通过后列出文件和生成哈希。同名文件会覆盖，推荐每次选择新目录。LGDF 打包只读取已保存内容。

向导与 CLI 在 `work/history/` 记录时间、目标、入口、代码哈希、模型标识、结果和诊断码，不记录模型密钥、请求正文或用例值。`work/` 和 `dist/` 不参与 LGDF 打包。快速代码导出和页面预览不记录向导历史。
