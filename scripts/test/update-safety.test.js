'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const {
  UPDATE_STAGES,
  UPDATE_STAGE_TIMEOUT_MS,
  UPDATE_ATTEMPT_TIMEOUT_MS,
  UPDATE_ATTEMPT_RECEIPT_PREFIX,
  createUpdateAttempt,
  transitionUpdateAttempt,
  failUpdateAttempt,
  getUpdateAttemptTiming,
  getUpdateAttemptProgress,
  isUpdateAttemptActive,
  parseUpdateAttemptReceipts,
  selectReleaseAsset,
} = require('../update-service.js');

const root = path.join(__dirname, '..');
// Windows CI 按 core.autocrlf 把仓库检出成 CRLF；源码断言统一换行后再比较，
// 否则按 \n 写的正则会在 CI 上匹配不到，整个测试文件在加载期就失败。
function readSource(...segments) {
  return fs.readFileSync(path.join(root, ...segments), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}
const daemon = readSource('daemon.js');
const downloaderBlock = daemon.match(/function downloadUrlToFile\([\s\S]*?\n}\n\nfunction downloadUpdateWindows/);
assert.ok(downloaderBlock, 'shared update downloader must exist');
const downloaderSource = downloaderBlock[0].replace(/\n\nfunction downloadUpdateWindows$/, '');

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-update-safety-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeHttps(responses) {
  const calls = [];
  return {
    calls,
    get(url, options, callback) {
      calls.push(url);
      const request = new EventEmitter();
      request.setTimeout = () => {};
      request.destroy = () => {};
      const response = responses.shift();
      assert.ok(response, 'unexpected download request: ' + url);
      process.nextTick(() => {
        const stream = new PassThrough();
        stream.statusCode = response.statusCode || 200;
        stream.headers = response.headers || {};
        callback(stream);
        if (response.stall) return;
        stream.end(response.body || Buffer.alloc(0));
      });
      return request;
    },
  };
}

function loadDownloader(https) {
  const sandbox = {
    fs,
    path,
    URL,
    require: (name) => {
      assert.equal(name, 'https');
      return https;
    },
    DAEMON_VERSION: 'test',
    UPDATE_STALL_TIMEOUT: 90000,
    UPDATE_MAX_DOWNLOAD_BYTES: 500 * 1024 * 1024,
    validateAssetUrl: (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:' && ['github.com', 'objects.githubusercontent.com', 'gitee.com'].includes(parsed.hostname);
      } catch (_) { return false; }
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(downloaderSource + '\nthis.download = downloadUrlToFile;', sandbox);
  return sandbox.download;
}

test('shared downloader follows only whitelisted redirects and writes the final body', async t => {
  const dir = temporaryDir(t);
  const dest = path.join(dir, 'asset.part');
  const https = fakeHttps([
    { statusCode: 302, headers: { location: 'https://objects.githubusercontent.com/asset' } },
    { body: Buffer.from('verified-package') },
  ]);
  const result = await loadDownloader(https)('https://github.com/release/asset', dest);
  assert.equal(result.size, 16);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'verified-package');
  assert.equal(https.calls.length, 2);
});

test('shared downloader rejects an off-allowlist redirect before making a second request', async t => {
  const dir = temporaryDir(t);
  const dest = path.join(dir, 'asset.part');
  const https = fakeHttps([{ statusCode: 302, headers: { location: 'https://evil.example/asset' } }]);
  await assert.rejects(loadDownloader(https)('https://github.com/release/asset', dest), /白名单/);
  assert.equal(https.calls.length, 1);
  assert.equal(fs.existsSync(dest), false);
});

test('shared downloader enforces the byte limit while streaming and removes the partial', async t => {
  const dir = temporaryDir(t);
  const dest = path.join(dir, 'asset.part');
  const https = fakeHttps([{ body: Buffer.alloc(32, 1) }]);
  await assert.rejects(loadDownloader(https)('https://github.com/release/asset', dest, { maxBytes: 8 }), /大小限制/);
  assert.equal(fs.existsSync(dest), false);
});

test('shared downloader removes a zero-byte response instead of leaving a partial', async t => {
  const dir = temporaryDir(t);
  const dest = path.join(dir, 'asset.part');
  const https = fakeHttps([{ body: Buffer.alloc(0) }]);
  await assert.rejects(loadDownloader(https)('https://github.com/release/asset', dest, { maxBytes: 8 }), /下载文件为空/);
  assert.equal(fs.existsSync(dest), false);
});

test('shared downloader rejects oversized content-length before writing a body', async t => {
  const dir = temporaryDir(t);
  const dest = path.join(dir, 'asset.part');
  const https = fakeHttps([{ headers: { 'content-length': '64' }, body: Buffer.alloc(64) }]);
  await assert.rejects(loadDownloader(https)('https://github.com/release/asset', dest, { maxBytes: 8 }), /大小限制/);
  assert.equal(fs.existsSync(dest), false);
});

test('macOS download path reuses the bounded downloader and requires SHA-256 for every source', () => {
  assert.match(daemon, /return downloadUrlToFile\(updateState\.dmgUrl, tempTarget/);
  assert.doesNotMatch(daemon, /Gitee 镜像未提供 SHA-256 跳过完整性校验/);
  assert.match(daemon, /if \(!expectSha\) \{\s*\/\/ GitHub 与 Gitee 镜像都必须提供可信摘要/);
});

test('offline update cache accepts both old and new SHA-256 field names', () => {
  assert.match(daemon, /normalizeAssetSha256\(c\.dmgSha256\) \|\| normalizeAssetSha256\(c\.assetSha256\)/);
  assert.match(daemon, /dmgSha256: updateState\.dmgSha256/);
  assert.match(daemon, /updateState\.dmgSha256 = cache\.dmgSha256 \|\| cache\.assetSha256/);
  const updateService = readSource('update-service.js');
  assert.match(updateService, /'gitee\.com'/);
  assert.match(updateService, /hostname\.endsWith\('\.gitee\.com'\)/);
});

test('Windows release assets accept both current and legacy product names', () => {
  const legacyRelease = {
    tag_name: 'v5.2.0.5',
    assets: [
      { name: 'WorkDaddy-AI-Setup-5.2.0.5.exe', browser_download_url: 'https://github.com/aoaostar/workdaddy/releases/download/v5.2.0.5/WorkDaddy-AI-Setup-5.2.0.5.exe' },
      { name: 'WorkDaddy-AI-Portable-5.2.0.5.zip', browser_download_url: 'https://github.com/aoaostar/workdaddy/releases/download/v5.2.0.5/WorkDaddy-AI-Portable-5.2.0.5.zip' },
      { name: 'CodeDaddy-CN-Setup-5.2.0.5.exe', browser_download_url: 'https://github.com/aoaostar/workdaddy/releases/download/v5.2.0.5/CodeDaddy-CN-Setup-5.2.0.5.exe' },
      { name: 'CodeDaddy-CN-Portable-5.2.0.5.zip', browser_download_url: 'https://github.com/aoaostar/workdaddy/releases/download/v5.2.0.5/CodeDaddy-CN-Portable-5.2.0.5.zip' },
    ],
  };
  assert.equal(selectReleaseAsset(legacyRelease, { profileId: 'workbuddy-ai' }).name, 'WorkDaddy-AI-Setup-5.2.0.5.exe');
  assert.equal(selectReleaseAsset(legacyRelease, { profileId: 'workbuddy-ai', portable: true }).name, 'WorkDaddy-AI-Portable-5.2.0.5.zip');
  assert.equal(selectReleaseAsset(legacyRelease, { profileId: 'codebuddy-cn' }).name, 'CodeDaddy-CN-Setup-5.2.0.5.exe');
  assert.equal(selectReleaseAsset(legacyRelease, { profileId: 'codebuddy-cn', portable: true }).name, 'CodeDaddy-CN-Portable-5.2.0.5.zip');

  const currentRelease = {
    tag_name: 'v5.2.0.8',
    assets: [
      { name: 'workdaddyai-Setup-5.2.0.8.exe', browser_download_url: 'https://github.com/aoaostar/workdaddy/releases/download/v5.2.0.8/workdaddyai-Setup-5.2.0.8.exe' },
      { name: 'codedaddycn-Portable-5.2.0.8.zip', browser_download_url: 'https://github.com/aoaostar/workdaddy/releases/download/v5.2.0.8/codedaddycn-Portable-5.2.0.8.zip' },
    ],
  };
  assert.equal(selectReleaseAsset(currentRelease, { profileId: 'workbuddy-ai' }).name, 'workdaddyai-Setup-5.2.0.8.exe');
  assert.equal(selectReleaseAsset(currentRelease, { profileId: 'codebuddy-cn', portable: true }).name, 'codedaddycn-Portable-5.2.0.8.zip');

  const dmgRelease = {
    tag_name: 'v5.2.0.5',
    assets: [
      { name: 'workdaddyai-5.2.0.5.dmg', browser_download_url: 'https://github.com/aoaostar/workdaddy/releases/download/v5.2.0.5/workdaddyai-5.2.0.5.dmg' },
      { name: 'WorkDaddy-AI-5.2.0.5.dmg', browser_download_url: 'https://github.com/aoaostar/workdaddy/releases/download/v5.2.0.5/WorkDaddy-AI-5.2.0.5.dmg' },
    ],
  };
  assert.equal(selectReleaseAsset(dmgRelease, { profileId: 'workbuddy-ai', dmg: true }).name, 'workdaddyai-5.2.0.5.dmg');
});

test('Linux release assets select the matching product and Debian architecture', () => {
  const base = 'https://github.com/aoaostar/workdaddy/releases/download/v5.2.0.8/';
  const release = {
    tag_name: 'v5.2.0.8',
    assets: [
      { name: 'WorkDaddy_5.2.0.8_amd64.deb', browser_download_url: base + 'WorkDaddy_5.2.0.8_amd64.deb' },
      { name: 'WorkDaddy_5.2.0.8_arm64.deb', browser_download_url: base + 'WorkDaddy_5.2.0.8_arm64.deb' },
      { name: 'WorkDaddy-AI_5.2.0.8_amd64.deb', browser_download_url: base + 'WorkDaddy-AI_5.2.0.8_amd64.deb' },
      { name: 'CodeDaddy-CN_5.2.0.8_arm64.deb', browser_download_url: base + 'CodeDaddy-CN_5.2.0.8_arm64.deb' },
    ],
  };
  assert.equal(selectReleaseAsset(release, { profileId: 'workbuddy-cn', deb: true, arch: 'x64' }).name, 'WorkDaddy_5.2.0.8_amd64.deb');
  assert.equal(selectReleaseAsset(release, { profileId: 'workbuddy-cn', deb: true, arch: 'arm64' }).name, 'WorkDaddy_5.2.0.8_arm64.deb');
  assert.equal(selectReleaseAsset(release, { profileId: 'workbuddy-ai', deb: true, arch: 'x64' }).name, 'WorkDaddy-AI_5.2.0.8_amd64.deb');
  assert.equal(selectReleaseAsset(release, { profileId: 'codebuddy-cn', deb: true, arch: 'aarch64' }).name, 'CodeDaddy-CN_5.2.0.8_arm64.deb');
  assert.equal(selectReleaseAsset(release, { profileId: 'workbuddy-ai', deb: true, arch: 'arm64' }), null, '不能把国内版 deb 当成 AI 安装包');
  assert.equal(selectReleaseAsset(release, { profileId: 'workbuddy-cn', deb: true }), null, '缺少架构时不能猜');
});

test('Linux updater installs the verified deb and restarts the new daemon', () => {
  assert.doesNotMatch(daemon, /当前平台（Linux）暂不支持自动更新/, 'Linux 不能再直接拒绝更新');
  assert.match(daemon, /if \(IS_LINUX\) \{\n\s*const asset = selectReleaseAsset\(rel, \{ profileId: PROFILE\.id, deb: true, arch: process\.arch \}\);/);
  assert.match(daemon, /const debPath = path\.join\(UPDATE_DIR, updatePrefix \+ updateState\.latest \+ '\.deb'\)/);
  assert.match(daemon, /spawn\('bash', \[\n\s*scriptPath, debPath, PROFILE\.id, DATA_DIR/);
  assert.match(daemon, /scriptPath, debPath, PROFILE\.id, DATA_DIR, String\(ACTUAL_PORT\), applyLog, attempt\.id, __dirname, checked\.digest/,
    '必须把已校验的 SHA-256 传给安装脚本');
  const apply = readSource('apply-update-linux.sh');
  assert.match(apply, /pkexec "\$BASH_BIN" -c "\$code" bash "\$DEB"/, '优先走 PolicyKit 图形授权');
  assert.match(apply, /declare -f root_install/, 'root 侧逻辑必须取自内存而不是用户可写脚本文件');
  assert.match(apply, /sha256sum -- "\$stage\/package\.deb"/, 'root 侧必须复核复制后的安装包摘要');
  assert.match(apply, /if \[ "\$actual" != "\$expect" \]; then/, '摘要不一致必须拒绝安装');
  assert.match(apply, /declare -f root_restore/, '回滚也必须走 root 侧内存代码');
  assert.match(apply, /pkexec "\$BASH_BIN" -c "\$code" bash "\$ROLLBACK_TAR"/, '回滚经 bash -c 执行内存代码');
  assert.match(apply, /case "\$first" in\n\s*-\|d\)/, '回滚包只允许普通文件与目录');
  assert.doesNotMatch(apply, /local deb="\$1" expect="\$2" dpkg_bin="\$3" stage/, 'stage 必须是全局变量，否则 EXIT trap 清理无效');
  assert.match(apply, /非法上级目录条目/, '回滚包必须校验条目，拒绝 .. 路径');
  assert.match(apply, /sudo -n true/, '无图形会话时允许免密 sudo');
  assert.match(apply, /setsid nohup env/, '安装后必须脱离旧 daemon 启动新版');
  assert.match(apply, /WBSWITCH_PROFILE="\$PROFILE"/, '重启时必须沿用原 profile');
  assert.match(apply, /WBSWITCH_DATA_DIR="\$DATA_DIR"/, '重启时必须沿用原数据目录');
});

test('Windows update check tries Gitee first, then GitHub with the same sticky source order', () => {
  assert.match(daemon, /const order = updateSourceOrder\(\);/);
  assert.match(daemon, /const UPDATE_SOURCES = \[\s*\{ id: 'gitee'/, '国内加速源必须排在第一位');
  assert.match(daemon, /const mirror = list\.find\(\(s\) => s\.id === 'gitee'\)/, 'Gitee 可用时必须固定优先');
  assert.match(daemon, /const sticky = rest\.find/, '其余源仍按上次成功的粘性源补齐');
  assert.match(daemon, /httpsGet\(source\.api\)/);
  assert.match(daemon, /httpsGetPowerShell\(source\.api, UPDATE_REQ_TIMEOUT\)/);
  assert.match(daemon, /source=\$\{updateState\.source\}/);
  assert.match(daemon, /WBSWITCH_GITEE_REPO/);
});

test('Windows update probes the real profile port family and persisted port', () => {
  const apply = readSource('apply-update.ps1');
  assert.match(apply, /47832, 17832, 27832, 37832/);
  assert.match(apply, /ui-port\.json/);
  assert.doesNotMatch(apply, /\(\[int\]\$Port \+ 1\)/);
});

test('Windows process boundary allows all four products without weakening path checks', () => {
  const boundary = readSource('windows-process-boundary.ps1');
  assert.match(boundary, /\^\(\?i:WorkBuddy\|WorkBuddyAI\|CodeBuddy CN\|CodeBuddy\)\\\.exe\$/);
  assert.match(boundary, /Assert-SameProcessOwner/);
  assert.match(boundary, /Resolve-StrictWindowsPath/);
});

test('manual Setup keeps a pre-install backup and restores it on incomplete installation', () => {
  const installer = readSource('win', 'workdaddy.iss');
  assert.match(installer, /RobocopySetupTree\(AppDir, SetupBackupDir/);
  assert.match(installer, /procedure DeinitializeSetup/);
  assert.match(installer, /SetupBackupMade and not SetupInstallSucceeded/);
  assert.match(installer, /RobocopySetupTree\(SetupBackupDir, AppDir/);
  assert.match(installer, /RenameFile\(AppDir, FailedDir\)/);
  assert.match(installer, /PruneSetupBackups\(\)/);
  assert.equal((installer.match(/procedure CurStepChanged\(/g) || []).length, 1);
  // Inno Pascal Script 的 FindFirst 只有 (FileName, var FindRec) 两个参数，
  // 目录属性常量是 FILE_ATTRIBUTE_DIRECTORY；写成 Delphi 的 faDirectory 会编译失败。
  assert.doesNotMatch(installer, /faDirectory/);
  assert.match(installer, /FindFirst\(ParentDir \+ '\\' \+ Prefix, FindRec\)/);
  assert.match(installer, /FILE_ATTRIBUTE_DIRECTORY/);
  // GetDateTimeString 的分隔符是 Char，空字符串会在编译期报类型错误，必须用 #0。
  assert.doesNotMatch(installer, /GetDateTimeString\('yyyymmddhhnnss', '', ''\)/);
  assert.equal((installer.match(/procedure DeinitializeSetup\(/g) || []).length, 1);
});

// 更新完成后 daemon 会换进程，但版本号可能完全不变（同版本重建包、重发同号
// 补丁、或本地版本已经高于远端）。旧实现只比版本号字符串，于是新 daemon 明明
// 已经起来了，面板仍然判定「还没就绪」，一路停在「启动较慢 请稍候」直到
// 120 秒超时——用户看到的就是「最后一步卡死，重启也一样」。
test('重启等待用服务身份（pid/buildId）判定完成，不只比版本号', () => {
  const inject = readSource('inject.js');
  assert.match(inject, /function updateServiceReplaced\(/, '必须声明 updateServiceReplaced');
  assert.match(inject, /Number\(status\.pid\) !== Number\(before\.pid\)/, 'pid 变化必须算作换新服务');
  assert.match(inject, /status\.startedAt\) !== Number\(before\.startedAt\)/, '启动时刻变化必须算作换新服务');
  assert.match(inject, /status\.buildId !== before\.buildId/, 'buildId 变化必须算作换新服务');
  assert.match(inject, /if \(replaced \|\| versionChanged\)/, '完成条件必须是「换进程 或 版本变化」');
  // 安装前身份必须落盘：页面重载后内存状态全丢，只有 localStorage 还在。
  assert.match(inject, /localStorage\.setItem\(UPDATE_PENDING_KEY/, '安装前身份必须持久化');
  assert.match(inject, /function resumePendingUpdateCheck\(/, '页面重载后必须能补完成态');
});

test('daemon 的 update-status 暴露重启判定所需的身份字段', () => {
  const block = daemon.slice(daemon.indexOf("if (req.method === 'GET' && p === '/api/update-status')"));
  const body = block.slice(0, block.indexOf('return json(res, 200, status);'));
  assert.match(body, /pid: process\.pid/, 'update-status 必须返回 pid');
  assert.match(body, /startedAt: DAEMON_STARTED_AT/, 'update-status 必须返回启动时刻');
  assert.match(daemon, /const DAEMON_STARTED_AT = Date\.now\(\)/, '必须记录进程启动时刻');
});

test('重启等待有上限且会显示已等待时长', () => {
  const inject = readSource('inject.js');
  assert.match(inject, /if \(!deadline\) deadline = Date\.now\(\) \+ 120000;/, '缺少统一截止时间时必须保留 120 秒兜底');
  assert.match(inject, /if \(Date\.now\(\) <= deadline\) return false;/, '重启等待必须受截止时间约束，避免永久等待');
  assert.match(inject, /已等待 ' \+ waited \+ ' 秒/, '「启动较慢」必须带上已等待时长');
  // clearUpdatePending 在文件里出现 6 次（含函数定义本身），只匹配函数名等于恒真。
  // 必须锁住「安装轮询进入终态」的那两个分支。
  assert.match(
    inject,
    /if \(st\.status === 'error'\) \{\n\s*clearUpdatePending\(\);/,
    '安装失败终态必须清理安装前身份'
  );
  assert.match(
    inject,
    /if \(st\.status === 'done' \|\| updateServiceReplaced\(st, pending\)\) \{\n\s*clearUpdatePending\(\);/,
    '安装完成终态必须清理安装前身份'
  );
});

test('更新尝试用统一截止时间，180/240 秒不再提前终止安装', () => {
  const now = Date.parse('2026-12-08T00:00:00.000Z');
  const attempt = createUpdateAttempt({ attemptId: 'attempt-1', pid: 123, now });
  assert.equal(attempt.deadlineAt, new Date(now + UPDATE_ATTEMPT_TIMEOUT_MS).toISOString());
  assert.equal(isUpdateAttemptActive(attempt, now + 180000), true);
  assert.equal(isUpdateAttemptActive(attempt, now + 240000), true);

  const installing = transitionUpdateAttempt(attempt, UPDATE_STAGES.INSTALL, { now });
  assert.equal(UPDATE_STAGE_TIMEOUT_MS.install, 600000);
  assert.equal(getUpdateAttemptTiming(installing, now + 180000).stageExpired, false);
  assert.equal(getUpdateAttemptTiming(installing, now + 240000).stageExpired, false);
  assert.equal(getUpdateAttemptTiming(installing, now + 600000).stageExpired, true);
});

test('安装阶段截止时间同时受总 deadlineAt 约束', () => {
  const now = Date.parse('2026-12-08T00:00:00.000Z');
  const deadlineAt = new Date(now + 240000).toISOString();
  const attempt = createUpdateAttempt({ attemptId: 'attempt-2', now, deadlineAt });
  const installing = transitionUpdateAttempt(attempt, UPDATE_STAGES.INSTALL, { now });
  assert.equal(installing.deadlineAt, deadlineAt);
  assert.equal(installing.stageDeadlineAt, deadlineAt);
  assert.equal(isUpdateAttemptActive(installing, now + 180000), true);
  assert.equal(isUpdateAttemptActive(installing, now + 240000), false);
});

test('PowerShell 阶段预算与 JS 单一契约一致且安装器使用动态等待', () => {
  const apply = readSource('apply-update.ps1');
  const block = apply.match(/\$script:StageTimeoutMs = @\{([\s\S]*?)\n\}/);
  assert.ok(block, 'PowerShell 必须声明统一阶段预算');
  for (const match of block[1].matchAll(/^\s*([a-z]+)\s*=\s*(\d+)\s*$/gm)) {
    assert.equal(Number(match[2]), UPDATE_STAGE_TIMEOUT_MS[match[1]], '阶段预算不一致: ' + match[1]);
  }
  assert.match(apply, /\$script:AttemptTimeoutMs = 1800000/);
  assert.match(apply, /\[string\]\$DeadlineAt = ''/);
  assert.match(apply, /\$installer\.WaitForExit\(\$installWaitMs\)/);
  assert.doesNotMatch(apply, /WaitForExit\(\s*600000\s*\)/);
  assert.doesNotMatch(apply, /for \(\$i = 0; \$i -lt 60; \$i\+\+\)/);
  assert.match(apply, /Set-ApplyStage 'verify'/);
  assert.match(apply, /Wait-ApplyDaemonReady/);
});

test('统一 attempt 回执包含阶段、截止时间、错误与恢复策略', () => {
  const now = Date.parse('2026-12-08T00:00:00.000Z');
  const started = createUpdateAttempt({ attemptId: 'attempt-3', pid: 456, now });
  const installing = transitionUpdateAttempt(started, UPDATE_STAGES.INSTALL, { now: now + 1000 });
  const failed = failUpdateAttempt(installing, '安装器超时', {
    now: now + 2000,
    errorCode: 'timeout',
    rollbackSucceeded: true,
  });
  const receipt = parseUpdateAttemptReceipts(
    '[apply] old\n[apply] ' + UPDATE_ATTEMPT_RECEIPT_PREFIX + JSON.stringify(failed) + '\n',
    'attempt-3'
  );
  assert.ok(receipt);
  assert.equal(receipt.stage, 'install');
  assert.equal(receipt.stageStartedAt, installing.stageStartedAt);
  assert.equal(receipt.deadlineAt, started.deadlineAt);
  assert.equal(receipt.pid, 456);
  assert.equal(receipt.error, '安装器超时');
  assert.equal(receipt.retryable, true);
  assert.equal(receipt.manualRequired, false);
  assert.equal(receipt.progressKnown, false);
});

test('无回执与回滚失败进入手动处理，可恢复超时允许重试', () => {
  const now = Date.parse('2026-12-08T00:00:00.000Z');
  const attempt = createUpdateAttempt({ attemptId: 'attempt-4', now });
  const noReceipt = failUpdateAttempt(attempt, '没有终态回执', { errorCode: 'no-receipt', now });
  assert.equal(noReceipt.retryable, false);
  assert.equal(noReceipt.manualRequired, true);
  const rollbackFailed = failUpdateAttempt(attempt, '回滚失败', {
    errorCode: 'timeout',
    rollbackSucceeded: false,
    now,
  });
  assert.equal(rollbackFailed.errorCode, 'rollback-failed');
  assert.equal(rollbackFailed.retryable, false);
  assert.equal(rollbackFailed.manualRequired, true);
});

test('安装、复制和回滚进度未知，完成阶段才报告 100%', () => {
  for (const stage of [UPDATE_STAGES.INSTALL, UPDATE_STAGES.COPY, UPDATE_STAGES.ROLLBACK]) {
    assert.deepEqual(getUpdateAttemptProgress({ stage }), { percent: null, known: false, indeterminate: true });
  }
  assert.deepEqual(getUpdateAttemptProgress({ stage: UPDATE_STAGES.DONE }), { percent: 100, known: true, indeterminate: false });
});

test('VBS 启动失败也写统一回执，watchdog 不抢占活动更新', () => {
  const vbs = readSource('apply-update.vbs');
  assert.match(vbs, /FindArgument\("-LogPath"\)/);
  assert.match(vbs, /FindArgument\("-AttemptId"\)/);
  assert.match(vbs, /FindArgument\("-DeadlineAt"\)/);
  assert.match(vbs, /""stageStartedAt"":/);
  assert.match(vbs, /""deadlineAt"":/);
  assert.match(vbs, /""retryable"":true/);
  assert.match(vbs, /""manualRequired"":false/);
  assert.match(vbs, /ATTEMPT/);
  const watchdog = readSource('watchdog.js');
  assert.match(watchdog, /failUpdateAttempt, isUpdateAttemptActive/);
  assert.match(watchdog, /function reconcileUpdateAttempt\(/);
  assert.match(watchdog, /更新尝试正在运行 watchdog 退出以避免旧版 daemon 抢跑/);
});

// 5.2.0.7 → 5.2.0.8 的 CodeDaddy 更新失败链：apply-update.ps1 进入 restart
// 后拉起 launcher，watchdog 看到 installing 回执就退出，daemon 永远不启动，
// 脚本等满 60 秒 verify 超时再回滚。restart/verify 阶段必须允许 watchdog 启动
// 新版 daemon，否则「脚本等 daemon、daemon 等 watchdog、watchdog 等脚本」死锁。
test('restart/verify/rollback 阶段 watchdog 必须启动 daemon，不能继续等待更新结束', () => {
  const watchdog = readSource('watchdog.js');
  assert.match(watchdog, /activeAttempt\.stage === 'restart' \|\| activeAttempt\.stage === 'verify' \|\| activeAttempt\.stage === 'rollback'/);
  assert.match(watchdog, /watchdog 启动新版 daemon 供脚本校验/);
  assert.match(watchdog, /log\('检测到活动更新尝试 watchdog 退出 等待更新脚本启动新版'\)/);
});

test('Linux 更新在新版无法启动时回滚旧文件并恢复旧版 daemon', () => {
  const sh = readSource('apply-update-linux.sh');
  assert.match(sh, /backup_current_install\(\)/, '安装前必须备份当前安装目录');
  assert.match(sh, /restore_previous_install\(\)/, '启动失败时必须能恢复旧文件');
  assert.match(sh, /--exclude='\.\/scripts\/runtime'/, '备份排除 node 运行时，避免每次更新复制上百 MB');
  assert.match(sh, /已回滚到版本 .* 并恢复运行/, '回滚后必须确认旧版 daemon 真正在跑');
});

test('更新验证接受 standard 与 elevated 两种 daemon 权限', () => {
  const boundary = readSource('windows-process-boundary.ps1');
  assert.match(boundary, /@\('standard', 'elevated'\) -notcontains \[string\]\$Status\.privilege/,
    'elevated 会话是受支持的模式，不能写死 standard 导致 verify 超时回滚');
});

test('ShellExecute 返回 0 时以脚本回执确认启动，且更新进程不占用安装目录', () => {
  const vbs = readSource('apply-update.vbs');
  assert.match(vbs, /If rc = 0 Then/);
  assert.match(vbs, /WaitForScriptStart\(FindArgument\("-AttemptId"\), 30000\)/);
  assert.match(vbs, /""status"":""installing""/);
  assert.doesNotMatch(vbs, /If errNum <> 0 Or rc = 0 Then/);
  const apply = readSource('apply-update.ps1');
  assert.match(apply, /-WorkingDirectory \$env:TEMP/);
  assert.match(apply, /for \(\$i = 0; \$i -lt 20; \$i\+\+\)/, '回滚删除必须重试，避免新 launcher 句柄未释放就放弃');
});

test('更新时没有任何子进程把安装目录当作工作目录', () => {
  // wscript 与 PowerShell 都必须离开 <AppDir>\scripts，否则便携版 Move-Item 会因
  // “目录正在使用中”失败；防休眠 PowerShell 在 daemon 被强杀后还会多活 90 秒，
  // 必须显式给它一个安装目录之外的 cwd。
  const vbs = readSource('apply-update.vbs');
  assert.ok(
    vbs.indexOf('shell.CurrentDirectory = shell.ExpandEnvironmentStrings("%TEMP%")') <
      vbs.indexOf('rc = shell.Run(cmd, 0, False)'),
    'VBS 必须先切走工作目录再启动 PowerShell'
  );
  const apply = readSource('apply-update.ps1');
  assert.match(apply, /Set-Location -LiteralPath \$env:TEMP/);
  assert.match(apply, /\[Environment\]::CurrentDirectory = \$env:TEMP/);
  const hiddenLauncher = readSource('launcher-hidden.vbs');
  assert.match(
    hiddenLauncher,
    /shell\.CurrentDirectory = shell\.ExpandEnvironmentStrings\("%TEMP%"\)/,
    'launcher-hidden.vbs 拉起的 node 不能把安装目录当 cwd'
  );
  assert.match(
    daemon,
    /spawn\('powershell', \['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps\], \{ stdio: 'ignore', windowsHide: true, cwd: os\.tmpdir\(\) \}\)/
  );
});

// ── 安装脚本长期存活：有界宽限与可诊断终态 ────────────────────────────────
function loadApplyScriptHelpers() {
  const start = daemon.indexOf('const APPLY_SCRIPT_GRACE_MS');
  const end = daemon.indexOf('function applyScriptProcessAlive(attemptId) {');
  assert.ok(start > 0 && end > start, '宽限常量与判定函数必须可定位');
  const graceSource = daemon.slice(start, end);
  const aliveStart = end;
  const aliveEnd = daemon.indexOf('\n}', aliveStart) + 2;
  return graceSource + '\n' + daemon.slice(aliveStart, aliveEnd);
}

function scriptSandbox(dir) {
  const sandbox = { fs, path, process, UPDATE_DIR: dir };
  vm.createContext(sandbox);
  vm.runInContext(
    loadApplyScriptHelpers() +
      '\nthis.applyScriptGraceExpired = applyScriptGraceExpired;' +
      '\nthis.applyScriptProcessAlive = applyScriptProcessAlive;' +
      '\nthis.APPLY_SCRIPT_GRACE_MS = APPLY_SCRIPT_GRACE_MS;',
    sandbox
  );
  return sandbox;
}

test('安装脚本越过截止后的宽限有界：超过 10 分钟必须判定超限', (t) => {
  const sandbox = scriptSandbox(temporaryDir(t));
  const deadline = 1_000_000;
  const grace = sandbox.APPLY_SCRIPT_GRACE_MS;
  assert.equal(grace, 10 * 60 * 1000);
  assert.equal(sandbox.applyScriptGraceExpired(deadline, deadline + grace - 1), false);
  assert.equal(sandbox.applyScriptGraceExpired(deadline, deadline + grace), true, '到达宽限上限必须结束等待');
  assert.equal(sandbox.applyScriptGraceExpired(null, Date.now()), false, '没有截止时间时不能误判');
});

test('脚本存活检测受 attemptId 约束：PID 复用不会让旧脚本永久占用安装态', (t) => {
  const dir = temporaryDir(t);
  const sandbox = scriptSandbox(dir);
  const receiptPath = path.join(dir, 'apply-attempt.json');
  assert.equal(sandbox.applyScriptProcessAlive('attempt-1'), false, '没有回执时不算存活');

  // PID 复用：回执指向另一个 attempt，即使 PID 当前存活也不能算本次脚本。
  fs.writeFileSync(receiptPath, JSON.stringify({ attemptId: 'attempt-old', pid: process.pid }), 'utf8');
  assert.equal(sandbox.applyScriptProcessAlive('attempt-1'), false);

  // 回执与本次 attempt 一致且进程存活（用当前进程模拟）才算存活。
  fs.writeFileSync(receiptPath, JSON.stringify({ attemptId: 'attempt-1', pid: process.pid }), 'utf8');
  assert.equal(sandbox.applyScriptProcessAlive('attempt-1'), true);
});

test('超过宽限后进入 manualRequired 终态，且仍阻止并发启动第二个安装器', () => {
  assert.match(daemon, /errorCode: 'script-still-running'/);
  assert.match(daemon, /apply-script-still-running-timeout/);
  const failed = failUpdateAttempt(createUpdateAttempt({ attemptId: 'attempt-stuck', pid: 1 }), '仍存活', {
    errorCode: 'script-still-running',
  });
  assert.equal(failed.manualRequired, true, '脚本仍存活必须可诊断、需人工处理');
  assert.equal(failed.retryable, false);

  // 终态后仍要拦截新的 apply-update，避免两个安装器并发。
  const guard = daemon.slice(daemon.indexOf('const stillRunning = updateState.scriptStillRunning;'));
  assert.match(guard.slice(0, 900), /applyScriptProcessAlive\(stillRunning\.attemptId\)/);
  assert.match(guard.slice(0, 900), /alreadyRunning: true/);
  // 不能再按「PID 复用」猜测放行：只要进程仍存活就保持拒绝。
  assert.doesNotMatch(guard.slice(0, 1200), /按 PID 复用处理/);

  const watchdog = readSource('watchdog.js');
  assert.match(watchdog, /UPDATE_SCRIPT_GRACE_MS = 10 \* 60 \* 1000/);
  assert.match(watchdog, /function updateScriptGraceExpired\(attempt, now\)/);
  assert.match(watchdog, /errorCode: 'script-still-running'/);
});

// 把 apply-update 的并发守卫原样放进沙箱：进程仍存活必须继续拒绝，只有
// applyScriptProcessAlive 返回 false（进程消失或 attemptId 不匹配）才解除拦截。
function applyGuardSandbox(alive) {
  const start = daemon.indexOf('const stillRunning = updateState.scriptStillRunning;');
  const end = daemon.indexOf('  if (!updateState.downloaded || !updateState.verified || !updateState.packagePath) {', start);
  assert.ok(start > 0 && end > start, '并发守卫必须可定位');
  const sandbox = {
    updateState: { scriptStillRunning: { attemptId: 'attempt-1', since: 1, graceMs: 1 } },
    applyScriptProcessAlive: () => alive,
    log: () => {},
    updateDebug: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext('this.run = function () {\n' + daemon.slice(start, end) + '\n};', sandbox);
  return sandbox;
}

test('终态后只有安装脚本进程消失才放行重试，仍存活则继续拒绝', () => {
  const alive = applyGuardSandbox(true);
  const blocked = alive.run();
  assert.ok(blocked, '进程仍存活时必须拒绝');
  assert.equal(blocked.started, false);
  assert.equal(blocked.alreadyRunning, true);
  assert.equal(blocked.manualRequired, true);
  assert.match(blocked.message, /请结束该进程或重启客户端后再试/);
  assert.ok(alive.updateState.scriptStillRunning, '仍存活时不能清除拦截状态');

  const gone = applyGuardSandbox(false);
  assert.equal(gone.run(), undefined, '进程消失后不应再拦截');
  assert.equal(gone.updateState.scriptStillRunning, null, '进程消失后解除拦截');
});

// watchdog 的宽限判定：旧回执缺 deadlineAt 时要回退到阶段/尝试开始时间或
// apply-attempt.json 的 mtime；全部无效时视为已越过宽限，不能永久挂起。
function watchdogGraceSandbox(attemptFile) {
  const source = readSource('watchdog.js');
  const start = source.indexOf('const UPDATE_SCRIPT_GRACE_MS');
  const end = source.indexOf('// 更新脚本脱离 daemon 运行后', start);
  assert.ok(start > 0 && end > start, 'watchdog 宽限判定必须可定位');
  const sandbox = { fs, UPDATE_ATTEMPT_FILE: attemptFile };
  vm.createContext(sandbox);
  vm.runInContext(
    source.slice(start, end) +
      '\nthis.updateScriptGraceExpired = updateScriptGraceExpired;' +
      '\nthis.UPDATE_SCRIPT_GRACE_MS = UPDATE_SCRIPT_GRACE_MS;',
    sandbox
  );
  return sandbox;
}

test('watchdog 宽限判定在回执缺 deadlineAt 时有兜底，全部无效视为超限', (t) => {
  const dir = temporaryDir(t);
  const receiptPath = path.join(dir, 'apply-attempt.json');
  const sandbox = watchdogGraceSandbox(receiptPath);
  const grace = sandbox.UPDATE_SCRIPT_GRACE_MS;
  const now = 2_000_000_000_000;
  const iso = (value) => new Date(value).toISOString();

  assert.equal(sandbox.updateScriptGraceExpired({ deadlineAt: iso(now - grace - 1) }, now), true);
  assert.equal(sandbox.updateScriptGraceExpired({ deadlineAt: iso(now) }, now), false, '截止后仍在宽限内');
  assert.equal(sandbox.updateScriptGraceExpired({ deadlineAt: iso(now - grace) }, now), true);

  // 旧回执没有 deadlineAt：回退 stageStartedAt / startedAt。
  assert.equal(sandbox.updateScriptGraceExpired({ stageStartedAt: iso(now - grace - 1) }, now), true);
  assert.equal(sandbox.updateScriptGraceExpired({ stageStartedAt: iso(now) }, now), false);
  assert.equal(sandbox.updateScriptGraceExpired({ startedAt: iso(now - grace - 1) }, now), true);
  // stageDeadlineAt 优先于 stageStartedAt：阶段截止仍有效时不能因阶段开始得早而误判。
  assert.equal(sandbox.updateScriptGraceExpired({
    stageDeadlineAt: iso(now), stageStartedAt: iso(now - grace - 1),
  }, now), false);
  assert.equal(sandbox.updateScriptGraceExpired({ stageDeadlineAt: iso(now - grace - 1) }, now), true);

  // 时间字段全缺：回执文件 mtime 兜底；文件不存在则视为已越过宽限。
  assert.equal(sandbox.updateScriptGraceExpired({}, now), true, '无任何时间来源时必须判定超限');
  fs.writeFileSync(receiptPath, JSON.stringify({ attemptId: 'old', status: 'installing' }), 'utf8');
  fs.utimesSync(receiptPath, new Date(now), new Date(now));
  assert.equal(sandbox.updateScriptGraceExpired({}, now), false, 'mtime 在宽限内时继续等待');
  fs.utimesSync(receiptPath, new Date(now - grace - 1), new Date(now - grace - 1));
  assert.equal(sandbox.updateScriptGraceExpired({}, now), true, 'mtime 越过宽限后必须结束等待');
});

// watchdog 的 reconcileUpdateAttempt：脚本存活时先判「是否仍在活动阶段」，
// 回滚允许越过总截止时间，不能被宽限提前判失败并拉起旧 daemon。
function watchdogReconcileSandbox(attemptFile, alive) {
  const source = readSource('watchdog.js');
  const start = source.indexOf('const UPDATE_SCRIPT_GRACE_MS');
  const end = source.indexOf('\nfunction startDaemon', start);
  assert.ok(start > 0 && end > start, 'reconcileUpdateAttempt 必须可定位');
  const sandbox = {
    fs,
    UPDATE_ATTEMPT_FILE: attemptFile,
    logs: [],
    receipts: [],
    log: (line) => sandbox.logs.push(line),
    updateAttemptProcessAlive: () => alive,
    writeUpdateAttemptReceipt: (receipt) => sandbox.receipts.push(receipt),
    isUpdateAttemptActive,
    failUpdateAttempt,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    source.slice(start, end) + '\nthis.reconcileUpdateAttempt = reconcileUpdateAttempt;',
    sandbox
  );
  return sandbox;
}

function writeAttemptReceipt(file, attempt) {
  fs.writeFileSync(file, JSON.stringify(attempt) + '\n', 'utf8');
}

test('watchdog 在回滚阶段越过 deadline 仍存活时不得判失败', (t) => {
  const dir = temporaryDir(t);
  const file = path.join(dir, 'apply-attempt.json');
  const now = Date.now();
  // 总截止已过，但回滚阶段预算仍未用完：isUpdateAttemptActive 必须优先于宽限判定。
  writeAttemptReceipt(file, {
    attemptId: 'rollback-1', status: 'installing', stage: 'rollback', pid: process.pid,
    startedAt: new Date(now - 3600000).toISOString(),
    stageStartedAt: new Date(now - 60000).toISOString(),
    stageDeadlineAt: new Date(now + 600000).toISOString(),
    deadlineAt: new Date(now - 3600000).toISOString(),
  });
  const sandbox = watchdogReconcileSandbox(file, true);
  const result = sandbox.reconcileUpdateAttempt();
  assert.ok(result, '回滚仍在进行时必须继续返回活动尝试，不能拉起旧 daemon');
  assert.equal(result.attemptId, 'rollback-1');
  assert.equal(sandbox.receipts.length, 0, '回滚阶段不得写入 script-still-running 终态');
  assert.doesNotMatch(sandbox.logs.join('\n'), /越过宽限/);

  // 非回滚阶段同样越过 deadline 且超过宽限：此时才落成可诊断终态。
  writeAttemptReceipt(file, {
    attemptId: 'install-1', status: 'installing', stage: 'install', pid: process.pid,
    startedAt: new Date(now - 3600000).toISOString(),
    stageStartedAt: new Date(now - 3600000).toISOString(),
    stageDeadlineAt: new Date(now - 3600000).toISOString(),
    deadlineAt: new Date(now - 3600000).toISOString(),
  });
  const stuckSandbox = watchdogReconcileSandbox(file, true);
  assert.equal(stuckSandbox.reconcileUpdateAttempt(), false);
  assert.equal(stuckSandbox.receipts.length, 1);
  assert.equal(stuckSandbox.receipts[0].errorCode, 'script-still-running');
  assert.equal(stuckSandbox.receipts[0].manualRequired, true);
});

test('下载失败按源轮转，不在同一个被墙/404 的 URL 上重试', () => {
  const block = daemon.match(/const mirrors = updateDownloadMirrors\(assetName\);[\s\S]*?updateState\.status = 'verifying';/);
  assert.ok(block, 'Windows 下载必须先从镜像列表取地址');
  assert.match(block[0], /const mirror = mirrors\[\(attempt - 1\) % mirrors\.length\]/, '每次尝试按序换源');
  assert.match(block[0], /downloadAssetWithFallback\(mirror\.url, partPath/, '实际下载必须使用换源后的地址');
  assert.doesNotMatch(
    block[0],
    /downloadAssetWithFallback\(updateState\.dmgUrl, partPath/,
    '不能只在同一个 URL 上重试：GitHub 可查但资产被墙时永远装不上'
  );
  assert.match(daemon, /function buildUpdateMirrors\(candidates, selectedCandidate, selectedAsset\)/, '检查阶段必须收集各源地址');
  assert.match(daemon, /checksumsUrl: candidateChecksumsUrl\(candidate\)/, '每个镜像都要带自己的校验文件地址');
  assert.match(daemon, /mirrors: Array\.isArray\(updateState\.mirrors\) \? updateState\.mirrors : \[\]/, '镜像列表要随检查结果持久化');
});

test('镜像站没发布 SHA256SUMS.txt 时，release notes 里的哈希仍能校验安装包', () => {
  assert.match(daemon, /const knownSha = \/\\b\[a-f0-9\]\{64\}\\b\/i\.test/, '必须先解析已知的 SHA-256');
  assert.match(daemon, /if \(!updateState\.checksumsUrl && !knownSha\) \{/, '只有连哈希都没有时才拒绝');
  assert.match(daemon, /if \(updateState\.checksumsUrl && !validateAssetUrl\(updateState\.checksumsUrl\)\) \{/, '有校验文件时仍要过白名单');
  assert.doesNotMatch(
    daemon,
    /if \(!updateState\.checksumsUrl\) \{\n\s*throw new Error\('发布缺少 SHA256SUMS\.txt，无法校验更新包'\)/,
    '缺少校验文件但有哈希时不能再硬拒绝，否则少一个附件就永远装不上'
  );
  assert.match(daemon, /async function downloadChecksumsMap\(dest, urls, assetName\)/, '校验文件也要支持跨源获取');
  assert.match(daemon, /for \(const item of mirrors\) addChecksums\(item\.checksumsUrl\)/, '缺失时要尝试镜像上的校验文件');
});

// 打开「关于」面板原本每次都带 force=1，反复开关面板就会连续请求 GitHub API，
// 未认证限流 60 次/小时后检查直接 403。现在面板打开/启动检查走缓存，手动按钮才强制。
test('面板打开与启动检查不再强制请求上游，force=1 也有最小间隔', () => {
  const inject = readSource('inject.js');
  assert.match(inject, /打开关于页不再强制打上游[\s\S]{0,200}checkForUpdate\(false\);/, '打开关于页必须用缓存检查');
  assert.match(inject, /每次 WorkDaddy 启动[\s\S]{0,300}checkForUpdate\(false\);/, '启动检查必须用缓存检查');
  assert.match(inject, /updateCheckBtn\.addEventListener\('click', function \(\) \{ checkForUpdate\(true\); \}\)/, '只有手动按钮才允许强制刷新');
  assert.match(daemon, /const UPDATE_FORCE_MIN_INTERVAL = 60 \* 1000;/, 'daemon 必须有 force 最小间隔');
  assert.match(
    daemon,
    /sinceLastCheck < \(force \? UPDATE_FORCE_MIN_INTERVAL : UPDATE_CHECK_INTERVAL\)/,
    'force=1 也必须受最小间隔约束，避免反复开关面板打爆限流'
  );
});

// 本仓库的更新源统一指向 aoaostar/workdaddy；Gitee 镜像暂时没有 Release 时接口返回 404，
// 这不该反复重试、写失败日志，更不该把 GitHub 的正常结果判成「所有源不可用」。
test('更新源只指向本仓库，404 静默冷却且不参与源全不可用判定', () => {
  assert.match(daemon, /WBSWITCH_UPDATE_REPO \|\| 'aoaostar\/workdaddy'/, 'GitHub 更新源必须是本仓库 aoaostar/workdaddy');
  assert.match(daemon, /WBSWITCH_GITEE_REPO \|\| 'aoaostar\/workdaddy'/, 'Gitee 镜像默认必须是本仓库同名仓库');
  assert.doesNotMatch(daemon, /M87shaonv|M87monster|workdaddy-M87/, '更新检查不能再关联旧仓库');
  assert.match(daemon, /const UPDATE_SOURCE_EMPTY_COOLDOWN = 6 \* 3600 \* 1000;/, '404 源需要冷却窗口');
  assert.match(daemon, /function isUpdateSourceEmpty\(error\)/, '404 必须单独分类');
  assert.match(daemon, /updateDebug\('check-source-empty'/, '404 只记录调试日志，不写失败日志');
  assert.match(daemon, /updateSourceCooldowns\[source\.id\] = Date\.now\(\) \+ UPDATE_SOURCE_EMPTY_COOLDOWN/, '404 后必须记住并跳过该源');
  assert.match(daemon, /emptySources >= order\.length/, '所有源都 404 时按“暂无 Release”处理而不是失败');
  assert.match(daemon, /sourceCooldowns: updateSourceCooldowns/, '冷却状态要随缓存落盘');
  assert.match(daemon, /for \(const candidate of candidates\) \{\n\s*if \(candidate && candidate\.source\) delete updateSourceCooldowns\[candidate\.source\.id\];/,
    '所有正常返回 Release 的源都必须解除冷却（不能只解除最终被选中的那个）');
});

test('仓库链接、安装器与发布脚本统一指向本仓库', () => {
  const repoFiles = [
    'README.md',
    'NOTICE',
    'scripts/win/workdaddy.iss',
    'scripts/systemd-install-linux.sh',
    'scripts/build-linux-deb.sh',
    'scripts/gitee-publish-local.js',
    'scripts/gitee-release-sync.js',
    '.github/workflows/release-windows.yml',
    '.github/workflows/macos-rerun.yml',
  ];
  for (const rel of repoFiles) {
    assert.doesNotMatch(
      // root 指向 scripts/，仓库根文件需要先退回上一级。
      readSource('..', ...rel.split('/')),
      /M87shaonv|M87monster|workdaddy-M87/,
      rel + ' 不能残留旧仓库地址'
    );
  }
  assert.match(readSource('..', 'README.md'), /https:\/\/github\.com\/aoaostar\/workdaddy/, 'README 必须指向本仓库');
  assert.match(readSource('..', 'README.md'), /AGENTS\.md/, 'README 必须说明自动编译提交约定');
  assert.match(readSource('win', 'workdaddy.iss'), /AppUrl "https:\/\/github\.com\/aoaostar\/workdaddy"/, '安装器主页必须指向本仓库');
  assert.match(readSource('gitee-publish-local.js'), /GITHUB_REPO = 'aoaostar\/workdaddy'/, 'Gitee 发布必须读取本仓库 Release');
  assert.match(readSource('..', '.github', 'workflows', 'release-windows.yml'), /github\.token/, '发布流水线必须使用当前仓库令牌');
});

// daemon 重启后 updateState 归零，但下载完成并校验通过的安装包仍在磁盘上。
// 点「安装新版本」前必须先从缓存恢复，否则会误报“尚未下载并校验更新包”。
test('daemon 重启后从磁盘恢复已下载并校验的更新包', () => {
  assert.match(daemon, /function restoreDownloadedUpdateState\(\)/, '必须有磁盘恢复入口');
  assert.match(daemon, /已从磁盘恢复已校验更新包/, '恢复成功必须写日志');
  assert.match(daemon, /try \{ restoreDownloadedUpdateState\(\); \} catch \(_\) \{\}/, '启动时必须尝试恢复');
  const applyBlock = daemon.slice(daemon.indexOf('async function applyUpdateWindowsInternal'));
  assert.match(
    applyBlock,
    /if \(!updateState\.downloaded \|\| !updateState\.verified \|\| !updateState\.packagePath\) \{\n\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*restoreDownloadedUpdateState\(\);/,
    '安装入口发现内存态缺失时必须先尝试从磁盘恢复'
  );
  assert.match(applyBlock, /尚未下载并校验更新包 请先点击立即更新完成下载后再安装/, '恢复失败时文案要给出可操作指引');
});

// 安装脚本被安全软件拦截时 apply.log 永远不会出现，旧逻辑只能干等 30 分钟；
// 前端 8 秒「未接管」阈值又会把仍在 stop 阶段的正常安装误判为失败。
test('安装脚本 30 秒无回执快速失败，前端宽限与阶段回执判定一致', () => {
  assert.match(daemon, /const APPLY_START_GRACE_MS = 30 \* 1000;/, '启动回执宽限必须是 30 秒');
  assert.match(daemon, /function applyScriptStarted\(attemptId, startedAt, applyLogPath\)/, '必须能判断脚本是否真正启动');
  assert.match(daemon, /updateDebug\('apply-never-started'/, '快速失败要留下调试记录');
  assert.match(daemon, /安装脚本未能启动 可能被安全软件拦截/, '失败文案必须指向安全软件');
  assert.match(daemon, /errorCode: 'no-receipt'/, '未启动属于需要手动处理的终态');
  const inject = readSource('inject.js');
  assert.match(inject, /Date\.now\(\) - applyRequestedAt < 30000/, '前端「未接管」宽限必须放宽到 30 秒');
  assert.match(inject, /if \(s\.applyStage && s\.applyStage !== 'precheck'\) return;/, '已有真实 STAGE 回执时不能自行判失败');
  assert.doesNotMatch(inject, /Date\.now\(\) - applyRequestedAt < 8000/, '旧的 8 秒误判阈值必须移除');
});

// 独立复审发现的边界：检查失败也要退避、并发检查单飞、全源 404 清掉旧“新版本”、
// watchdog 必须对齐真实 spawn 时刻、恢复安装包必须校验产品前缀与版本。
test('复审加固：失败退避、检查单飞、404 清缓存、watchdog 对齐真实启动', () => {
  assert.match(daemon, /updateState\.lastCheckAttemptAt = Date\.now\(\);/, '每次真实检查都要更新时间基准');
  assert.match(daemon, /updateState\.lastCheckAttemptAt \|\| updateState\.checkedAt/, '缓存守卫必须包含失败退避时间');
  assert.match(daemon, /if \(updateCheckPromise\) return updateCheckPromise;/, '并发检查必须复用同一 Promise');
  assert.match(daemon, /\.finally\(\(\) => \{ updateCheckPromise = null; \}\);/, '检查完成后必须释放单飞锁');
  assert.match(daemon, /updateState\.latest = DAEMON_VERSION;[\s\S]{0,200}updateState\.hasUpdate = false;/, '全源 404 时不能沿用旧缓存的新版本');
  assert.match(daemon, /setTimeout\(\(\) => \{ checkUpdate\(false\)\.catch\(\(\) => \{\}\); \}, 8000\);/, 'daemon 启动检查必须走缓存');
  const spawnIndex = daemon.indexOf("child.once('spawn'");
  const watchdogIndex = daemon.indexOf('armInstallingWatchdog(attempt.id');
  assert.ok(spawnIndex >= 0 && watchdogIndex > spawnIndex, 'watchdog 必须在 spawn 回调内、对齐真实启动时刻');
  assert.match(daemon, /updateState\.scriptStillRunning = \{ attemptId, since: Date\.now\(\), graceMs: APPLY_SCRIPT_GRACE_MS \};/, '快速失败也要保留并发安装拦截');
  assert.match(daemon, /assetName\.startsWith\(packageNameFor\(PROFILE\.id\) \+ '-'\)/, '恢复 Windows/macOS 安装包前必须校验产品前缀');
  assert.match(daemon, /linuxDebPrefixesFor\(PROFILE\.id\)\.some\(\(prefix\) => assetName\.startsWith\(prefix \+ '_'\)\)/, '恢复 Linux deb 前必须按产品前缀校验');
  assert.match(daemon, /semverCompare\(cachedLatest, DAEMON_VERSION\) <= 0\) return false;/, '恢复安装包必须要求版本高于当前版本');
  const inject = readSource('inject.js');
  assert.match(inject, /applyRequestedAt > 30 \* 60 \* 1000/, '前端必须有 30 分钟安装兜底，不能永久转圈');
});

// ── Task 5.4：VBS 参数注入（S5）─────────────────────────────────────────────
// wscript 用 ShellExecute 把参数拼成 powershell.exe 命令行：引号必须按
// CommandLineToArgvW 规则双写，CR/LF/TAB 无法在单行命令行里安全承载，必须拒绝。
function parseWindowsCommandLine(commandLine) {
  const argv = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < commandLine.length; index += 1) {
    const char = commandLine[index];
    if (char === '"') {
      if (quoted && commandLine[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (!quoted && (char === ' ' || char === '\t')) {
      if (current) argv.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current) argv.push(current);
  return argv;
}

test('VBS 启动参数双写引号转义，并拒绝含 CR/LF 的参数', () => {
  const vbs = readSource('apply-update.vbs');
  const quote = vbs.match(/Function QuoteArgument\(value\)([\s\S]*?)End Function/);
  assert.ok(quote, 'QuoteArgument 必须可独立提取');
  assert.match(quote[1], /Replace\(text, """", """"""\)/, '引号必须双写转义');
  assert.match(quote[1], /QuoteArgument = """" & Replace/, '转义后必须整体再加引号');
  const control = vbs.match(/Function HasControlChar\(value\)([\s\S]*?)End Function/);
  assert.ok(control, 'HasControlChar 必须可独立提取');
  assert.match(control[1], /InStr\(text, vbCr\) > 0 Or InStr\(text, vbLf\) > 0 Or InStr\(text, vbTab\) > 0/,
    '必须识别 CR/LF/TAB');
  assert.match(vbs, /cmd = cmd & " " & QuoteArgument\(argText\)/, '拼命令行只能走 QuoteArgument');
  assert.doesNotMatch(vbs, /cmd = cmd & " """ & WScript\.Arguments/, '不能再把原始参数直接拼进命令行');
  assert.match(
    vbs,
    /If hasBadArgument Then[\s\S]{0,160}WriteSpawnFailureReceipt[\s\S]{0,80}WScript\.Quit 1/,
    '含控制字符时写失败回执后退出，不能继续拼命令行'
  );

  // 纯函数等价规则（与 VBS 的 QuoteArgument 一致）+ 命令行往返样例。
  const quoteArgument = (value) => '"' + String(value).replace(/"/g, '""') + '"';
  for (const sample of [
    'C:\\Program Files\\WorkDaddy\\WorkDaddy-Setup-5.2.0.8.exe',
    'C:\\Users\\张三\\AppData\\Local\\Programs\\WorkDaddy',
    'D:\\up"date\\pkg 1.zip',
    '-DeadlineAt',
  ]) {
    const argv = parseWindowsCommandLine('powershell.exe -File ' + quoteArgument(sample));
    assert.deepEqual(argv, ['powershell.exe', '-File', sample], '转义后必须还原成同一个参数: ' + sample);
  }
});

test('apply-update.vbs 保持纯 ASCII 与 CRLF，避免 WSH 按 ANSI 代码页解析吞掉换行', (t) => {
  // 5.2.0.11/5.2.0.12 的回归：WSH 用系统 ANSI 代码页（中文 Windows 为 CP936）读取 .vbs，
  // UTF-8 中文注释在 CP936 下会把换行吞进双字节字符，导致编译阶段就报「缺少语句」，
  // 更新脚本根本起不来（wscript 弹窗，daemon 30 秒后判 apply-never-started）。
  const raw = fs.readFileSync(path.join(root, 'apply-update.vbs'));
  assert.equal(
    Array.from(raw).some((byte) => byte > 0x7f),
    false,
    'apply-update.vbs 不能包含非 ASCII 字节，中文文案用 ChrW() 拼装'
  );
  const latin = raw.toString('latin1');
  assert.equal((latin.match(/(?<!\r)\n/g) || []).length, 0, 'apply-update.vbs 必须使用 CRLF 换行');
  assert.ok(latin.includes('\r\n'), 'apply-update.vbs 不能是单行文件');
  if (process.platform !== 'win32') return;
  const dir = temporaryDir(t);
  const copy = path.join(dir, 'apply-update-check.vbs');
  fs.writeFileSync(copy, raw);
  const result = spawnSync('cscript.exe', ['//nologo', copy], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  if (result.error && result.error.code === 'ENOENT') return;
  assert.equal(result.error, undefined, 'cscript 编译检查不应抛出异常: ' + (result.error && result.error.message));
  assert.equal((result.stderr || '').trim(), '', 'apply-update.vbs 必须能通过 VBScript 编译: ' + result.stderr);
  // 无参数运行只走 WScript.Quit 1，不创建任何外部进程。
  assert.equal(result.status, 1);
});

// ── ISSUE #79：安装阶段 verify 超时、Setup code=1、VBS 弹窗与日志乱码 ─────────
function writePowerShellHarness(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '\uFEFF' + body, 'utf8');
  return file;
}

function runPowerShellHarness(dir, name, body) {
  const file = writePowerShellHarness(dir, name, body);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], {
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, 'PowerShell 测试不应抛错: ' + (result.error && result.error.message));
  return result;
}

function runPowerShellHarnessAsync(dir, name, body) {
  const file = writePowerShellHarness(dir, name, body);
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], {
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('PowerShell 测试超时'));
    }, 30000);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

test('verify 等待容忍慢响应、按 DataDir 重读 token，避免 2 秒超时与无 token 误报', async (t) => {
  const apply = readSource('apply-update.ps1');
  assert.match(apply, /\[string\]\$DataDir = ''/);
  assert.match(apply, /function Read-ApplyApiToken/);
  assert.match(apply, /-TimeoutSec \$probeTimeoutSec/);
  assert.match(apply, /\$probeMaxTimeoutSec = 8/);
  assert.doesNotMatch(apply, /-TimeoutSec 2\b/, '2 秒超时会误判正在启动的新版 daemon');
  assert.match(apply, /X-WorkDaddy-Token/);
  assert.match(apply, /-TokenAvailable \$tokenAvailable/);
  assert.match(daemon, /'-DataDir', DATA_DIR,/);
  if (process.platform !== 'win32') return;

  const dir = temporaryDir(t);
  const token = 'a'.repeat(64);
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, token: req.headers['x-workdaddy-token'] || '' });
    // 模拟 daemon 启动期事件循环阻塞：超过旧脚本 2 秒超时，但小于新脚本 8 秒。
    setTimeout(() => {
      const authed = (req.headers['x-workdaddy-token'] || '') === token;
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({
        ok: true,
        version: '5.2.0.13',
        buildId: 'build-1',
        privilege: 'standard',
        profile: { id: 'codebuddy-cn' },
        ...(authed ? { pid: 12345 } : {}),
      }));
    }, 3200);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = server.address().port;
  const dataDir = path.join(dir, 'data');
  const appDir = path.join(dir, 'app');
  fs.mkdirSync(path.join(appDir, 'scripts'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, '.api-token'), token + '\n');
  fs.writeFileSync(path.join(dataDir, 'ui-port.json'), JSON.stringify({ profileId: 'codebuddy-cn', port }));
  fs.writeFileSync(path.join(appDir, 'scripts', 'daemon.js'), '// placeholder');

  const start = apply.indexOf('function Read-ApplyApiToken');
  const end = apply.indexOf('function Invoke-ApplySetupInstaller');
  assert.ok(start >= 0 && end > start, '等待 daemon 的函数段必须可定位');
  const waitFunctions = apply.slice(start, end);
  const harness = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    `$Profile = 'codebuddy-cn'`,
    `$Port = ${port}`,
    `$DataDir = '${dataDir.replace(/'/g, "''")}'`,
    `$AppDir = '${appDir.replace(/'/g, "''")}'`,
    'function Write-ApplyLog { param([string]$Message) }',
    'function Assert-DaemonStatusIdentity {',
    '  param($Status, $Port, $ExpectedProfile, $ExpectedVersion, $ExpectedDaemonScript, [string]$ExpectedBuildId = "", [bool]$TokenAvailable = $true, [string]$TokenFile = "")',
    '  if (-not $TokenAvailable) { throw "missing token" }',
    '  if ($null -eq $Status -or $Status.pid -isnot [int]) { throw "missing pid" }',
    '  if ($Status.profile.id -cne $ExpectedProfile) { throw "profile mismatch" }',
    '  if ($Status.version -cne $ExpectedVersion) { throw "version mismatch" }',
    '}',
    waitFunctions,
    `$deadline = [DateTimeOffset]::UtcNow.AddSeconds(15)`,
    `try {`,
    `  $status = Wait-ApplyDaemonReady -ExpectedVersion '5.2.0.13' -ExpectedBuildId 'build-1' -Deadline $deadline`,
    `  Write-Output ('READY pid=' + $status.pid)`,
    `} catch {`,
    `  Write-Output ('FAILED ' + $_.Exception.Message)`,
    `  exit 1`,
    `}`,
  ].join('\n');
  const result = await runPowerShellHarnessAsync(dir, 'wait-daemon.ps1', harness);
  assert.equal(result.status, 0, '慢响应 daemon 应通过 verify: ' + result.stdout + result.stderr);
  assert.match(result.stdout, /READY pid=12345/);
  assert.ok(requests.length >= 1, '必须实际请求 /api/status');
  assert.equal(requests[0].token, token, '请求必须携带从 DataDir 读取的 X-WorkDaddy-Token');
});

test('无 .api-token 时身份校验给出明确错误而不是笼统字段错误', (t) => {
  const boundary = readSource('windows-process-boundary.ps1');
  assert.match(boundary, /未读到 \.api-token，无法验证 daemon 身份/);
  assert.match(boundary, /TokenAvailable/);
  if (process.platform !== 'win32') return;
  const fn = boundary.match(/function Assert-DaemonStatusIdentity \{[\s\S]*?\n\}\n/);
  assert.ok(fn, 'Assert-DaemonStatusIdentity 必须可定位');
  const dir = temporaryDir(t);
  const harness = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    fn[0],
    `$status = '{"ok":true,"version":"5.2.0.13","privilege":"standard","profile":{"id":"workbuddy-cn"}}' | ConvertFrom-Json`,
    `try {`,
    `  Assert-DaemonStatusIdentity -Status $status -Port 47832 -ExpectedProfile 'workbuddy-cn' -ExpectedVersion '5.2.0.13' -ExpectedDaemonScript 'C:\\WorkDaddy\\scripts\\daemon.js' -TokenAvailable $false -TokenFile 'C:\\Data\\.api-token'`,
    `  Write-Output 'NO_ERROR'`,
    `  exit 1`,
    `} catch {`,
    `  Write-Output ('ERR=' + $_.Exception.Message)`,
    `}`,
  ].join('\n');
  const result = runPowerShellHarness(dir, 'assert-identity.ps1', harness);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /NO_ERROR/);
  assert.match(result.stdout, /ERR=.*\.api-token/);
});

test('Setup.exe 静默安装 code=1 会延迟重试并给出手动安装包路径', () => {
  const apply = readSource('apply-update.ps1');
  assert.match(apply, /function Invoke-ApplySetupInstaller/);
  assert.match(apply, /\/LOG="' \+ \$setupLog \+ '"/, '必须保留 Inno 安装日志便于定位 code=1');
  assert.match(apply, /\$exitCode -eq 1 -and \$installAttempt -lt 2/, 'code=1 必须延迟重试一次');
  const helper = apply.slice(apply.indexOf('function Invoke-ApplySetupInstaller'), apply.indexOf('function Rollback-App'));
  assert.match(helper, /Stop-WorkBuddyForUpdate/, '重试前必须再次清理可能残留的客户端进程');
  assert.match(helper, /请手动运行安装包/, '最终失败必须附上安装包路径');
  assert.match(apply, /Invoke-ApplySetupInstaller -Package \$SrcPackage -TargetDir \$AppDir -LogDir \$LogDir/);
});

test('apply-update.vbs 全局错误保护、无弹窗，UTF-8 写入不带 BOM', (t) => {
  const rawVbs = fs.readFileSync(path.join(root, 'apply-update.vbs'), 'utf8');
  const vbs = readSource('apply-update.vbs');
  assert.match(vbs, /On Error Resume Next\r?\nSet shell = CreateObject\("WScript\.Shell"\)/,
    '全局初始化必须先开启 On Error Resume Next');
  assert.match(vbs, /If Err\.Number <> 0 Then\r?\n\s*FailAndQuit/, 'COM 创建失败必须写失败回执并退出');
  assert.match(vbs, /Sub FailAndQuit/);
  assert.doesNotMatch(vbs, /On Error GoTo 0/, '不能关闭错误保护让 WSH 弹出运行时错误窗口');
  assert.doesNotMatch(vbs, /MsgBox/, 'apply-update.vbs 不得弹窗');
  assert.match(vbs, /AppendUtf8/, '失败回执必须走统一编码写入');
  if (process.platform !== 'win32') return;

  const dir = temporaryDir(t);
  const helperStart = rawVbs.indexOf('Sub AppendUtf8');
  const helperEnd = rawVbs.indexOf('Sub WriteSpawnFailureReceipt');
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'UTF-8 写入函数必须可定位');
  const harness = [
    'Option Explicit',
    rawVbs.slice(helperStart, helperEnd),
    'WriteUtf8 WScript.Arguments(0), "first " & ChrW(&H4E2D) & vbCrLf',
    'AppendUtf8 WScript.Arguments(0), "second " & ChrW(&H6587) & vbCrLf',
  ].join('\r\n');
  const scriptPath = path.join(dir, 'utf8-helpers.vbs');
  const outputPath = path.join(dir, 'utf8-helpers.log');
  fs.writeFileSync(scriptPath, harness, 'latin1');
  const result = spawnSync('cscript.exe', ['//nologo', scriptPath, outputPath], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const bytes = fs.readFileSync(outputPath);
  assert.notEqual(bytes[0], 0xEF, 'UTF-8 输出不能带 BOM');
  assert.equal(bytes.toString('utf8'), 'first 中\r\nsecond 文\r\n');
});

test('apply.log 统一写 UTF-8 无 BOM，并清理旧版本残留 BOM', (t) => {
  const apply = readSource('apply-update.ps1');
  assert.doesNotMatch(apply, /Add-Content[^\n]*-Encoding UTF8/);
  assert.match(apply, /\[IO\.File\]::AppendAllText/);
  assert.match(apply, /New-Object System\.Text\.UTF8Encoding\(\$false\)/);
  assert.match(apply, /Remove-Utf8Bom/);
  if (process.platform !== 'win32') return;

  const dir = temporaryDir(t);
  const logPath = path.join(dir, 'apply.log');
  fs.writeFileSync(logPath, '\uFEFF第一行\r\n', 'utf8');
  const start = apply.indexOf('function Write-ApplyLog');
  const end = apply.indexOf('function Stop-ApplyTranscript');
  assert.ok(start >= 0 && end > start, '日志函数段必须可定位');
  const harness = [
    "$ErrorActionPreference = 'Stop'",
    `$script:LogPath = '${logPath.replace(/'/g, "''")}'`,
    apply.slice(start, end),
    'Remove-Utf8Bom -Path $script:LogPath',
    "Write-ApplyLog 'line-two'",
  ].join('\n');
  const result = runPowerShellHarness(dir, 'apply-log.ps1', harness);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const bytes = fs.readFileSync(logPath);
  assert.notEqual(bytes[0], 0xEF, '日志文件不能残留 BOM');
  const text = bytes.toString('utf8');
  assert.ok(text.includes('第一行'), '已有 UTF-8 中文不能被破坏');
  assert.ok(text.includes('line-two'));
});

// ── Task 6.3：更新阶段枚举（F15）───────────────────────────────────────────
test('apply-update.ps1 的早退阶段落在 UPDATE_STAGES 枚举内，不再产生空白阶段', () => {
  const apply = readSource('apply-update.ps1');
  const stages = Object.values(UPDATE_STAGES);
  // identity / boundary / profile 这类早退统一归入 precheck，原因由 errorCode 区分。
  assert.doesNotMatch(apply, /-Stage '(identity|boundary|profile)'/);
  for (const match of apply.matchAll(/-Stage '([a-z][a-z-]*)'/g)) {
    assert.ok(stages.includes(match[1]), '阶段不在统一枚举内: ' + match[1]);
  }
  assert.match(apply, /-Stage 'precheck' -ErrorCode 'identity-unavailable'/);
  assert.match(apply, /-Stage 'precheck' -ErrorCode 'boundary-unavailable'/);
  assert.match(apply, /-Stage 'precheck' -ErrorCode 'unknown-profile'/);
  // Write-ApplyFailure 兜底：任何未知阶段都落成 precheck，回执里不会出现空白阶段。
  assert.match(
    apply,
    /if \(-not \$script:StageTimeoutMs\.ContainsKey\(\$Stage\)\) \{ \$Stage = 'precheck' \}/
  );
  assert.match(
    apply,
    /if \(-not \$script:StageTimeoutMs\.ContainsKey\(\$Stage\)\) \{ throw "未知更新阶段: \$Stage" \}/
  );
  const prefix = apply.match(/\$script:StageLogPrefix = @\{([\s\S]*?)\n\}/);
  assert.ok(prefix, '阶段日志前缀必须可定位');
  for (const match of prefix[1].matchAll(/^\s*([a-z][a-z-]*)\s*=\s*'STAGE/gm)) {
    assert.ok(stages.includes(match[1]), '阶段日志前缀不在统一枚举内: ' + match[1]);
  }
});
