# 开发约定

使用 Node.js 24.22.1 和仓库中的 npm 锁文件。安装依赖执行 `npm ci`，启动开发执行 `npm run dev`。

提交前运行 `npm run build` 和 `npm test`。修改前端（`apps/web`）后运行 `npm run format` 统一格式，CI 会执行 `npm run format:check`；颜色与字号请使用 `apps/web/src/styles/tokens.css` 中的变量，不要在组件样式中写死数值。核心测试不访问付费模型；适配器协议夹具与真实客户端验证分别记录。真实客户端与 Windows 的验证结果见 `docs/compatibility.md`，未验证项目不能记为通过。

原生工具连接必须保留用户的权限配置。不要把用户数据、会话认证、环境密钥、工作区或 SQLite 数据库提交到仓库。新增状态与恢复流程需要覆盖重复请求、断连、停止和迟到事件。

开发环境本身已隔离时，直接使用已有检出目录。产品为用户任务创建 Git worktree 的设计，不代表开发本项目时必须再创建一个 worktree。
