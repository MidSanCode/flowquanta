# Split Web 应用（M14）

M14 的 `AppManifest` 将一个 FlowQuanta 项目描述为独立的 API 后端与 React 前端。生成器只读取 IR、UiDoc 与 `spec/app.json`，不执行清单中的命令、不读取密钥，也不自动安装依赖。

## 产物

```text
contracts/
  openapi.json       # OpenAPI 3.1
  contract.ts        # FlowId、输入/输出类型与端点表
  app.manifest.json  # 已校验的应用清单
  runtime.json       # 后端运行时校验 schema
backend/             # 当前支持 TypeScript(Node HTTP) 或 Python(FastAPI)
frontend/            # React + Vite 静态应用
shared/              # 页面生成所需的共享文件
 deploy/             # Dockerfile、Nginx 与 Compose 原型
.env.example
.dockerignore
```

CLI：

```sh
node apps/cli/dist/index.js build examples/todo-web-split \
  --split --target typescript --out dist/todo-web-split
```

`--split` 与 `--web` 互斥；`run`/`test` 不会启动生成的服务，仍然只运行 IR 解释器用例。桌面导出面板的“前后端分离”选项生成同样的目录结构。

## AppManifest

示例文件位于 `examples/todo-web-split/spec/app.json`。清单只包含声明性元数据：

- `backend`: 目前只有 `typescript` 与 `python` 会生成分离服务；其他 Profile 会明确报错。
- `flows`: 只有被 UiDoc action 引用、并在清单显式声明的 Flow 才会暴露为 `POST` 路由。
- `apiBasePath`、Flow route、health path 必须是规范化的绝对路径，不允许 `.`、`..`、重复语义或根路径 API。
- `corsAllowlist`: 精确的 `http(s)` origin 列表，拒绝 `*`；生成服务会拒绝带有未授权 `Origin` 的请求。没有 `Origin` 的本机/服务间请求仍可执行。
- `auth`: `none` 之外的值目前只是占位，生成器拒绝输出，避免伪造认证。
- `databaseAdapter`: M14 只实现易失的 `memory`；SQLite/PostgreSQL 只在 manifest schema 中占位，生成器拒绝输出。
- `env` 仅描述变量名称、是否必需和说明，不允许把值或密钥写进项目。
- `buildCommand`/`runCommand` 只用于显示，不会被 FlowQuanta 执行。

## 后端边界

Node 模板绑定 `127.0.0.1`，可通过受部署环境控制的 `HOST`/`PORT` 改变；请求体上限 1 MiB，超限返回 413 并关闭请求连接，服务设置请求、header、keep-alive 超时。Python 模板以流式方式累计请求体并在 1 MiB 前拒绝，随后进行输入/输出 JSON schema 校验。Flow 异常和无效输出分别返回结构化 500 错误。

这些模板是开发原型，不是生产安全基线：M14 没有认证、CSRF 防护、持久化数据库、限流、TLS 终止或审计日志。跨源请求的 Origin allowlist 是额外的请求拒绝措施，但不能替代认证或 CSRF 设计。

## 部署模板限制

`deploy/` 便于本地演示和人工审阅。当前 Dockerfile 使用可变基础镜像标签，前端/Node 模板使用 `npm install`，Python 使用固定的 requirements 版本但没有供应链签名。生成器未提供镜像 digest、npm lockfile 或生产密钥注入方案；部署前必须由项目维护者锁定镜像/依赖、审阅网络策略、补上认证与持久化，并在受控 CI 中重新构建。

生成器不会启动 Docker、npm、pip、后端或前端。`--check --sandbox docker` 只在用户明确执行且本机已有镜像时检查生成文件；`--sandbox local --trust-local` 是当前用户权限下的可信进程，不提供 OS 级隔离。

## 当前未实现

M15 目前有可选 Node 平台服务端核心，M16 有离线优先 Web MVP；它们仍缺生产持久化对象存储、远程任务队列、持续 SSE 和完整浏览器工作区能力。M14 不代表真实部署或生产联调；本页示例只证明契约生成与静态模板边界。
