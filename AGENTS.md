# AGENTS.md

本文件约束在本仓库（GitHub：`aoaostar/workdaddy`）工作的自动化代理与贡献者。

## 每次修改后必须自动编译并提交

每次完成代码或文档修改后，按以下顺序执行，不要留下未提交的改动：

1. **编译与校验**（每次修改后必须执行，任一步失败先修复再继续）：
   - 语法检查：对改动脚本执行 `node --check <file>`，并执行全量 tracked JS 语法检查（与 CI 的 `Check tracked JavaScript syntax` 一致）。
   - 门禁：`node scripts/check-release-config.js`、`node scripts/check-build-matrix.js`、`node scripts/check-test-inventory.js`、`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-powershell.ps1`。
   - 单元测试：`node --test --test-timeout=120000 scripts/test/*.test.js`。
   - 编译/构建产物：
     - 原生启动器：`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/build-windows-native.ps1`（需要 Go 1.24+，可用 `-GoPath <go.exe>` 指定；Windows PowerShell 5.1 读取无 BOM 的 UTF-8 脚本会解码失败，请用 `pwsh`），生成 `scripts/WorkDaddyLauncher.exe`（构建产物不入库）。
     - 便携包 / 安装包：`WORKDADDY_BUILD_PROFILE=<profile> bash scripts/build-win-zip.sh`、`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/build-win-release.ps1 -Version <版本>`（完整构建需要 Git Bash、Python、Go、Inno Setup 6）；Linux / macOS 分别在对应平台运行 `scripts/build-linux-deb.sh` / `scripts/build-mac-dmg.sh`。
     - 若本机缺少 Inno Setup、Go 或可用 Python 等工具链导致完整安装包无法构建，必须至少完成语法检查、门禁、单元测试与可执行的编译步骤（例如原生启动器编译），并在给用户的回复中明确写出哪些构建步骤因缺少工具链未执行，不得静默跳过或声称已完成完整构建。
2. **提交到仓库**：
   - 全部检查通过后立即执行 `git add -A && git commit -m "<type>(<scope>): <摘要>"`（提交信息说明改动与验证结果），并推送到本仓库 `origin`（`aoaostar/workdaddy`）当前分支，保持工作区干净。
   - 不提交 `release/`、`scripts/runtime/`、`scripts/WorkDaddyLauncher.exe` 等被 `.gitignore` 忽略的构建产物。
   - 不在仓库中引用旧仓库地址；仓库链接、更新检查、安装器与发布脚本统一指向 `aoaostar/workdaddy`。

## 项目约束速查

- 运行时唯一来源是 `scripts/`，不要直接修改 `release/` 产物。
- 新增运行时模块必须加入 `scripts/profiles.js` 的 `BUILD_RUNTIME_FILES`。
- 测试文件只允许放在 `scripts/test/` 顶层且以 `.test.js` 结尾；测试文件数量基线在 `scripts/test/ci-pipeline.test.js`，增删测试需同步更新基线与断言。
- 界面文案只写状态、数值与操作，不带解释句；英文翻译同步写入 `scripts/inject.js` 的 `WBS_I18N_EN`。
- 版本发布说明写在 `docs/releases/v<版本>.md`，格式为 `# v<版本>` 下的 `## 更新` 与 `## 修复` 两个板块。
- 版本号、README 当前版本与 `DAEMON_BUILD_ID`、构建示例版本必须保持一致（由 `scripts/check-release-config.js` 校验）。
- `node --test --test-timeout=120000 scripts/test/*.test.js` 全量通过是提交的最低要求。
