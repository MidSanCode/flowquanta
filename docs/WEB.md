# FlowQuanta Web（M16）

运行 `pnpm --filter @flowquanta/web dev`；生产包由 `pnpm --filter @flowquanta/web build` 生成到 `apps/web/dist/`。

## 本地项目与 Flow

- 首次启动创建本地 todo-web 示例。项目目录与 catalog 优先保存在 IndexedDB；存储不可用时回退到当前页内存并明确显示“易失”，刷新/关闭会丢失。
- 主要 Flow 编辑路径对齐桌面：打开项目 → 选择 Flow → 在共享 React Flow 画布上选择/拖动根级步骤 → 添加或删除根级步骤 → 在步骤检查器编辑支持字段 → 校验并保存。新增模板支持 note、return、let、assign、if、while、foreach；根级步骤检查器可编辑 note 文本、字符串/安全范围数值 return、let 的变量名与字符串/数值初值、foreach 的遍历项名称及已设置的索引名称、assign 的变量目标/字符串/数值字面量，以及 if/while/doWhile 的字面量布尔条件。整数编辑仅开放 JavaScript 安全整数范围，数值 token 必须能与 JavaScript Number 的短表示往返一致，避免舍入或下溢；更大的整数和负零语义仍留在原始 JSON 模式中。共享 `validateFlow` 拒绝非有限 numeric literals，避免 JSON `1e400` 被解析为 Infinity 后通过保存校验。选中 if 时可在 then/else 槽添加、删除、上移/下移说明/返回步骤；选中 foreach/while/doWhile 时可在 body 槽添加、删除、上移/下移说明/返回步骤，并编辑嵌套 note 文本、字符串 return、let 名称/字符串初值、foreach 项/索引名称及嵌套 if/while/doWhile 的字面量布尔条件。复杂表达式、其他嵌套槽位及其他节点字段仍需 JSON 或 Desktop。画布组件与 node layout/视觉来自 `@flowquanta/editor-ui`，Desktop 和 Web 调用同一组件；Web 适配层只重写目标 JSON 片段，未知 forward fields 和数字 token 保留。JSON 是显式 fallback。编辑缓冲每 450ms 自动保存到项目 catalog。未通过 `FlowDocSchema` / `validateFlow` 的文本不会写成有效 LGDF asset；Web 校验范围是当前选中的 Flow（Desktop/Mobile 是全项目 Flow），用户可以修复后显式“校验并保存”。页面离开提示是浏览器 `beforeunload` best-effort，浏览器可能抑制自定义文案。
- Flow 解释器只运行 IR，受步骤/时间预算约束；代码预览调用确定性 `compileProject`，不执行生成文件。
- 快速创建和问卷创建均是本地草稿；问卷不会发送给 AI provider。Agent 面板仍是离线确定性 mock，token/cache 数字是模拟值，不代表真实模型用量。代码→Flow 只接受小范围 TS/JS/Python 文本函数，先预览候选，再由用户显式写入草稿；不会自动改写或执行用户代码。

## LGDF 导入/导出

- 工具栏可导入 `.lgdf`/`.zip`；先在内存中完整预检，然后创建新的 IndexedDB 项目，不覆盖现有 catalog 项或非空的孤儿 storage。多 Flow archive 的所有合法 Flow 保留并可通过 Flow selector 切换；二进制资源保留在 archive/local adapter，但不是 Flow 编辑器可视内容。
- 浏览器 importer/exporter 使用同一有界预算：ZIP ≤8 MiB、≤16 个文件、每项展开 ≤256 KiB、总展开 ≤1 MiB。检查路径、重复项、local/central header、一致性、CRC32、尺寸、注册表、metadata mirror、SHA-256 与文本 UTF-8；未知/损坏内容在第一次 adapter 写入前拒绝。
- 导入接受安全的 `info.json`/`registry.json`、登记的 `assets/` 与 metadata mirror、`spec/` 文件及白名单 root 文档；不执行资源。导出提供 ZIP 和旁置 `.sha256` 文件。导入时验证包内 metadata/hash；如果用户只选择 ZIP，外部 `.sha256` sidecar **不验证**，界面会说明这一点。

## 云端、离线与冲突

- API 未配置时不实例化 cloud client，仍可本地编辑。通过 `VITE_API_BASE_URL`（本地例：`http://127.0.0.1:3000/v1`）配置后，可登录、创建/选择云项目并明确关联本地项目；关联本身不上传。
- M15 v1 的 ProjectFile 内容是 UTF-8 文本。云同步只允许 `assets/flow/**/*.json`、`assets/ui/**/*.json`、`assets/pages/**/*.json`；`info`/`registry`/`metadata`/`spec`、二进制、模型及其他路径留在本地并列出为未同步。云端副本因此不是完整 LGDF。
- Pull/push 使用 base revision；有冲突时不覆盖本地文件。用户可以显式采用本地、远端或提交完整 JSON 文本作为手工合并，Flow/UI/Page merge 按各自 schema 检查后再以冲突返回的远端修订号写入。云端删除在 v1 没有对应的本地 adapter delete API，保留冲突供用户处理。
- 每个 Flow 的未提交/无效草稿按 resource path 保存在当前本地项目记录中，最多留 32 条；重开时恢复最后选择的 Flow。远端接受的内容变化只清除对应路径的旧草稿，其他 Flow 草稿继续保留。
- 本地 raw 编辑与手工合并草稿自动保存；IndexedDB 可用时跨刷新持久。`online` 事件触发一次身份检查后的 pull-then-push；不是后台同步，不保证 token 自动刷新，也没有跨标签页去重。关闭页提示尽力覆盖未保存、易失和未同步云端改动。
- 云端工具支持成员查看/移除、创建/接受邀请、创建/列出/恢复快照及有限事件历史回放。快照恢复先二次确认，再通过受冲突保护的 pull 更新本地；不会直接覆盖本地编辑。M15 events 是有限回放并关闭，不是实时 SSE。
- access token 暂存在 `sessionStorage`；refresh token 没有持久化/自动轮换。云关联项目按账号 ID 过滤；新建/导入时的账号本地草稿有 owner ID，旧 catalog 中无 owner 的纯本地项目仍是设备共享。有限事件回放有 15 秒 timeout 和取消入口。禁止将密码或 API key 写入项目文件。

## 本地服务端演练（仅开发用途）

一个 PowerShell 窗口启动本机 M15 prototype：

```powershell
$env:HOST = '127.0.0.1'
$env:PORT = '3000'
$env:FLOWQUANTA_ALLOW_SIGNUP = 'true'
$env:FLOWQUANTA_CORS_ORIGINS = 'http://127.0.0.1:5173'
pnpm --filter @flowquanta/server dev
```

另一个窗口启动 Web：

```powershell
$env:VITE_API_BASE_URL = 'http://127.0.0.1:3000/v1'
pnpm --filter @flowquanta/web dev -- --host 127.0.0.1
```

用一次性测试邮箱/密码调用本机 `/v1/auth/register` 创建账号，再用 Web 登录；不要使用真实凭据。服务端是 process-local memory，重启会丢失用户、项目、成员、invite 与 snapshot。仅 loopback 演练；它不是生产部署。

## 验证与未完成项

- 本快照提供 Web 的 `typecheck`、`lint` 和 `build` 任务。
- 共享画布是 Desktop/Web UI 复用的第一片，不表示两个端功能已完全等价；Web 无 UiDoc 编辑、Playwright E2E 或云端/真实网络浏览器 smoke。没有 HTTPS 静态托管/PWA/CSP 与安全头部署模板。服务端持久化、生产 auth、live SSE、后台同步和真实 AI/provider 仍未实现。
