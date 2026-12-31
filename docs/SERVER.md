# FlowQuanta 可选平台服务端（M15/M18 runtime）

本目录现在包含一个 **Node 22 原生 HTTP 的开发服务端**（`apps/server`）、可测试领域核心（`packages/platform-server`），以及**无 host effect 的 Node Flow IR 运行时**（`packages/node-runtime`）。框架选择及其与原计划 Fastify/Hono 建议的差异记录在 [ADR-001](ADR-001-m15-native-http.md)。服务端落实了 M8 v1 契约的主要边界：账号登录/刷新、owner/editor/viewer 授权、项目删除、文件修订与 `If-Match`、原子批量同步、墓碑、快照恢复、一次性邀请、有限 SSE 回放、任务状态机、项目授权的纯 Flow runtime route 和一个默认关闭的 AI 网关边界。

## 启动

```bash
pnpm --filter @flowquanta/server build
pnpm --filter @flowquanta/server start
```

默认监听 `127.0.0.1:3000`。可设置 `PORT`、`HOST`、`FLOWQUANTA_CORS_ORIGINS`（逗号分隔的精确 HTTP(S) origin）。`FLOWQUANTA_DEMO_AUTH=true` 只允许在 `NODE_ENV=development` 下启用，且仅用于本地契约冒烟，不能作为账号系统或部署凭据。HTTP 注册端点默认 404；本地可显式设置 `FLOWQUANTA_ALLOW_SIGNUP=true`，不建议在任何可公开访问的环境启用（当前没有注册速率限制）。

## 安全边界

- 该原型使用服务端生成的不可预测 access token（15 分钟）和轮换 refresh token（30 天）；密码在内存核心中使用 Node `scrypt` + 随机 salt 存储，token hash 有索引、过期清理与每账户活动会话上限。它不是生产认证系统。
- 每个敏感操作都从服务端 principal 重新检查项目成员角色；客户端角色判断不是安全边界。
- 文件路径复用 `cloud-api` 的 LGDF 相对路径白名单，批量写入冲突时整批不落盘。默认单文件 1 MiB、每项目 1000 个文件条目，可通过 `PlatformServer` 构造参数收紧。
- CORS 默认同源；跨源必须显式 allowlist。请求体默认 1 MiB，响应带 `X-Request-Id`、`nosniff` 和 `no-store`。
- Node runtime 默认限制：1 MiB Flow+input JSON、32 flows、10k nodes、10k steps、16 recursion depth、2 s timeout；单次 route 只读取至多 32 个 target/subflow Flow，closure 总字节上限 1 MiB；每进程最多 4 个活动运行，超限立即返回 429/Retry-After，不排队。用户可请求更低或更高限额，但各项有硬上限（最高 2 MB/100 flows/20k nodes/100k steps/64 recursion/30 s）。这仍不是 OS/worker 隔离：同步阻塞不能靠 JS timer 硬杀；当前不开放任何 host effect。
- AI 网关只接受结构化 messages，默认抛出 `501 AI_GATEWAY_NOT_CONFIGURED`，不会根据客户端 URL 发起任意出站请求（避免 SSRF）。宿主可以注入受控 provider，并自行记录预算、用量和审计。
- Agent session 和 reverse-flow preview 默认关闭并 fail-closed：未注入 `PlatformHttpOptions.agentSessionFactory` 时，创建/操作 agent session 返回 `501 AI_AGENT_NOT_CONFIGURED`；未注入 `reverseFlowPreview`（或兼容别名 `reverseFlowParser`）时返回 `501 REVERSE_FLOW_NOT_CONFIGURED`。创建/停止/插话要求 owner/editor 写权限，session GET 允许项目 viewer 读取；创建槽位在等待 factory 前同步保留以防并发绕过。项目 session 上限 16、进程总 session 上限 256、最大 session lifetime 15 分钟、终态保留 1 小时、响应视图上限 512 KiB；项目删除 best-effort stop 并移除其 session。Snapshot/event/metrics 输出做深度/数量/字符串上限和命名 system prompt redaction；这不是对所有任意 provider payload 的语义级秘密识别。Session 仅保存在进程内，重启后丢失。
- `POST /v1/projects/:id/reverse-flow/preview` 只接受语言和源码，返回宿主 parser 的 candidate/diagnostics；HTTP 层不会调用文件写入 API，也不会自动把候选写回项目。宿主 parser 必须自行保持只读和安全解析边界。

## 已实现与未实现

| 能力                                                            | 当前状态                                                                                                                                                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| REST `/v1`、错误模型、健康/就绪                                 | 已实现并有 HTTP 集成测试                                                                                                                                                                   |
| 登录、刷新轮换、邀请一次性消费                                  | 已实现；注册默认关闭；账号/会话仅进程内                                                                                                                                                    |
| 项目/文件/成员/快照/有限 SSE/任务                               | 已实现；SSE 是有限历史回放后关闭                                                                                                                                                           |
| `POST /v1/projects/:id/runtime/run`                             | 已接入 `packages/node-runtime`；只读取目标 Flow 和显式引用的 subflows，不复制全项目文件；仅运行纯 IR、不执行源码且禁止 host-effect 节点；每进程最多 4 个并行运行，超限返回 429/Retry-After |
| `POST/GET /v1/projects/:id/agent-sessions`、`stop`、`interject` | 已提供安全的 host-injection transport seam；默认 501，注入 factory 后返回当前 snapshot/metrics/events；不会替宿主持久化或执行 agent                                                        |
| `POST /v1/projects/:id/reverse-flow/preview`                    | 已提供只读 parser injection seam；默认 501，只返回 candidate/diagnostics，绝不自动写项目                                                                                                   |
| PostgreSQL、SQLite、S3/MinIO、Redis、多实例事务                 | **未实现**；当前 `Map` 领域核心重启即丢数据                                                                                                                                                |
| 持久事件游标、实时 SSE 订阅、成员/快照事件                      | **未实现**；仅按 revision 回放文件事件                                                                                                                                                     |
| 远程 worker、取消/超时/日志流/产物下载                          | **未实现**；当前仅 owner 可改变状态的内存状态机，不代表真实执行结果；runtime 是同步/同进程纯 IR，不构成多租户硬隔离                                                                        |
| 生产 Argon2id、账号找回、登录/IP 限流、审计落库、邀请过期/配额  | **未实现**；scrypt 仅用于本地可选原型；不得将注册打开到公网                                                                                                                                |
| 真实 AI provider、用量/预算/密钥加密存储                        | **未实现**；默认 fail-closed 边界                                                                                                                                                          |
| Docker/Kubernetes、TLS 终止、备份恢复、线上部署                 | **未实现/未部署**                                                                                                                                                                          |

因此本服务端可以用于本地联调和契约测试，**不能宣称已生产部署**。runtime 的时间/步骤预算不保证能中断被阻塞的同步 CPU 代码，也不能取消所有底层异步操作；当前通过拒绝 host effects 和生成源码降低风险。上线前仍需要持久化适配器事务、真正的 Argon2id/限流/审计、worker/process 硬隔离与取消、TLS/反向代理、安全备份恢复和独立威胁建模。

## 主要端点

除 `/v1/auth/login`、`/v1/auth/register`、`/v1/auth/refresh` 外均需 `Authorization: Bearer <accessToken>`。完整 M8 v1 以 `docs/CLOUD-API.md` 和 `packages/cloud-api/src/contract.ts` 为准；扩展包括 `POST /v1/projects/:id/runtime/run`、`POST /v1/ai/chat`、`GET/POST /v1/projects/:id/tasks` 与 task transition。

## 验证

```bash
pnpm --filter @flowquanta/platform-server typecheck
pnpm --filter @flowquanta/server typecheck
```
