'use strict';

// 构建矩阵：四个产品 → 8 个主产物 + 4 个旧名别名。任何一次改名都必须
// 同时更新客户端识别、安装器复制与发布校验，否则老用户会断更。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { checkBuildMatrix, buildAssetNames, EXPECTED_PROFILES, LEGACY_ALIASES } = require('../check-build-matrix.js');
const profiles = require('../profiles.js');

const repoRoot = path.join(__dirname, '..', '..');

test('四个产品与 12 个发布资产完全匹配', () => {
  const result = checkBuildMatrix();
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.deepEqual(result.profiles.sort(), [...EXPECTED_PROFILES].sort());
  assert.equal(result.assets.length, 12);
  assert.equal(result.linuxAssets.length, 8);
  assert.equal(result.macAssets.length, 4);
  assert.equal(result.allAssets.length, 24);
  assert.equal(new Set(result.allAssets).size, 24, '资产名不能重复');
});

test('AI/CN 必须同时产出新旧两套名字', () => {
  const result = checkBuildMatrix({ version: '9.9.9.9' });
  for (const alias of Object.values(LEGACY_ALIASES)) {
    assert.ok(result.assets.includes(`${alias}-Setup-9.9.9.9.exe`), `${alias} Setup 别名缺失`);
    assert.ok(result.assets.includes(`${alias}-Portable-9.9.9.9.zip`), `${alias} Portable 别名缺失`);
  }
  assert.deepEqual(Object.keys(LEGACY_ALIASES).sort(), ['codedaddycn', 'workdaddyai']);
});

test('资产清单与 BUILD_PRODUCTS/packageNameFor 同源', () => {
  const products = profiles.BUILD_PRODUCTS;
  const names = buildAssetNames(products, '1.2.3');
  for (const id of EXPECTED_PROFILES) {
    assert.equal(products[id].packageName, profiles.packageNameFor(id), `${id}: 包名必须只有一个来源`);
    assert.ok(names.includes(`${products[id].packageName}-Setup-1.2.3.exe`), `${id}: 缺少 Setup`);
    assert.ok(names.includes(`${products[id].packageName}-Portable-1.2.3.zip`), `${id}: 缺少 Portable`);
  }
  assert.equal(names.length, 12);
});

test('非法版本直接判定失败，而不是产出半套资产', () => {
  const result = checkBuildMatrix({ version: 'vNext' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('版本号无效')));
});

test('干净检出没有 release 暂存树时不误报（CI verify 场景）', () => {
  // release/ 被 .gitignore 忽略，CI 在构建前没有暂存树；此时要求暂存副本存在
  // 会让每次推送都卡在构建矩阵校验，发布永远无法开始。
  const missing = path.join(repoRoot, 'release', '.no-staged-tree-' + process.pid);
  const result = checkBuildMatrix({ stagedScriptsDir: missing });
  assert.equal(result.ok, true, result.errors.join('; '));
});

test('BUILD_RUNTIME_FILES 覆盖运行时传递依赖', () => {
  const result = checkBuildMatrix();
  assert.equal(result.ok, true, result.errors.join('; '));
  const files = new Set(profiles.BUILD_RUNTIME_FILES);
  for (const required of ['daemon.js', 'inject.js', 'update-service.js']) {
    assert.ok(files.has(required), `${required} 必须随包发布`);
  }
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'check-powershell.ps1')));
});

test('validateBuildInputs 以仓库根目录为输入，清单相对 scripts/ 解析', () => {
  const repoRoot = path.join(__dirname, '..', '..');
  assert.equal(profiles.validateBuildInputs(repoRoot, 'windows'), true);
  assert.equal(profiles.validateBuildInputs(repoRoot, 'macos'), true);
  assert.equal(profiles.validateBuildInputs(repoRoot, 'linux'), true);
  assert.throws(() => profiles.validateBuildInputs(repoRoot, 'plan9'), /未知构建平台/);
});

test('Linux 包包含运行时 CSS 与自动更新脚本', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'scripts/build-linux-deb.sh'), 'utf8');
  assert.match(source, /cp scripts\/\*\.css/, '必须复制 daemon 运行时读取的 daddy-ui.css');
  assert.match(source, /cp scripts\/\*-linux\.sh/, '必须携带 apply-update-linux.sh 等 Linux 脚本');
  assert.match(source, /daddy-ui\.css/, 'deb 内容校验必须覆盖 daddy-ui.css');
  assert.ok(fs.existsSync(path.join(repoRoot, 'scripts/apply-update-linux.sh')));
});

test('三端分发包都携带 NOTICE 与许可文件', () => {
  const linux = fs.readFileSync(path.join(repoRoot, 'scripts/build-linux-deb.sh'), 'utf8');
  assert.match(linux, /for license_file in NOTICE LICENSE LICENSE\.AGPL-3\.0\.txt/, 'deb 必须复制许可文件');
  assert.match(linux, /usr\/share\/doc\/\$package_name/, 'deb 许可文件应放在 /usr/share/doc/<package>');
  assert.match(linux, /Missing license file/, '交叉打包校验必须覆盖许可文件');
  const mac = fs.readFileSync(path.join(repoRoot, 'scripts/build-mac-dmg.sh'), 'utf8');
  assert.match(mac, /for license_file in NOTICE LICENSE LICENSE\.AGPL-3\.0\.txt/, 'dmg 必须复制许可文件');
  assert.match(mac, /Contents\/Resources\/\$license_file/, 'dmg 许可文件应放在 Contents/Resources');
  const win = fs.readFileSync(path.join(repoRoot, 'scripts/build-win-zip.sh'), 'utf8');
  assert.match(win, /for license_file in NOTICE LICENSE LICENSE\.AGPL-3\.0\.txt/, 'Windows 包必须复制许可文件');
});

test('Windows staging 保留运行期品牌 SVG，只剔除 macOS 专属资产', () => {
  const win = fs.readFileSync(path.join(repoRoot, 'scripts/build-win-zip.sh'), 'utf8');
  assert.doesNotMatch(win, /rm -rf "\$STAGE\/scripts\/assets"/, '不能整目录删除运行期 assets');
  assert.match(win, /assets\/workdaddy-logo\.svg assets\/workbuddy-buddy-mark\.svg/, '运行期品牌 SVG 必须进入硬校验');
  assert.match(win, /assets\/workdaddy-app-icon-source\.svg/, '面板图标源必须进入硬校验');
  assert.match(win, /WorkDaddy\.icns/, '只剔除 macOS 图标');
  assert.match(win, /macos-dmg-background\.svg/, '只剔除 macOS DMG 背景');
  assert.match(win, /rm -rf "\$STAGE\/scripts\/assets\/dmg-layout"/, '只剔除 macOS dmg-layout');
});

test('四产品三端图标进入构建，面板内嵌图标与源文件同步', () => {
  const iss = fs.readFileSync(path.join(repoRoot, 'scripts/win/workdaddy.iss'), 'utf8');
  assert.ok(iss.includes('SetupIconFile={#StageRoot}\\scripts\\{#IconFile}'), '安装器必须使用产品图标');
  assert.ok(iss.includes('UninstallDisplayIcon={app}\\scripts\\{#PackageName}-{#AppVersion}.ico'), '卸载项必须显示产品图标');
  const installer = fs.readFileSync(path.join(repoRoot, 'scripts/build-win-installer.ps1'), 'utf8');
  assert.match(installer, /\$iconBase = \$launcherFileName -replace/, '安装器必须按产品选择同名图标');
  const ps1 = fs.readFileSync(path.join(repoRoot, 'scripts/install-win.ps1'), 'utf8');
  for (const name of ['WorkDaddy.ico', 'WorkDaddyAI.ico', 'CodeDaddyCN.ico', 'CodeDaddy.ico']) {
    assert.ok(ps1.includes(name), `install-win.ps1 缺少产品图标 ${name}`);
  }
  const winZip = fs.readFileSync(path.join(repoRoot, 'scripts/build-win-zip.sh'), 'utf8');
  assert.match(winZip, /rm -f "\$STAGE\/scripts\/WorkDaddy-1\.2\.23\.ico"/, '打包必须移除旧版回退图标');
  assert.match(winZip, /cp "\$NATIVE_LAUNCHER" "\$DIR\/WorkDaddyLauncher\.exe"/, '构建必须同步根目录启动器');
  const linux = fs.readFileSync(path.join(repoRoot, 'scripts/build-linux-deb.sh'), 'utf8');
  assert.match(linux, /gtk-update-icon-cache/, 'deb 安装后必须刷新图标缓存');
  assert.match(linux, /apps\/' \+ package_name \+ '\.png' not in names/, 'deb 内容校验必须覆盖桌面图标');
  const mac = fs.readFileSync(path.join(repoRoot, 'scripts/build-mac-dmg.sh'), 'utf8');
  assert.match(mac, /Set :CFBundleIconFile AppIcon/, 'dmg 必须把 Info.plist 图标名统一为 AppIcon');
  assert.match(mac, /缺少 AppIcon\.icns/, 'dmg 必须校验图标文件存在');
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/release-windows.yml'), 'utf8');
  assert.match(workflow, /缺少应用图标/, 'CI 必须校验 dmg 内的应用图标');
  const inject = fs.readFileSync(path.join(repoRoot, 'scripts/inject.js'), 'utf8');
  const embedded = inject.match(/class="wbs-about-logo" src="data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)"/);
  assert.ok(embedded, '面板关于页缺少内嵌图标');
  // Windows 检出的 SVG 带 CRLF，内嵌 base64 保持仓库的 LF；比较前统一换行。
  const iconSource = fs.readFileSync(path.join(repoRoot, 'scripts/assets/workdaddy-app-icon-source.svg'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(
    Buffer.from(embedded[1], 'base64').toString().replace(/\r\n/g, '\n'),
    iconSource,
    '面板内嵌图标必须与图标源一致'
  );
});

test('macOS 无预置壳时用模板生成可构建应用', () => {
  const dir = path.join(repoRoot, 'scripts/macos-app-shell');
  assert.ok(fs.statSync(path.join(dir, 'Info.plist')).isFile());
  const launcher = fs.readFileSync(path.join(dir, 'launcher'), 'utf8');
  assert.match(launcher, /^PROFILE="workbuddy-cn"$/m);
  assert.match(launcher, /discover_workdaddy_workbuddy_app\(\) \{/);
  assert.match(launcher, /is_workbuddy_cdp\(\) \{/);
  assert.match(launcher, /TARGET_APP_BUNDLE=/);
  assert.match(launcher, /nohup "\$NODE_BIN" "\$SCRIPTS_DIR\/daemon\.js"/);
});
