# Gitee DevOps for DeepSeek Harness

Gitee DevOps for DeepSeek Harness：提供 Code/PR、Team 迭代 Story 与工时填报、Pipe CI/CD 构建、AI 模型总结、原生侧边栏入口、Agent 工具与 `gitee-devops` skill。

## 安装

已发布到 npm：`dsh-gitee-devops`。

```sh
dsh plugin --profile desktop add dsh-gitee-devops
```

也可以在 DSH 的 **插件 → Add plugin** 中直接填写包名 `dsh-gitee-devops` 安装。需要 DSH `^0.3.0-rc.2`。

主包通过 npm `optionalDependencies` 分发 `gitee` CLI：安装时只会拉取当前操作系统/架构对应的平台包，不需要接收方单独安装 CLI。平台包名为 `dsh-gitee-devops-cli-<platform>-<arch>`，覆盖 macOS arm64/x64、Linux arm64/x64、Windows x64。

## 打开方式

1. 安装并启用 `dsh-gitee-devops` bundle。
2. 在 DSH 左侧栏点击 **Gitee DevOps**；中间面板会加载 Gitee DevOps UI。
3. 首次使用时，在面板内登录随插件提供的 `gitee` CLI，并完成租户 / 空间选择。

## 能力

- **面板 UI**：`src/ui/` 保存面板源码，`assets/ui/index.html` 由 Vite 重新构建；保留 HTML 结构、CSS、组件与全部颜色变量名。
- **主题适配**：通过 MCP Apps `hostContext` 把 DSH 的语义 token 映射到面板的 `--color-*` / `--font-*` 变量；切到亮色或暗色主题时，面板跟随变化。
- **连接失败反馈**：面板桥接超时或 UI 加载失败时，会在顶部显示错误和重试按钮；工具调用错误继续由面板自己的 banner 展示。
- **复用 DSH 模型**：`设置 → AI 自动总结与模型配置 → 模型来源` 可选 **DSH 可用模型**。Host 侧通过 `ctx.llm` 读取 DSH 当前 provider / model 目录与凭据，不需要在插件里再填 API Key；DSH 目录中的模型全部显示。
- **推理模型**：支持 `off` 的模型会关闭推理；不支持 `off` 的模型会自动使用最低推理档，生成可能比关闭思考的模型慢。
- **自定义模型**：切换模型来源到「自定义模型」即可使用 Base URL / API Key / Model 配置。
- **Code / PR**：本地仓库检查、PR 描述生成、提交推送并创建 Gitee PR。
- **Team**：迭代 Story 匹配、Task 创建、工时草稿与批量填报；批量创建成功后收起待提交列表，只显示创建进度和“继续补充 Task”入口。创建进度按周持久化（`weeklyCreation`：周起始、已录入人天、Task 编号、是否录满），重新进入插件不会再次生成默认周草稿，后台自动总结在本周已有创建记录时也会跳过；需要新草稿时可手动点击「AI 识别本周工作」。
- **按「日期 + Story」拆分周任务**：每条周任务只覆盖一天；同一个 Story 跨多天会逐日拆开，同一天匹配多个 Story 时各 Story 分别生成一条。同一天的 `workloadDays` 合计保持 1 人天（多个 Story 按提交占比分摊，例如 0.5 + 0.5），不会再把所有提交都归到同一个 Story。
- **Pipe**：流水线列表与最近构建查看。
- **流水线缓存**：流水线列表与最近构建（含镜像地址）都会写入本地缓存，TTL 为 5 分钟；普通切换 Tab 不重复请求 Gitee。点击面板内的「刷新」或「刷新数据」会强制绕过缓存重新拉取。
- **多平台 CLI 分发**：五个平台的 `gitee` CLI 分别发布为 `dsh-gitee-devops-cli-darwin-arm64`、`-darwin-x64`、`-linux-arm64`、`-linux-x64`、`-win32-x64` 平台包；主包通过 `optionalDependencies` 声明它们，npm/pnpm 会按 `os`/`cpu` 只安装匹配的平台包。运行时按 `process.platform` + `process.arch` 解析对应包中的二进制；无匹配平台时回退到 PATH 上的 `gitee`。可用 `GITEE_CLI_PATH` 或插件行配置 `giteeCliPath` 覆盖。
- **Agent 工具**：`open_devops_panel`、`get_devops_preferences`、`git_auto_pr_prepare`、`git_push_and_create_pr`、`team_list_sprint_stories`、`team_submit_worklog_range`、`team_create_task`、`team_collect_today_activity`、`team_stage_task_draft`、`team_transition_task`、`pipe_get_latest_runs`。
- **Skill**：随插件提供 `gitee-devops` skill。

## 数据与配置

- 默认数据目录：`~/.dsh/gitee-devops`。
- `aiModel.source` 为 `dsh`（默认）或 `direct_api`（界面显示为「自定义模型」）；`aiModel.dshModel` 保存 `followDefault / provider / model / reasoningEffort`。旧偏好没有 `source` 时按 `dsh` 处理，`baseUrl / apiKey / model` 字段仍保留，可随时切换。
- 可选插件行配置：`dataDir`、`giteeCliPath`。
- `giteeCliPath` 也支持 `GITEE_CLI_PATH` 环境变量。查找顺序为：显式覆盖、npm 可选平台包、源码目录中的 `vendor/gitee-cli/`（开发时回退）、PATH 上的 `gitee`。
- CLI 升级流程：`pnpm sync:gitee-cli /path/to/build-1.0.4` 同步到源码目录，再执行 `pnpm build:cli-packages` 生成 `dist/cli-packages/` 下的五个平台包。发布时先用 npm 发布这五个平台包，再发布主包。

## 实现

- `src/server/`：MCP 服务源代码（领域逻辑、CLI、偏好存储、LLM 调用）；在 `src/server/index.ts` 中只额外为后台定时器增加了清理返回值。
- `vendor/gitee-cli/`：分发给平台包用的 CLI 二进制源码副本；`scripts/sync-gitee-cli.mjs` 从 CLI 构建产物目录同步，`scripts/build-cli-packages.mjs` 生成五个可发布的 npm 平台包。
- `src/host/index.ts`：通过 MCP `InMemoryTransport` 连接原服务；把 11 个模型工具注册到 DSH `ctx.tools`；提供需 DSH 认证的 `/gitee-devops/ui`、`/gitee-devops/api/tool`、`/gitee-devops/api/health` 路由；`/api/tool` 还响应 UI 专用的 `app_get_dsh_models` 模型目录查询。
- `src/host/dsh-models.ts`：通过 `ctx.llm.listProviders/listModels/resolveModelInfo` 生成模型目录，用 `ctx.llm.prepareCall` + `stream` 执行摘要 / PR 草稿 / 连接测试；不读取或保存 DSH 凭据。
- `src/client/index.tsx`：注册 `sidebar.panellist` 的 `gitee-devops` 入口和 `main` 的 `gitee-devops` 面板；用 `@modelcontextprotocol/ext-apps` 的 `AppBridge` / `PostMessageTransport` 作为面板 UI 的宿主桥。
- 面板的 MCP 工具（含 UI 专用的 `app_*`）由 MCP 服务执行；只有 11 个模型工具注册到 DSH 工具列表。

## 开发

```sh
pnpm install
pnpm build
pnpm test
```

`assets/ui/index.html`、`lib/index.js` 与 `lib/client.js` 是构建产物。UI 使用 Vite 单文件构建；`lib/client.js` 通过 DSH 的 `window.__ModuleLoader__` 协议加载，React 由 DSH 提供。

测试覆盖 DSH 模型目录/路由/推理预算、连接测试、bundle 资源校验、11 个工具与 3 条路由的 Host 注册/清理，以及领域逻辑和平台 CLI 分发。

### GitHub Actions 自动发布

仓库包含 `.github/workflows/release.yml`：推送 `v*` tag 后自动测试、生成五个平台包，并依次发布平台包和主包。

首次使用需要在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 添加一次 `NPM_TOKEN`：

- Granular access token
- 开启 **Bypass 2FA**
- 具备 package 的 read/write 权限

之后发版只需升级版本号、提交并推送 tag：

```bash
git tag v0.3.0
git push origin v0.3.0
```

平台包全部发布后，可以进一步为六个包配置 npm Trusted Publishing，改用 GitHub OIDC 并移除 `NPM_TOKEN`。

## 已知边界

- DSH 模型调用会使用你当前 DSH 账号 / provider 的额度。支持 `off` 的模型会关闭推理；其它模型自动选择最低推理档，可能耗时更长。
- 在 DSH 中，`open_devops_panel` 只刷新 Agent 读取的快照上下文，不会替你切换中间面板；面板入口是左侧栏的 **Gitee DevOps**。
