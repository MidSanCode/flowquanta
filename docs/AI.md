# AI 与 Skills（M5）

## 服务设置

桌面端将「AI 工作台」和「AI 设置」分开：工作台展示当前任务状态、耗时和最近调用；设置页支持最多 24 个具名 OpenAI-compatible 渠道，切换时保留每条渠道的模型、JSON Schema 模式和 Skills 预算。可手动输入模型，也可经 `/models` 拉取列表后选择；渠道均使用兼容的 `/chat/completions` 协议，不宣称支持 Anthropic 等不同协议。首次拉取模型时，输入的 API Key 会先写入系统凭据库。密钥只按服务地址绑定，不进入 LGDF、普通浏览器存储、提示词或调用日志。仅允许 HTTPS（或回环地址的本机 HTTP），拒绝重定向；聊天请求最多 60 s，模型目录最多 30 s，响应均上限 1 MiB。连接测试只发送不含项目数据的 `Reply OK`。

可按以下流程手动验证：在「AI 设置」新增两个渠道，分别填入兼容服务地址和密钥；拉取 `/models`、选择模型、保存并测试；切换渠道后确认模型/预算设置分别保留。返回「AI 工作台」，运行一个节点生成或批量注释，确认导航状态显示运行中/成功/失败，任务面板显示阶段与最近调用。删除渠道只删除本地渠道配置；凭据仍按服务地址保存在系统凭据库，因相同地址的多个渠道可能共用该密钥。

## Skills

`SKILL.md` 必填 `name`、`description`、`version`、`applies_to`，可含 `tags`、`priority`、`max_tokens`。导入 Markdown 或目录后展示正文，确认后才启用。项目级覆盖全局同名项。仅加载正文点名的 `references/` / `templates/` 小型文本文件；限制三个引用、各 32 KiB。正文与附件只作提示文本，拒绝路径穿越附件，不执行脚本。按目标语言/节点类型/tag、显式选择、优先级和字节预算裁剪；缓存键包含所用技能版本和 SHA-256。

## 生成与审阅

- 兼容 API 的结构化响应经 Zod 校验；结构失败最多重试一次。模型返回始终作为数据/源文本，不会按其请求执行工具或命令。
- NL 节点要求至少一组用户输入与期望值。模型生成的测试只作补充。生成器请求无依赖的纯函数，调用时只传 `inputTypes` 声明的变量。通过示例对拍并采纳后，对应语言的 Profile 会在产物中插入 helper；IR 记录 language/status/cacheKey/skillsUsed。
- 桌面端打开 LGDF 时将已有的 `verified` 标记改为 `manual`，保留代码与锁定状态。请先解锁再点「生成并验证」。上下文匹配的候选优先在本机复验，通过后无需请求模型；本次会话内可复用已验证结果。示例通过不能证明没有副作用，采纳或运行导出代码前仍须审阅。
- 真实验证只在本机 Docker 隔离容器进行：无网络、无宿主挂载、只读根文件系统、非 root、无额外 capability、有限 PID/内存/CPU/tmpfs 与时间；候选源经 stdin 输入，容器输出由父进程对拍，期望值不进入容器。Docker 或镜像不可用时 fail-closed，候选不标 verified、不执行宿主代码。用户审阅通过候选后才可采纳；锁定实现不会被重生成覆盖。编译、用例失败最多再修复三轮。
- 每次请求只包含披露过的节点意图/type/example/constraints、数据模型声明、已生成符号及所选 Skills。不发送整个工程、host 请求的 URL/query/headers、密钥或文件。疑似凭据触发阻断。网络模型服务仍会看到已披露上下文。
- 注释建议遵循 `user-first`：不请求已有用户注释或锁定注释，`off` / `user-only` 时不请求，失败回退空；成功只写 `autoComment`。代码注释生成由 Profile emitter 决定语言语法。
- 本地日志仅记录模型、用量、时长、技能 hash/警告和状态，不保留提示词或代码。

## Docker images

验证不自动拉取镜像（`--pull=never`）。需要 `python:3.12-slim`、`flowquanta-ts:5`（内含 TypeScript 5.9.3 CLI）与 `golang:1.23`。可在可信且已启动的 Docker 环境构建 TS 工具镜像：

```sh
docker build --pull -f apps/desktop/src-tauri/sandbox/typescript.Dockerfile \
  -t flowquanta-ts:5 apps/desktop/src-tauri/sandbox
```

测试运行时不自动拉取镜像。缺失或不可访问时界面会留下人工验证状态，绝不回退到宿主执行。
