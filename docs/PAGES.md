# 从待办模板到独立的 React 应用

在桌面端打开 `examples/todo-web`，或进入「页面」→「使用待办模板」。模板会**添加**一个 `add_todo` Flow，不替换当前逻辑。交互预览中输入任务，点击「添加待办」，解释器会把 `item` 追加到列表。退出预览会丢弃本次试填的数据。外链与远程图片在编辑器中不自动打开或请求；导出的页面才会使用经过校验的 HTTP(S) 地址。

选择根节点可修改标题、路由和宽度。点击组件在右栏设置内容、绑定和事件。在容器上添加组件会插入下一级，其他组件后添加同级。数据与动作面板使用 JSON 编辑器，点击「应用修改」后写入页面 IR；无效引用会阻止预览和生成。保存工程通过 LGDF 注册 `assets/pages/<id>.page.json` 和镜像元数据。文档中的字段名为 TypeScript API 拼写，落盘使用 snake_case。

## 绑定与动作

- 组件：`container / row / col / card / text / heading / button / input / select / table / list / form / image / link`。样式只接受 `gap`、`tone`、`align` 枚举，不接受 CSS 或脚本。
- `props.binding` 指向 `dataBindings[].id`；`state` 由页面维护，`input`、`output` 引用 `flowId` 和 `field`。输入框及下拉菜单可写入字符串，列表、表格读取数组。每个绑定提供 `initial`。状态只在当前页面内保存。
- `events.click/change/submit` 连接 `actions[].id`。`callFlow` 的 `inputs` 将绑定映射到参数；结果更新同一 Flow 的输出绑定。`append` 可将字符串结果追加到页面列表。其余动作是 `setState`、`navigate`、`openLink`。
- 组件 AI 注释由用户触发，按 React 和页面/交互标签筛选已启用 Skills，沿用模型预算、缓存、锁和用户优先策略。生成源码本身不调用模型。导出只记录选中的 Skill 标识、版本与哈希，不写入指令正文、凭据或可执行脚本。

## 全栈启动

先保存工程，在页面上方选 TypeScript 或 Python 后点「导出全栈」。输出在工程 `dist/web-typescript` 或 `dist/web-python`，不进入 LGDF 包。只运行经过审阅的项目；不要直接运行来源不明的自定义代码。

1. 终端一进入 `backend`：TypeScript 使用 `pnpm install`、`pnpm start`；Python 在虚拟环境执行 `python -m pip install fastapi uvicorn`、`python -m uvicorn main:app --host 127.0.0.1 --port 8000`。
2. 终端二进入 `frontend`：运行 `pnpm install`、`pnpm build` 和 `pnpm dev`，打开本机地址。React Router 负责页面路由，Vite 代理同源 `/api/` 到本机 8000 端口。只有页面动作引用的 Flow 生成 POST 入口。`shared/contract.ts` 描述请求和响应。示例请求为 `POST /api/add_todo`，正文 `{"task":"核对日期"}`，响应 `{"item":"核对日期"}`。

这是开发模板，不包含身份认证、持久化或生产部署。服务端副作用仍需开发者提供对应 host。页面状态不会被当作项目数据自动上传。
