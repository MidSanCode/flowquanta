# 云协作接口 v1（仅客户端）

M8 仍然定义纯客户端契约；仓库现在另外提供一个**可选的 M15 Node 开发服务端**（见 [SERVER.md](SERVER.md)）。桌面端默认「未连接」，未配置服务端时登录、项目列表、成员管理和同步均禁用，不读取账号也不发出云请求。`LocalOnlySync` 的操作返回空增量，离线工程可照常保存、运行和导出。服务端当前是进程内原型，不能视作生产部署。

类型以 [contract.ts](../packages/cloud-api/src/contract.ts) 为准。`HttpCloudClient(baseUrl, getToken, fetchImpl?)` 的基地址应带 `/v1`，只允许 HTTPS 或回环 HTTP。除登录和刷新外使用 `Authorization: Bearer …`。令牌生命周期由调用者管理，不写入工程、URL 查询、历史或日志。邀请令牌属于一次性路径参数，服务端和代理日志应脱敏。客户端不自动重试、不跟随重定向。传输字段为 camelCase；LGDF 文件正文保持原有编码和字段约定。

## 端点与权限

`P` 代表 `/projects/:id`。成员包括 owner、editor 和 viewer；写入者限 owner、editor。除事件流外均传 JSON，删除成功返回 204。权限必须由服务端判断；当前可选开发服务端的实际支持边界见 [SERVER.md](SERVER.md)。

| 方法及相对路径                  | 最低权限                     | 请求 → 返回                           |
| ------------------------------- | ---------------------------- | ------------------------------------- |
| POST `/auth/login`              | 公开                         | email、password → Session             |
| POST `/auth/refresh`            | 持有效刷新令牌               | refreshToken → Session                |
| GET `/me`                       | 已登录                       | User                                  |
| GET `/projects`                 | 已登录                       | 可见 Project[]                        |
| POST `/projects`                | 已登录                       | name → Project，创建者为 owner        |
| GET `P`                         | 成员                         | Project                               |
| DELETE `P`                      | owner                        | 204                                   |
| GET `P/files`                   | 成员                         | ProjectFile[]，含删除标记             |
| PUT `P/files/:path`             | 写入者                       | Change + If-Match → ProjectFile       |
| POST `P/sync`                   | 只拉取：成员；带变更：写入者 | SyncRequest → SyncResult              |
| GET `P/members`                 | 成员                         | Member[]                              |
| POST `P/members`                | owner                        | userId、role → Member；不可转移 owner |
| DELETE `P/members/:userId`      | owner                        | 不可移除 owner → 204                  |
| POST `P/invites`                | owner                        | role 为 editor 或 viewer → Invite     |
| POST `/invites/:token/accept`   | 已登录且持有效邀请           | Member                                |
| GET `P/events`                  | 成员                         | SSE 字节流，`data` 是 Event           |
| GET `P/snapshots`               | 成员                         | Snapshot[]                            |
| POST `P/snapshots`              | 写入者                       | name → Snapshot                       |
| POST `P/snapshots/:sid/restore` | owner                        | Project，产生新修订，不回退游标       |

## 文件与并发

v1 内存演示只处理 UTF-8 文本，哈希为内容字节 SHA-256 小写十六进制。仅允许 `info.json`、`registry.json` 和 `assets/`、`metadata/`、`spec/` 下的安全路径，逐段 URL 编码；不传 `work/`、`dist/`。实际文件适配器还须拒绝符号链接，校验 LGDF 登记、镜像与哈希，并将整批更新作为事务应用。二进制传输、持久游标和真实远程同步不在当前实现范围。

```http
PUT /v1/projects/demo/files/spec/overview.md
If-Match: "0"
Content-Type: application/json

{"path":"spec/overview.md","content":"abc","baseRevision":0}
```

```json
{
	"path": "spec/overview.md",
	"content": "abc",
	"hash": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
	"revision": 1
}
```

项目修订号单调递增，文件携带最后一次修改的修订号。新建用 0，更新或删除使用已知的文件修订。删除发送 `deleted: true` 和空正文，留下墓碑。单文件基线过期返回 412。`POST P/sync` 传 `{"since":1,"changes":[]}`，无更新返回 `{"revision":1,"files":[],"conflicts":[]}`。`since` 是项目游标，不是文件基线。批次内有冲突时整批不写，响应包含冲突路径及其最新文件。快照恢复以新修订发布，新增后又被还原的文件变成墓碑。

`MockCloudSync` 仅接受 `MockCloudClient` 和 `LocalFiles` 适配器，不会落地真实远端数据。遇到未提交本地修改时保留本地内容、阻止冲突文件再次推送。手动合并后调用 `resolveConflict(path,'local')` 更新基线，再显式 `push([path])`；选择 `'remote'` 则写入待处理的远端版本。无自动覆盖。Mock 的 `as(userId)` 用于同一内存夹具切换测试身份，登录不代表真实认证；SSE 只回放已有事件后关闭。

## 错误和版本

400 参数或路径非法；401 未认证；403 权限不足；404 不存在；409 游标或成员冲突；412 文件版本过期；429 限流；5xx 服务异常。客户端以 `CloudError.status/code` 暴露 HTTP 错误。v1 只追加可选字段；破坏性变更升级基地址版本，不自动改变 LGDF 或 IR 版本。
