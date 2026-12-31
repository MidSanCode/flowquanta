# ADR-001：M15 先采用 Node 原生 HTTP

- 状态：已接受（开发原型阶段）
- 日期：2026-12-24

## 背景

M15 需要一个可选 Node 22 服务端，用于承接 M8 `/v1` 契约，并覆盖请求大小、CORS、认证、ACL、修订与事件流等服务端边界。原计划建议 Fastify 或 Hono。

## 决策

当前原型使用 Node 22 `node:http`，并将 transport handler 与 `packages/platform-server` 领域核心分开。没有引入新的 HTTP 框架依赖。

## 原因

- 现阶段重点是可测试的契约/权限原型，不是框架性能或完整部署栈。
- Node 原生 HTTP 可以明确控制请求体上限、拒绝压缩请求、CORS allowlist、错误信封、SSE 回放和关闭流程。
- 将路由层限制在薄适配器，后续可以替换成 Fastify/Hono，而不改变领域服务 API。
- 仓库已有 Node 22 运行约束；选择无额外框架依赖便于本地可选启动。

## 后果与替代方案

- 需要自行维护路由解析、错误处理和 HTTP 集成测试；当前没有 Fastify/Hono 插件生态、schema 自动校验或成熟 middleware。
- 这不是生产部署背书；需要在实现持久化、限流、审计和 worker 前再评估是否迁移 Fastify/Hono。
- 若迁移，应保留 `PlatformServer` 的领域边界，并以 HTTP 契约集成测试作为适配器验收标准。

## 验证

Node HTTP 路由集成测试覆盖健康/就绪、登录/刷新、授权、文件 If-Match、项目删除、成员邀请、CORS、SSE 回放、快照和任务状态机。当前测试不覆盖真实数据库事务、多实例部署或生产反向代理。
