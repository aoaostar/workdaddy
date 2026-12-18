# WorkDaddy-M87

**给 WorkDaddy / CodeDaddy 的独立桌面面板**：多账号切换、会话同步、签到与自动化、主题外观和电脑管理都在一个窗口里。四个产品共用一套面板，分别适配 WorkBuddy、WorkBuddy AI、WorkBuddy Code CN（原 CodeBuddy CN）与 WorkBuddy Code（原 CodeBuddy）。

![version](https://img.shields.io/badge/version-5.2.0.23-2f6feb) ![license](https://img.shields.io/badge/license-AGPL--3.0--or--later-3fb950) ![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)

> **非官方开源项目**：WorkDaddy-M87 是 WorkDaddy / CodeDaddy 桌面端增强工具的社区维护版，与 WorkBuddy、WorkBuddy Code 官方及其团队无隶属关系，也未经其背书或赞助。项目以独立桌面应用运行面板，不向官方客户端注入脚本，不修改官方安装包；账号、会话与配置全部保存在本机。WorkBuddy、CodeBuddy 及相关名称、标识与资源归其权利人所有。

[**下载最新版**](https://github.com/aoaostar/workdaddy/releases) · [CLI 插件](#官方-codebuddy-cli-插件) · [常见问题](#常见问题) · [开发与构建](#开发与构建)

- 仓库 [aoaostar/workdaddy](https://github.com/aoaostar/workdaddy)
- 当前版本：`5.2.0.23`（`DAEMON_BUILD_ID = release-5.2.0.23-github-only-source`）
- 支持平台：Windows 10/11、macOS 11+、Linux amd64 / arm64
- 支持产品：Workbuddy、Workbuddy国际版、Workbuddy Code、Workbuddy Code国际版、Workbuddy Code CLI

| 账号面板 | 会话连接图 |
| --- | --- |
| ![账号面板](docs/screenshots/panel-accounts.png) | ![会话连接图](docs/screenshots/connection-graph.png) |

## 能做什么

| 方向 | 能力 |
| --- | --- |
| **主题与外观** | 浅色 / 深色 / 毛玻璃；WorkDaddy 另提供经典与六套配色；毛玻璃主题支持壁纸、文件夹随机轮换、背景蒙版与背景模糊；自定义图标、低负载模式、中英文切换 |
| **账号面板** | 面板内直接切换、无需重启；扫码登录、加密备份与迁移导入、账号健康与签到状态、积分汇总、排序、备注与账号脱敏 |
| **会话同步** | 关闭 / 同步会话 / 共享会话池；连接图、自动同步、删除同步、跨账号复制、会话搜索与加密导出导入 |
| **自动化** | 静默签到、连续登录奖励、派猫猫旅行模板，按产品能力提供；定时调度、全局账号范围、纯 HTTP 与本地状态任务、公开任务发现与导入导出 |
| **电脑与更新** | 允许 / 持续禁止 / 会话结束后自动睡眠；存储占用统计与预览清理；本仓库 GitHub Releases 更新、SHA-256 校验、Windows 轻量运行时更新 |

## 独立应用

5.2.0.22 起面板由本机守护进程直接提供，以独立应用窗口运行，启动器在后台拉起对应官方客户端

Windows 使用原生启动器内嵌 WebView2，macOS 与 Linux 使用系统 Chromium 内核浏览器的应用窗口模式，没有可用浏览器时回退默认浏览器

**覆盖升级**：安装目录、数据目录与资产命名保持不变，覆盖安装或解压覆盖后原有账号、备份、会话与配置继续沿用；凭据已被服务端判定失效的账号按提示重新登录即可。5.2.0.22 更换了启动器，只发布完整安装包，从更早版本升级请用 Setup 覆盖安装。

## 下载与安装

- **GitHub Releases**：[下载安装包](https://github.com/aoaostar/workdaddy/releases)

| 平台 | 安装包 |
| --- | --- |
| Windows 10/11 | Setup 安装版与 Portable 便携版，4 个产品共 8 个文件；另附 4 个 Runtime 轻量更新包 |
| macOS 11+ | dmg，4 个产品 |
| Linux amd64 / arm64 | deb，仅 GitHub 发布，4 个产品 |

安装包按「产品 + 区域」命名：`WorkDaddy-CN-*`、`WorkDaddy-AI-*`、`CodeDaddy-CN-*`、`CodeDaddy-AI-*`，macOS 与 Linux 使用对应小写名称，每个产品只有一套文件。

下载后先核对 `SHA256SUMS.txt`：Windows 用 `(Get-FileHash .\安装包文件名 -Algorithm SHA256).Hash`，macOS / Linux 用 `sha256sum 安装包文件名`。**Windows 与 macOS 安装包未签名**，首次运行可能被 SmartScreen 或系统拦截，确认来自发布页并核对摘要后继续；macOS 提示应用已损坏时可执行 `xattr -dr com.apple.quarantine /Applications/WorkDaddy.app`。

Windows 5.2.0.20 起支持轻量运行时更新：清单提供 `runtime` 包时只替换运行文件并重启服务，失败自动回滚并改用完整安装包。5.2.0.22 更换启动器，该版本只发布完整安装包；5.2.0.23 起恢复轻量更新。

数据目录按产品独立保存，位于系统应用数据根目录下：WorkDaddy 为 `WorkDaddy/`，WorkDaddy AI 为 `WorkDaddy/profiles/workbuddy-ai/`，CodeDaddy CN 为 `WorkDaddy/profiles/codebuddy-cn/`，CodeDaddy 为 `WorkDaddy/profiles/codebuddy-intl/`；环境变量 `WBSWITCH_DATA_DIR` 可指定自定义目录。

## 快速上手

1. **安装并启动**：安装并启动 WorkDaddy，确保对应官方客户端已安装
2. **登录账号**：首次使用在官方客户端内正常登录
3. **添加账号**：在面板账号页点击`登录新账号`，按提示在客户端登录页扫码，完成后自动加入并切换
4. **打开面板**：启动 WorkDaddy 即打开独立应用窗口，账号、主题、会话、自动化、电脑与关于页签在窗口中直接使用

## 官方 CodeBuddy CLI 插件

在官方 `codebuddy` 命令行里使用 `/check` `/switch` `/limits` `/history`，自带每日自动签到，无需打开 CodeDaddy 客户端；**仅支持国内版官方 CLI**。需要 Node.js 18+，并已安装且登录过 WorkDaddy 或 CodeDaddy CN。下载 Release 安装包或便携包即可一键安装，无需克隆仓库。

| 命令 | 说明 |
| --- | --- |
| `/check` | 为全部账号一键签到，或只签指定账号，输出签到报告与汇总，含今日消耗与限流状态 |
| `/switch` | 列出账号并切换，也可直接指定账号 |
| `/limits` | 查看各账号限流模型、解除时间与剩余倒计时 |
| `/history` | 查看近 7、30、90 天积分消耗图表 |
| `/wdd` | 查看插件命令用法 |
**Windows PowerShell**：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/aoaostar/workdaddy/main/scripts/install-codebuddy-cli-plugin.ps1 | iex"
```

**macOS / Linux**：

```bash
curl -fsSL https://raw.githubusercontent.com/aoaostar/workdaddy/main/scripts/install-codebuddy-cli-plugin.sh | bash
```

在便携包或客户端安装目录内运行命令时会自动使用包内桥接脚本，也可设置环境变量 `WDD_BRIDGE` 指定 `scripts/codebuddy-cli-bridge.js` 路径

卸载时设置 `WDD_UNINSTALL=1`

重新执行安装命令或运行 `bash scripts/install-codebuddy-cli-plugin.sh --uninstall`

插件随客户端更新自动升级，`WDD_AUTO_UPDATE=0` 可关闭。源码用户可双击根目录 `Install-CodeBuddy-Plugin.cmd`，或执行 `node scripts/codebuddy-cli-plugin-install.js`

## 安全与隐私

- **本机通信**：面板由本机守护进程通过回环地址提供，在独立应用窗口中显示，不修改官方安装包
- **本地存储**：账号、会话、配置与备份仅保存在本机数据目录，不上传云端
- **加密备份**：账号导出文件包含登录凭据，请妥善保存
- **使用风险**：自动签到、自动化任务与账号切换会代替用户执行部分操作，请自行评估使用风险并遵守相关服务条款
- **匿名使用统计**：默认开启，可在关于页关闭，关闭后立即停止上传并清空待发队列，详见[匿名使用统计](#匿名使用统计)

## 匿名使用统计
统计匿名安装标识、产品、版本、系统、语言与主题、每日活跃、页签点击与功能使用次数

不包含账号、会话、提示词、文件路径与内容；安装标识为随机生成，可在关于页随时关闭统计

**仅用于后续功能优化优先级与开发优先级**


## 常见问题

- **同步会话与共享会话池模式**：推荐使用共享会话池，一份物理副本便捷极速切换账号，同步会话适合多种特殊需求用户，可用可视化会话连接图进行复杂同步操作

- **账号显示身份过期、凭据已吊销或 401 Authentication required 3004**：当前凭据已失效，请重新登录该账号；旧版无感登录签发的无设备绑定凭据会直接提示失效，重新登录换新链后自动恢复。同一账号在每个产品分别登录一次，两台设备不要共用同一份导出，否则可能整条登录链被吊销

- **升级到独立应用后，以前的增强按钮和小窗去哪了**：不再提供免打扰、灵感暂存、消息索引、快捷短语、分支会话、悬浮机器人、daddy 小窗与会话指标，详见[独立应用](#独立应用)

- **导出账号怎么选、换电脑如何迁移**：迁移导出包含登录凭据，用于换电脑或重装，导入后请在旧设备停用这些账号；导出设置不含登录凭据，可同步账号备注、排序、主账号、签到自动化开关、自动续期、语言与外观偏好到多台设备，并可附带本机自建自动化任务，导入后默认停用、相同 ID 跳过；导入前会显示变更预览并确认。换电脑也可退出客户端与 WorkDaddy 后复制对应产品数据目录

- **两台电脑如何同时使用同一批账号**：每台设备各自官方登录，不要共用迁移导出；自动签到与自动化任务只在一台设备开启，积分与云端会话跟随账号共享

- **四个产品可以同时安装吗**：可以，数据目录相互独立；国内版与国际版登录互不通用，各产品账号池独立，同一官方账号需在每个产品分别登录一次

- **WorkBuddy AI 国际版能自动领每日积分吗**：可以。国际版已上线每日签到领积分

- **命令行如何使用账号积分**：全局安装的 `codebuddy` 可直接运行；复用 CodeDaddy 登录态时，设置 `CODEBUDDY_AUTH_FILE_PATH=%APPDATA%\WorkDaddy\profiles\codebuddy-cn\native-current.info` 后再启动 `codebuddy`；需要长期并行使用时请在 CLI 内执行 `/login` 独立登录

## 反馈与贡献

- **问题反馈**：[GitHub Issues](https://github.com/aoaostar/workdaddy/issues)
- **问题信息**：请附版本号、系统版本、问题现象与复现步骤，日志与截图请先去除账号、token、cookie 等敏感信息
- **参与贡献**：欢迎提交 Pull Request；如果这个项目对你有帮助，欢迎 Star 支持

## 许可与声明

项目沿用 **GNU Affero General Public License v3.0 or later** 许可，AGPL 全文见 [LICENSE](LICENSE) 与 [LICENSE.AGPL-3.0.txt](LICENSE.AGPL-3.0.txt)，原上游许可声明与第三方归属见 [NOTICE](NOTICE)。

本项目为非商业开源项目，安装包与源码免费提供，不销售安装包或商业授权。与官方无隶属关系，相关商标与资源归其权利人所有，请自行评估使用风险并遵守服务条款。

## 开发与构建

要求 **Node.js 22 或更高版本**，四个产品对应构建 profile：`workbuddy-cn`、`workbuddy-ai`、`codebuddy-cn`、`codebuddy-intl`。

<details>
<summary>门禁检查、测试与构建命令</summary>

**语法与门禁检查**：

```powershell
node --check scripts/daemon.js
node --check scripts/inject.js
node --check scripts/win-launcher.js
node scripts/check-release-config.js
node scripts/check-build-matrix.js
node scripts/check-test-inventory.js
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-powershell.ps1
```

**运行测试**：

```bash
node --test --test-timeout=120000 scripts/test/*.test.js
```

**构建 Windows 发布包**：

```powershell
powershell -File scripts/build-windows-native.ps1
powershell -File scripts/build-win-release.ps1 -Version 5.2.0.23
```

**单产品与其它平台构建**：

```bash
WORKDADDY_BUILD_PROFILE=codebuddy-cn bash scripts/build-win-zip.sh
bash scripts/build-linux-deb.sh
bash scripts/build-mac-dmg.sh
```

发布说明写在 `docs/releases/v<版本>.md`，包含更新与修复两节

- **自动编译并提交**：每次修改后都必须自动执行语法检查、门禁、单元测试与可用的编译/构建步骤，全部通过后立即提交并推送到本仓库；具体流程与工具链缺失时的处理方式见 `AGENTS.md`。
- 版本发布说明写在 `docs/releases/v<版本>.md`（`# v<版本>` 下仅 `## 更新` 与 `## 修复` 两个板块）。
- 仓库链接、更新检查、安装器与发布脚本统一指向本仓库 `aoaostar/workdaddy`，不要引入旧仓库或第三方仓库地址。
- 发布流水线只发布 GitHub Release，不使用任何镜像仓库或第三方发布渠道。

</details>
