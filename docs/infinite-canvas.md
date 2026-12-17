# Infinite Canvas 集成与运维

Sub2Aouter 将 `basketikun/infinite-canvas` 构建为同源子应用 `/canvas-app/`，用户入口是 `/workspace/canvas`。Canvas 产物直接嵌入 Sub2Aouter 发布镜像和二进制，不需要额外容器、子域名或跨域配置。

## 获取源码

必须初始化子模块：

```bash
git clone --recurse-submodules https://github.com/kibght/sub2aouter.git
cd sub2aouter
git submodule update --init --recursive
```

## Docker 发布

```bash
docker build -t sub2aouter:canvas .
docker run --rm -p 8080:8080 sub2aouter:canvas
```

发布后检查：

```text
GET /health
GET /canvas-app/
GET /canvas-app/version.txt
```

登录后访问：

```text
/workspace/canvas
```

页面只读取当前用户的 active API Key，并通过同源 `postMessage` 传递给 Canvas。API Key 不会放进 URL。

## Canvas v1 migration

Canvas v1 uses `apps/web` and `packages/workbench`, with the upstream pinned pnpm workspace lockfile. Build both supported layouts with:

```bash
node scripts/apply-infinite-canvas-patches.mjs --root integrations/infinite-canvas
node scripts/build-infinite-canvas.mjs --root integrations/infinite-canvas
```

The build helper installs frozen dependencies, checks types, builds with `/canvas-app/` as the base, and normalizes the output to `integrations/infinite-canvas/web/dist` for the existing release packaging.

Upstream v1 removed the legacy `@basketikun/canvas-agent` CLI connection protocol and the English locale module. The following CLI connection section applies only to Canvas 0.x. The Sub2 toolbar shows that guide only after a trusted legacy Canvas bridge announces readiness; v1 does not trigger localhost Agent probes. Gateway keys, model discovery, themes, embedded layout, and standalone windows remain integrated. On first use without configured models, the native channel settings open and fetch the selected gateway group's model list.

## 第一阶段 Codex Agent 连接

- 固定入口：`/canvas-app/canvas?mode=new`
- 页面里增加“连接 Codex”帮助卡片。
- 复制命令：`npx -y @basketikun/canvas-agent`
- 自动检测：`http://127.0.0.1:17371/config`
- 检测失败时显示“下载/启动 Agent”说明。
- 不把 token 放在公共 URL 中。

## 上游升级

### Sub2API

每小时 / The hourly `infinite-canvas-upstream-sync.yml` coordinator dispatches `upstream-theme-sync.yml` for Canvas and `Wei-Shaw/sub2api`. After theme application it runs:

```bash
node scripts/apply-sub2-infinite-canvas-integration.mjs --root <generated-root>
```

A marker mismatch fails the workflow before the generated snapshot or `latest` can move. Release discovery is read once and fails closed; missing published Releases and API failures stop the run.

Manually running `Sync Upstream With Apophis Theme` with the default inputs first calls the Canvas synchronization workflow, waits for its validation, full CI, and merge when an update is available, then synchronizes Sub2API and uses the unified build and publication steps. An unchanged Canvas Release continues directly to Sub2API. A failed or cancelled Canvas sync blocks the remaining upstream sync.

The hourly coordinator dispatches this workflow with `scheduled_round=true` after checking Canvas, so that path skips a second Canvas sync. `repository_release=true` keeps its existing meaning: publish the current repository source without synchronizing either upstream. The reusable Canvas call sets `skip_release_dispatch=true` and returns to its caller instead of dispatching another release round.

### Infinite Canvas

The hourly Canvas coordinator uses `scripts/sync-infinite-canvas.mjs` to track published `basketikun/infinite-canvas` Releases only. Each round pins one release tag and commit SHA; missing Releases, API failures, moved tags, downgrades, and unrelated history stop the run.

Run a check without changing the submodule checkout (the default mode):

```bash
node scripts/sync-infinite-canvas.mjs --root . --check
```

Validate and prepare an update locally:

```bash
node scripts/sync-infinite-canvas.mjs --root . --apply
```

The script reports `current_sha`, `latest_sha`, `release_tag`, `changed`, and `version`. The version comes from Canvas `VERSION`, not `web/package.json`. Apply validates the adapter, frozen dependency installation, typecheck, production build, `version.txt`, and the Sub2 integration before changing the submodule checkout. It uses an isolated temporary copy and leaves commit, push, pull request, and publication to the coordinator.

Check requires Node.js and Git. Apply reuses `scripts/build-infinite-canvas.mjs`: v1 workspaces use the upstream-pinned pnpm version through npm/npx; legacy layouts require Bun 1.3.13, matching the workflow.

The submodule must be initialized and clean, with its own Git root at `integrations/infinite-canvas`. If an uninitialized directory already contains exported source files, the script stops and preserves those files. Keep a backup and use a proper recursive checkout before retrying; do not clear the directory or reset the parent repository to bypass this check.

1. 应用 `scripts/apply-infinite-canvas-patches.mjs`。
2. 运行 Canvas typecheck 和生产构建。
3. 更新 Git submodule 指针。
4. 创建或复用 PR，并记录自动分支提交 SHA。
5. 通过 `.github/workflows/backend-ci.yml` 对该提交运行完整 CI。
6. Merge only with `--match-head-commit` for the exact SHA that passed full CI, then dispatch the unified release workflow.
7. Await binary publication for the immutable generated commit and promote `latest` only after every asset is verified.

An unchanged Canvas Release skips the update PR and continues the Sub2 upstream check. `.apophis-canvas-sha` remains publication metadata written by the unified release workflow.

The manually reviewed source update selects upstream `main` snapshot `ccb4d385f7fede517db5f16394c53aeb507ee3bb`, which contains the `v1.0.0` Release and keeps upstream `VERSION` at `v1.0.0`. Automatic synchronization continues to follow published Releases only. While this same-version snapshot is ahead of the published Release, the script reports `changed: false` and `ahead_of_release: true`, preserves the selected source, and continues the Sub2 check. Release publication reuses the same pinned tag/SHA check; binary publication still requires the generated snapshot to match the repository and Canvas revisions on `main` exactly. A different current version or unrelated history fails closed. A future newer Release can advance the source only when it contains the selected snapshot.

补丁不直接写进上游子模块，避免后续升级时产生长期分叉。

## 故障定位

### 页面提示连接失败

检查发布产物是否包含：

```text
backend/internal/web/dist/canvas-app/index.html
```

同时确认 `/canvas-app/` 返回 Canvas HTML，而不是 Sub2 主站 HTML。

### Canvas 打开但没有模型

确认所选 API Key：

- 状态为 active。
- 能访问 `/v1/models`。
- 所属分组包含图片、视频或文本模型。
- 没有被额度、到期时间或 IP 规则阻止。

### 更新后适配器失败

不要跳过失败门禁。先对新上游提交运行：

```bash
node scripts/apply-infinite-canvas-patches.mjs --root integrations/infinite-canvas
```

根据报出的缺失 marker 更新适配器和契约测试，再合并升级 PR。

## 回滚

回滚包含 submodule 指针的主仓库提交，然后重新构建镜像。Canvas 的 localStorage 和 IndexedDB 数据不会被回滚命令主动删除。

## 许可证

Infinite Canvas 使用 AGPL-3.0。二次发布时保留其作者信息、许可证和对应修改源码。Sub2Aouter 的适配代码与 Infinite Canvas 上游源码通过 Git submodule 和构建时适配器保持边界。
