# CheckinBox —— 代理协作约定

## 常用命令

```bash
npm run tauri:dev                                  # 开发模式
npm run tauri:build                               # release exe（tauri build --no-bundle --features custom-protocol）
npx vitest run                                     # 前端测试
cd src-tauri && cargo test --lib                   # Rust 测试
npx tsc --noEmit                                   # 前端类型检查

# 无 GUI 的常用入口（mac 上把 exe 换成 ./target/debug/CheckinBox）
./target/debug/CheckinBox --selftest                       # 自检：加解密 / 时区 / 各平台发现
./target/debug/CheckinBox --import-accounts <包> --password <口令>   # 导入迁移包
./target/debug/CheckinBox --list-accounts                  # 核对账号池
```

## 构建 release：先杀进程，不用问用户

`target/release/CheckinBox.exe` 被占用时构建会**在最后一步失败**（`拒绝访问 (os error 5)`），
Rust 已经编译完了、只差替换文件。所以构建前：

```bash
taskkill //IM CheckinBox.exe //F        # Git Bash；PowerShell 用 /IM /F
tasklist //FI "IMAGENAME eq CheckinBox.exe"   # 确认杀干净
```

- **直接杀，不用问用户**（用户明确要求过）；
- 「关窗口」≠「进程结束」——关窗口默认可能只是最小化到托盘，必须按进程名确认；
- 杀掉会中断正在跑的操作（调度签到 / 切换客户端），所以别在用户明显正操作时杀；
- 构建完直接把 exe 拉起来（`explorer.exe <exe 路径>`）。

更完整的构建坑（cargo PATH、custom-protocol 特性、WebView2 数据目录占用等）
见 `README.md` 的「打包独立 exe」小节。

## 双平台开发规则（Windows + macOS）

> 背景：v0.2.7 起项目开始适配 macOS（历史分支 `feat/macos` 已合入 master），v0.2.9 起双端同版本发布。
> 以下是保证两端一致性的硬规则，新增功能前先读。

### 分支模型

- `master` = 唯一主线，同时包含 Windows + macOS；发版 tag 只打在 master 上，Release workflow 一次出双端包。
- 平台差异以 `docs/PLATFORM-MATRIX.md` 为唯一事实源；改任何一端前先确认表里对应状态。
- 合入 master 前必须在本地跑全量回归（`cargo test --lib` + `npm test` + `npx tsc --noEmit`）确认零漂移。

### 新增功能前先回答一个问题：这个功能碰平台层了吗？

- **没碰**（UI、签到逻辑、积分解析、迁移文件格式……）→ 正常写，天然双端一致；
- **碰了**（凭据加密、客户端路径、进程检测）→ 必须同时提供两个平台的实现，或在
  `docs/PLATFORM-MATRIX.md` 明确标记 ❌ 并在 UI 上隐藏对应入口；
- **禁止在业务代码里散落 `#[cfg(windows)]`**：平台分支只允许出现在
  `src-tauri/src/core/platform/` 与 provider 内部的平台子模块里。

### 平台层现状（`src-tauri/src/core/platform/`）

平台分支的**唯一合法落点**。目前收进来的能力：

| 模块 | 提供 | Windows | macOS |
|---|---|---|---|
| `platform::crypto` | `protect` / `unprotect` / `backend` | DPAPI（`core/dpapi.rs`） | Keychain 主密钥 + AES-256-GCM（密文前缀 `MC1`） |
| `platform::timezone` | `hint()` 系统时区 → IANA | 注册表 + 映射表 | `/etc/localtime` 符号链接 |
| `platform::appdata` | `roaming()` 等应用数据根 | `%APPDATA%` / `%LOCALAPPDATA%` | `~/Library/Application Support` 等 |
| `platform::safe_storage` | Electron safeStorage 密钥获取 | DPAPI 解 `Local State` | 钥匙串 `<App> Safe Storage` + PBKDF2-SHA1 |

**新代码一律调 `platform::*`，不要再直接调 `core::dpapi`**（`dpapi` 现在只是 Windows 实现细节，
`core/os_crypt.rs` 里那一处是唯一例外：它解的是 Chromium 自己的 DPAPI blob）。

**还散落在业务文件里的 cfg**（M2 待收口，改到这些文件时顺手处理，别新增）：

- `core/launcher.rs` —— 客户端 exe 定位、Toolhelp32 进程检测
- `core/wb_session.rs` —— WorkBuddy 登录态解密（借客户端 exe 跑 Electron 脚本）
- `core/chat_sync.rs` —— junction / 符号链接判定
- `core/trae_key.rs` —— 进程内存扫密钥（mac 永久不支持，桩函数已在）

### 本机 mac 开发环境（不走系统代理）

rustup 官方源在国内实测约 50 KB/s，装一次要半小时以上。装工具链用 USTC 镜像：

```bash
export RUSTUP_DIST_SERVER=https://mirrors.ustc.edu.cn/rust-static
export RUSTUP_UPDATE_ROOT=https://mirrors.ustc.edu.cn/rust-static/rustup
sh rustup-init.sh -y --default-toolchain stable --profile minimal --no-modify-path
```

`--no-modify-path` 意味着 PATH 要自己加：`export PATH="$HOME/.cargo/bin:$PATH"`。

### 平台差异的三个已知事实

1. 凭据加密：Windows 用 DPAPI，macOS 用 Keychain（Electron safeStorage 的密钥也在 Keychain）；
2. Trae 会话迁移在 macOS **永久不支持**（SIP 禁止扫进程内存），UI 不显示开关；
3. Windows 上**无法**交叉编译/检查 macOS 目标（依赖的 build 脚本要 mac 的 cc），
   mac 编译验证只能走 CI 的 macos runner 或用户真机——CI 日志里的报错就是权威待办清单。

### 发版清单（打 tag 前后）

1. 版本号：改 `package.json` 后跑 `node scripts/sync-version.mjs`（同步 `tauri.conf.json` / `Cargo.toml` /
   `Cargo.lock` / `package-lock.json`）→ CHANGELOG → `release_notes::NOTES` → 官网 `site/index.html` + `site/announcement.json`；
   CHANGELOG 条目的功能更新末尾附上对应的 PR / issue / 贡献者链接（Markdown 链接写法），
   更新弹窗会渲染成可点击链接，让用户能直接跳转参与；
2. **官网下载直链随版本更新**：`site/index.html` 里搜 `releases/download/v<版本>`（hero 与下载区共 8 处：
   Windows exe + macOS dmg × Gitee/GitHub），另有版本横幅与 `releases/tag/v<版本>` 链接要一起改，不发新版会 404；
3. 打 tag `v<版本>` → Release workflow（Windows + macOS dmg 双平台）→ 核对双更新源 latest 与官网 announcement；
4. 官网镜像站当前托管在 MiniMax Code 站点（`https://2i6tw9xlniltg.space.mcode.cn/`）：改完 `site/` 并推完公告提交后，
   由本地发版流程派发本机 `minimaxcode` Worker 将 `site/` 原地重新部署到该站点（旧 Qoder 站点已停止维护）；
   - **触发时机**：必须在 `Release 双端资产发布成功 → 推送 site/ 公告提交` **全部完成后**才执行；
   - **入口定位与传参**：从 `$env:USERPROFILE\.minimax-code\acp-releases` 按版本号倒序过滤**实际包含 `node_modules\.bin\mcode.cmd`** 的最新目录（避开 `.staging` / `.lock` 残留目录）；Windows 下调用 `mcode.cmd exec` 必须用 **`--input -` 通过标准输入传入多行提示词**（直接作为命令行参数会被 `cmd.exe` 截断在首个换行符），推荐 `--model minimax/MiniMax-M3.1-Flash --permission full --max-steps 5 --timeout 90s`；
   - **防切号串站护栏（强约束）**：本机 MiniMax Code 有多账号且可能自动切号，而 `2i6tw9xlniltg.space.mcode.cn` 绑定在归属账号 **`Skyblueee`（`userID=1w4gAVe2NJRj`）** 下，节点 **`node_id="474860131574062"`**（`/AI生成/CheckinBox-2i6tw9xlniltg`）。派发前必须先读取 `%APPDATA%\MiniMax\minimax-agent-cn-config.json`（仅核对 `sharedUser.userID` / `subUserName`），确认当前登录为 `1w4gAVe2NJRj`；调用 `website_deploy` 时**必须原样传入字符串 `node_id="474860131574062"`、`path="site"`、`source_path="site"`、`project_name="CheckinBox"`**，严禁省略 `node_id` 新建随机 `*.space.mcode.cn` 站点；若当前已切号或部署报错找不到节点，立即中止并提示用户切回 `Skyblueee` 后再部署；
   - **回读验收**：部署完成后带时间戳参数请求 `https://2i6tw9xlniltg.space.mcode.cn/announcement.json?t=<ts>`（避开短时 CDN 缓存），确认 `id` 已更新为 `v<版本>-YYYY-MM-DD`。

### 发版文案与公告规范（CheckinBox 统一模板）

- **`CHANGELOG.md`**（同步供给应用内更新弹窗、更新日志弹窗，以及 Release 正文前半段）：
  - 版本标题固定 `## [<版本>] - YYYY-MM-DD`，紧跟两行速览引用块（应用内 `ReleaseNotes` 会渲染为独立摘要卡）：
    ```markdown
    > **涉及平台**：`平台 A` · `平台 B`　｜　**当前覆盖**：N 个平台
    > **如何升级**：已在用 `v0.3.6+`（Win / macOS）可直接「设置 → 软件更新」一键升级；覆盖安装保留账号池、备注与历史记录。
    ```
  - 常规 / 修复版本用单节 `### 平台与体验更新`；大版本（多平台接入或大改版）拆为 `### 新接入平台`、`### 核心能力与体验`、`### 修复与打磨`、`### 致谢`。
  - 每条采用 `- **平台或模块 · 改动点**（可选：感谢 [@贡献者](...) · [#PR](...)）：一句话说清结果`；**单条不硬折行**（避免应用内弹窗拆成多段），不写选包表格（选包表与未签名放行折叠块由 `.github/workflows/release.yml` 自动拼到 GitHub / Gitee Release 底部）。
- **`release_notes::NOTES`**（升级后首次启动写入应用内铃铛提醒）：
  - 与 `CHANGELOG.md` 保持一致但更精炼（4–6 行，按「新增 / 修复 / 优化 / 说明」分行），支持 Markdown 链接，直说老用户最关心的变化。
- **`site/announcement.json`**（首页顶栏一句话公告，≤ 120 字）：
  - `id` 格式 `v<版本>-YYYY-MM-DD`，`detailsUrl` 指向镜像站 `#download`；
  - `text` 固定结构：`v<版本> 已发布：<2–3 句核心变动，优先点明涉及平台>。直接覆盖安装或在应用内检查更新，账号池与历史记录都会保留`。
- **`site/index.html`**：同步更新顶部 `.release-banner` 文案、`releases/tag/v<版本>` 及全部 8 处 `releases/download/v<版本>` 下载直链。

发版踩过的坑：

- **Gitee 对 GitHub runner 的出口 IP 会返回 403/451**，旧脚本把「回读校验失败」当致命错误，整条 Release 判红、
  后面的「公开 Release」步骤被跳过（v0.3.2 就卡在这）。脚本已改为只有 404/410 才失败，403/451/超时降级为警告；
  真遇到被跳过时手动补：`gh release edit v<版本> --draft=false --latest`（资产在此之前已全部上传完）。
- Gitee 同步若因 `Could not resolve host: gitee.com`、附件上传 `fetch failed` 或海外 runner 限速中断，`sync-gitee-release.mjs` 与
  `git push` 已内置 3 次退避重试（附件上传改走 `node:https` 规避 Node 22 `fetch` 300s `headersTimeout`）；若海外网络仍持续卡顿，
  可直接走本机中转兜底：`npm run release:gitee -- --tag v<版本> --publish`（自动读取已被 `.gitignore` 忽略的本机 `.env.local` 中的 `GITEE_TOKEN`，
  拉取 GitHub Release 产物校验 SHA256、转换 `latest-cn.json`、清代理直连上传 Gitee 并公开 GitHub Release）。若仅需重跑 CI publish job，
  可用 `gh run rerun <run-id> --failed`（复用已上传的 `macos` / `windows` 构建产物，不重编客户端、也不把已公开 Release 置回草稿）。
- 推送 master 会同时触发 `Pages`、`Gitee Mirror`、`CI`；公告（`site/announcement.json`）一旦进 master 就立马上线，
  所以「版本号提交」和「公告提交」要分开，确认要发版时再推公告。


### 设置页布局约定

「说明」块永远是设置页**最后一块**（`wide`，占满整行），后续新增设置项只排在它上面。
