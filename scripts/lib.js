/**
 * WorkBuddy 多账号切换器 - 共享逻辑
 *
 * 原理：WorkBuddy 桌面端的登录信息保存在
 *   ~/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info
 * 其中 account.uid 是用户唯一 ID。本插件把该文件按 <uid>.info 分文件备份到稳定目录，
 * 切换登录时把对应备份复制回原文件即可。
 *
 * 环境变量（均可覆盖默认值）：
 *   WBSWITCH_AUTH_FILE  登录信息文件路径
 *   WBSWITCH_DATA_DIR   备份数据目录
 */
'use strict';

const { accountIdentity } = require('./account-identity');
const { replaceFileWithRetry } = require('./atomic-file-write.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { getProfile, profileDataDir, sharedDataDir, resolveWorkBuddyAuthFile } = require('./profiles.js');

const plat = require('./platform.js');

const IS_WIN = plat.IS_WIN;
const IS_MAC = plat.IS_MAC;
const IS_LINUX = plat.IS_LINUX;

// 备份数据目录：macOS ~/Library/Application Support/WorkDaddy
//             Linux $XDG_CONFIG_HOME/WorkDaddy (~/.config/WorkDaddy)
//             Windows %APPDATA%\WorkDaddy
const PLATFORM_DATA_DIR = path.join(plat.appSupport, 'WorkDaddy');
// 旧版 HelloBuddy 目录只存在于 macOS 历史版本，仅 macOS 需要做隐式迁移
const LEGACY_DATA_DIR = IS_MAC
  ? path.join(os.homedir(), 'Library', 'Application Support', 'HelloBuddy')
  : null;

// ===================== [wd-compat] WorkBuddy 5.6+ $wbEncrypted 字段信封解密适配 =====================
// WorkBuddy 5.6 起对 workbuddy.cn 域账号启用 at-rest 字段级加密（编译期策略，无用户开关）：
//   auth/account 文件中 nickname/phoneNumber/accessToken/refreshToken 等写为
//   {"$wbEncrypted":1,"envelope":"<base64(JSON)>"}，内层 AES-256-GCM（sym-v1 帧 + AAD）。
// 方案：读取端解密——经 WorkBuddy 自带 Electron（ELECTRON_RUN_AS_NODE=1）子进程调用原生
//   绑定取密钥负载并派生密钥；密钥只经管道回传、内存缓存、绝不落盘、绝不写日志。
// 失败语义：任何一步失败保留原值、60s 后允许重试——不阻断账号管理，界面以「(已加密)」占位降级。
const WD_COMPAT = {
  key: null,
  keyFingerprint: '',
  derivedAt: 0,
  keyFailAt: 0,
  keyFailReason: '',
  keyMismatchAt: 0,
  lastRotationAt: 0,
  decOk: 0,
  decFail: 0,
};
const WD_COMPAT_KEY_RETRY_MS = 60000;
// 磁盘上的信封 keyId 变过（客户端升级/换机）时，缓存的密钥会一直解不开；只有重新
// 取钥才可能恢复。取到的新密钥仍然解不开时按「密钥不匹配」冷却 5 分钟，避免每份
// 登录文件、每次轮询都去拉一个 Electron 子进程。
const WD_COMPAT_KEY_MISMATCH_TTL_MS = 5 * 60 * 1000;

// 被 wdCompatStaticKey 以 ELECTRON_RUN_AS_NODE=1 方式再次执行本文件时派生密钥并退出。
// 密钥只写父子进程管道；该绑定仅存在于 WorkBuddy 的 Electron 运行时内。
if (process.argv.includes('--wd-compat-print-key')) {
  try {
    const binding = process._linkedBinding('electron_browser_workbuddy_storage');
    const payload = JSON.parse(binding.loggerGet());
    if (payload && payload.version === 1 && typeof payload.atRestSecretKey === 'string') {
      const key = crypto.createHash('sha256').update(payload.atRestSecretKey, 'utf8').digest();
      process.stdout.write(`WD_COMPAT_KEY ${key.toString('base64')}\n`);
      key.fill(0);
      process.exit(0);
    }
    process.stderr.write('payload schema mismatch');
    process.exit(4);
  } catch (e) { process.stderr.write(String(e.message || e).slice(0, 200)); process.exit(3); }
}

function isWbEncryptedEnvelope(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && v.$wbEncrypted === 1 && typeof v.envelope === 'string';
}

function wdCompatContainsEncryptedFields(value) {
  if (isWbEncryptedEnvelope(value)) return true;
  if (Array.isArray(value)) return value.some(wdCompatContainsEncryptedFields);
  if (!value || typeof value !== 'object') return false;
  return Object.values(value).some(wdCompatContainsEncryptedFields);
}

const WD_COMPAT_ENCRYPTED_PLACEHOLDER = '(已加密)';

/** 信封字段的展示兜底：取钥不可用时显示占位而非整段密文/[object Object]。 */
function wdCompatText(v) {
  if (typeof v === 'string') return v;
  return isWbEncryptedEnvelope(v) ? WD_COMPAT_ENCRYPTED_PLACEHOLDER : '';
}

/** 可展示昵称：取钥失败时的占位不是真实昵称，按缺失处理以回落其他来源。 */
function wdCompatNickname(v) {
  const text = wdCompatText(v).trim();
  return text === WD_COMPAT_ENCRYPTED_PLACEHOLDER ? '' : text;
}

/** 只返回可直接用于 HTTP 的明文 token；信封不可用时返回空字符串。 */
function wdCompatAuthToken(auth) {
  if (!auth || typeof auth !== 'object') return '';
  const value = auth.accessToken ?? auth.access_token ?? auth.token;
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * WorkBuddy 5.8 may redact account.phoneNumber while the access-token claims
 * still carry the account's verified mobile as preferred_username. Keep only
 * a strict mainland mobile shape; never expose arbitrary token claims.
 */
function wdCompatTokenPhone(token) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return '';
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const candidates = [payload.phone_number, payload.phoneNumber, payload.mobile, payload.preferred_username];
    return candidates.map((value) => String(value == null ? '' : value).trim()).find((value) => /^1\d{10}$/.test(value)) || '';
  } catch (_) {
    return '';
  }
}

function wdCompatHasAuthCredential(auth) {
  if (!auth || typeof auth !== 'object') return false;
  const value = auth.accessToken ?? auth.access_token ?? auth.token;
  return typeof value === 'string' ? value.trim().length > 0 : isWbEncryptedEnvelope(value);
}

// wd-compat 的诊断默认写到「数据目录/daemon.log」。daemon 启动后会注入自己的 log
// 函数（见 setWdCompatLogSink），这样自定义 WBSWITCH_DATA_DIR / 多 profile 时，
// 取钥与解密失败日志和 daemon 的主日志在同一份文件里，不会再各写一处。
let WD_COMPAT_LOG_SINK = null;

function setWdCompatLogSink(sink) {
  WD_COMPAT_LOG_SINK = typeof sink === 'function' ? sink : null;
}

function wdCompatLogFile() {
  const configured = String(process.env.WBSWITCH_DATA_DIR || '').trim();
  const root = configured && !isLegacyDataDir(configured) ? configured : PLATFORM_DATA_DIR;
  return path.join(root, 'daemon.log');
}

function wdCompatLog(msg) {
  const text = String(msg == null ? '' : msg)
    .replace(/([?&](?:wbSeedToken|seedToken|access_token|refresh_token|token)=)[^&\s"']+/ig, '$1[redacted]')
    .replace(/(^|[^\d])(1[3-9]\d{9})(?!\d)/g, (match, prefix, phone) => prefix + phone.slice(0, 3) + '****' + phone.slice(-4));
  try {
    if (WD_COMPAT_LOG_SINK) { WD_COMPAT_LOG_SINK(text); return; }
    fs.appendFileSync(wdCompatLogFile(), `[wd-compat] ${text}\n`);
  } catch (_) {}
}

// Windows 安装目录可以由用户选择，不能只依赖默认的 %LOCALAPPDATA% 路径。
// profiles.js 会读取当前 profile 的 workbuddy-target.json，并返回已经过 profile
// 校验的主程序路径；只在 Node/daemon 侧读取，注入到 renderer 的 compat 脚本不会触发。
function wdCompatConfiguredExe() {
  if (!IS_WIN || typeof module === 'undefined' || !module.exports) return '';
  try {
    const { getProfile } = require('./profiles.js');
    const profile = getProfile(process.env.WBSWITCH_PROFILE || 'workbuddy-cn', {
      dataDir: process.env.WBSWITCH_DATA_DIR || undefined,
      env: process.env,
      platform: process.platform,
    });
    return profile && typeof profile.appPath === 'string' ? profile.appPath : '';
  } catch (_) {
    return '';
  }
}

// WorkBuddy 5.12+ 采用版本化安装：根目录 WorkBuddy.exe 只是启动桩，真正的
// Electron 可执行文件是 versions/<版本>/WorkBuddy-app.exe。启动桩不响应
// ELECTRON_RUN_AS_NODE，直接退出（exit=0）且不输出密钥，导致所有加密账号
// 解密失败。这里优先返回版本目录中的真实 Electron 可执行文件。
function wdCompatVersionedAppCandidates(rootDir, appNames) {
  const pathApi = path.win32;
  const base = String(rootDir || '').trim();
  if (!base) return [];
  const versionsDir = pathApi.join(base, 'versions');
  let versions = [];
  try {
    versions = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))
      .slice(0, 5);
  } catch (_) {
    return [];
  }
  const names = new Set(appNames);
  const result = [];
  for (const version of versions) {
    for (const name of names) result.push(pathApi.join(versionsDir, version, name));
    // 兜底：版本目录里的 Electron 入口偶尔会改名，扫描一次 *-app.exe。
    try {
      for (const file of fs.readdirSync(pathApi.join(versionsDir, version))) {
        if (/-app\.exe$/i.test(file) && !names.has(file)) result.push(pathApi.join(versionsDir, version, file));
      }
    } catch (_) {}
  }
  return result;
}

// ===== Windows 客户端全局定位（任意盘符/安装目录） =====
// 账号解密必须用「当前正在使用的那份 WorkBuddy」取 at-rest 密钥。除了显式配置和
// C 盘默认目录，还依次尝试：运行中进程映像、注册表安装记录、固定磁盘有限深度扫描。
// 结果缓存 5 分钟，避免每次读取账号都拉起 PowerShell 或遍历磁盘。
const WD_COMPAT_DISCOVERY = { at: 0, key: '', paths: [] };
const WD_COMPAT_DISCOVERY_TTL_MS = 5 * 60 * 1000;

function wdCompatPowerShell(script, timeoutMs) {
  try {
    const result = require('child_process').spawnSync('powershell', [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
      '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + script,
    ], { encoding: 'utf8', timeout: timeoutMs || 12000, windowsHide: true });
    if (!result || result.error || result.status !== 0) return '';
    return String(result.stdout || '');
  } catch (_) {
    return '';
  }
}

function wdCompatOutputLines(output) {
  return String(output || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function wdCompatRunningExePaths() {
  const script = "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | " +
    "Where-Object { $_.ExecutablePath -and ($_.Name -match '^(WorkBuddy|WorkBuddyAI|CodeBuddy)') } | " +
    'Select-Object -ExpandProperty ExecutablePath';
  return wdCompatOutputLines(wdCompatPowerShell(script, 12000));
}

function wdCompatRegistryExePaths() {
  const script = [
    '$out=@();',
    "$appKeys=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WorkBuddy.exe','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WorkBuddy.exe','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WorkBuddyAI.exe','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WorkBuddyAI.exe','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\CodeBuddy.exe','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\CodeBuddy.exe');",
    "foreach($k in $appKeys){ $p=Get-ItemProperty -LiteralPath $k -ErrorAction SilentlyContinue; if($p){ if($p.'(default)'){ $out += $p.'(default)' }; if($p.Path){ $out += $p.Path } } };",
    "$uninstall=@('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');",
    "Get-ItemProperty -Path $uninstall -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'WorkBuddy|CodeBuddy' } | ForEach-Object { if($_.DisplayIcon){ $out += ($_.DisplayIcon -replace ',.*$','').Trim() }; if($_.InstallLocation){ $out += (Join-Path $_.InstallLocation 'WorkBuddy.exe'); $out += (Join-Path $_.InstallLocation 'WorkBuddyAI.exe') } };",
    '$out | Where-Object { $_ } | Select-Object -Unique',
  ].join(' ');
  return wdCompatOutputLines(wdCompatPowerShell(script, 15000));
}

function wdCompatFixedDriveRoots() {
  const output = wdCompatPowerShell(
    "(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction SilentlyContinue).DeviceID",
    8000
  );
  return [...new Set(wdCompatOutputLines(output)
    .filter((item) => /^[A-Za-z]:$/.test(item))
    .map((item) => item.toUpperCase() + '\\'))];
}

// 有限深度扫描所有固定磁盘。只在前两种方式都失败时调用，并设 6 秒预算，
// 跳过系统/缓存目录，避免在装有大量文件的机器上长时间阻塞取钥。
function wdCompatScanFixedDrives(appNames) {
  const targets = new Set(appNames.map((name) => String(name).toLowerCase()));
  const skip = new Set([
    'windows', 'programdata', '$recycle.bin', 'system volume information', 'recovery', 'perflogs',
    'appdata', 'node_modules', '.git', '.svn', '.cache', 'cache', 'temp', 'tmp', 'logs',
  ]);
  const common = [
    'Program Files', 'Program Files (x86)', 'Programs', 'Apps', 'Software', 'Tools',
    'WorkBuddy', 'WorkBuddyAI', 'workbuddy', 'workbuddy-ai',
  ];
  const queue = [];
  for (const root of wdCompatFixedDriveRoots()) {
    queue.push({ dir: root, depth: 0 });
    for (const name of common) queue.push({ dir: path.win32.join(root, name), depth: 0 });
  }
  const visited = new Set();
  const found = [];
  const deadline = Date.now() + 6000;
  while (queue.length && Date.now() < deadline) {
    const item = queue.shift();
    const visitKey = String(item.dir || '').toLowerCase();
    if (!visitKey || visited.has(visitKey)) continue;
    visited.add(visitKey);
    let entries;
    try { entries = fs.readdirSync(item.dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      if (entry.isFile() && targets.has(entry.name.toLowerCase())) {
        found.push(path.win32.join(item.dir, entry.name));
      }
    }
    if (item.depth >= 3) continue;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (skip.has(lower) || lower.startsWith('.')) continue;
      queue.push({ dir: path.win32.join(item.dir, entry.name), depth: item.depth + 1 });
    }
  }
  return found;
}

function wdCompatAllowedExeNames(appNames) {
  const names = new Set(appNames.map((name) => String(name).toLowerCase()));
  for (const name of appNames) {
    // 版本化安装的根目录只有启动桩（WorkBuddy.exe），也允许它，
    // 后续会从所在目录继续找 versions/<版本>/ 下的真实 Electron 入口。
    if (/-app\.exe$/i.test(name)) names.add(name.replace(/-app\.exe$/i, '.exe').toLowerCase());
  }
  return names;
}

// 显式配置/发现的路径若是 versions/<版本>/<exe>，dirname 只是版本目录；
// 回到安装根才能枚举 versions/ 找到当前实际安装的实体进程（官方更新会删除旧版本目录）。
function wdCompatInstallRootForBinary(file) {
  const pathApi = path.win32;
  const text = String(file || '').trim();
  if (!text) return '';
  const normalized = pathApi.normalize(text);
  const dir = pathApi.dirname(normalized);
  if (!/^\d+(?:\.\d+){1,3}$/.test(pathApi.basename(dir))) return dir;
  const versionsDir = pathApi.dirname(dir);
  if (pathApi.basename(versionsDir).toLowerCase() !== 'versions') return dir;
  return pathApi.dirname(versionsDir);
}

function wdCompatExpandDiscoveredExe(exe, appNames) {
  const pathApi = path.win32;
  // 注册表 DisplayIcon 可能是 "C:\...\WorkBuddy.exe",0 或 C:\...\WorkBuddy.exe,-1，
  // 统一去掉引号和图标索引，再做文件名白名单判断。
  const normalized = pathApi.normalize(
    String(exe || '').trim()
      .replace(/^"(.*)"\s*(?:,\s*-?\d+)?$/, '$1')
      .replace(/\s*,\s*-?\d+$/, '')
      .trim()
  );
  if (!normalized) return [];
  const allowed = wdCompatAllowedExeNames(appNames);
  if (!allowed.has(pathApi.basename(normalized).toLowerCase())) return [];
  return [
    ...wdCompatVersionedAppCandidates(wdCompatInstallRootForBinary(normalized), appNames),
    normalized,
  ];
}

function wdCompatDiscoveredWindowsExeCandidates(appNames, options = {}) {
  const now = Date.now();
  const allowDriveScan = options.allowDriveScan !== false;
  const cacheKey = appNames.map((name) => String(name).toLowerCase()).sort().join('|') +
    (allowDriveScan ? '|scan' : '|no-scan');
  if (WD_COMPAT_DISCOVERY.key === cacheKey && WD_COMPAT_DISCOVERY.at &&
      now - WD_COMPAT_DISCOVERY.at < WD_COMPAT_DISCOVERY_TTL_MS) {
    return WD_COMPAT_DISCOVERY.paths.slice();
  }
  const candidates = [];
  const add = (paths) => {
    for (const exe of paths) {
      for (const expanded of wdCompatExpandDiscoveredExe(exe, appNames)) {
        if (expanded && !candidates.includes(expanded)) candidates.push(expanded);
      }
    }
  };
  add(wdCompatRunningExePaths());
  add(wdCompatRegistryExePaths());
  // 进程和注册表都没命中时才做全盘扫描；已有显式配置时跳过，避免白等 6 秒。
  if (!candidates.length && allowDriveScan) add(wdCompatScanFixedDrives(appNames));
  WD_COMPAT_DISCOVERY.at = now;
  WD_COMPAT_DISCOVERY.key = cacheKey;
  WD_COMPAT_DISCOVERY.paths = candidates;
  return candidates.slice();
}

function wdCompatWindowsExeCandidates(options = {}) {
  const pathApi = path.win32;
  const localAppData = String(options.localAppData || process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'));
  const profileId = String(options.profileId || process.env.WBSWITCH_PROFILE || 'workbuddy-cn').trim().toLowerCase();
  const configured = String(options.configured || '').trim();
  const appNames = profileId === 'workbuddy-ai'
    ? ['WorkBuddyAI-app.exe', 'WorkBuddy-app.exe']
    : ['WorkBuddy-app.exe'];
  const candidates = [];
  // 运行中/注册表/全盘发现的客户端优先级最高：机器上可能同时存在多份安装，
  // 只有当前运行的那份掌握账号密文对应的 at-rest 密钥；显式 target 次之。
  candidates.push(...wdCompatDiscoveredWindowsExeCandidates(appNames, { allowDriveScan: !configured }));
  // 真正的 Electron 入口优先于根目录启动桩，避免每次取钥都拉起一个客户端实例。
  // 配置指向已删除的旧版本目录时，回到安装根枚举当前 versions/。
  if (configured) candidates.push(...wdCompatVersionedAppCandidates(wdCompatInstallRootForBinary(configured), appNames));
  // CodeBuddy cannot expose WorkBuddy's storage binding. Keep both official
  // WorkBuddy binaries available as key providers when importing their
  // encrypted account backups into a CodeBuddy profile.
  if (profileId === 'workbuddy-cn' || profileId === 'workbuddy-ai') {
    if (configured) candidates.push(configured);
  }
  for (const root of [
    pathApi.join(localAppData, 'Programs', 'WorkBuddy'),
    pathApi.join(localAppData, 'Programs', 'WorkBuddyAI'),
    pathApi.join(localAppData, 'Programs', 'WorkBuddy AI'),
  ]) candidates.push(...wdCompatVersionedAppCandidates(root, appNames));
  candidates.push(
    pathApi.join(localAppData, 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
    pathApi.join(localAppData, 'Programs', 'WorkBuddyAI', 'WorkBuddyAI.exe'),
    pathApi.join(localAppData, 'Programs', 'WorkBuddy AI', 'WorkBuddyAI.exe'),
  );
  return [...new Set(candidates.filter(Boolean))];
}

function wdCompatExeCandidates() {
  if (process.env.WORKDADDY_WB_EXE) return [process.env.WORKDADDY_WB_EXE];
  const home = os.homedir();
  if (IS_MAC) {
    const apps = [];
    for (const root of ['/Applications', path.join(home, 'Applications')]) {
      for (const name of ['WorkBuddy.app', 'WorkBuddy AI.app']) {
        apps.push(path.join(root, name, 'Contents', 'MacOS', 'Electron'));
      }
    }
    return apps;
  }
  if (IS_WIN) {
    const configured = wdCompatConfiguredExe();
    return wdCompatWindowsExeCandidates({
      localAppData: process.env.LOCALAPPDATA || '',
      profileId: process.env.WBSWITCH_PROFILE || 'workbuddy-cn',
      configured,
    });
  }
  return ['/opt/WorkBuddy/workbuddy', '/opt/WorkBuddy/workbuddy-ai'];
}

// 解密失败日志节流：备份每 15 秒扫一次 auth 目录，逐字段/逐次打日志会把主日志冲掉。
const WD_COMPAT_DECRYPT_LOG_MIN_MS = 5 * 60 * 1000;
let wdCompatDecryptLog = { key: '', at: 0 };

function wdCompatKeyFingerprint(key) {
  return key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) : '';
}

function wdCompatStaticKey() {
  if (WD_COMPAT.key) return WD_COMPAT.key;
  if (WD_COMPAT.keyFailAt && Date.now() - WD_COMPAT.keyFailAt < WD_COMPAT_KEY_RETRY_MS) {
    throw new Error(WD_COMPAT.keyFailReason || '取钥暂不可用');
  }
  let lastErr = '未找到 WorkBuddy 可执行文件';
  for (const exe of wdCompatExeCandidates()) {
    if (!fs.existsSync(exe)) continue;
    const r = require('child_process').spawnSync(exe, [__filename, '--wd-compat-print-key'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: 15000, encoding: 'utf8',
      // daemon 常由启动器/计划任务在无控制台会话里拉起，不隐藏窗口的 spawn
      // 在部分环境会直接失败（拿不到 stdout），表现为「独立跑可以、daemon 里不行」。
      windowsHide: true,
    });
    const m = r.stdout && r.stdout.match(/WD_COMPAT_KEY ([A-Za-z0-9+/=]+)/);
    if (m) {
      WD_COMPAT.key = Buffer.from(m[1], 'base64');
      WD_COMPAT.keyFingerprint = wdCompatKeyFingerprint(WD_COMPAT.key);
      WD_COMPAT.derivedAt = Date.now();
      WD_COMPAT.keyFailAt = 0;
      WD_COMPAT.keyFailReason = '';
      WD_COMPAT.keyMismatchAt = 0;
      return WD_COMPAT.key;
    }
    lastErr = (r.stderr && String(r.stderr).trim().slice(0, 120)) || r.error && String(r.error.message || r.error).slice(0, 120) || `exit=${r.status}`;
  }
  WD_COMPAT.keyFailAt = Date.now();
  WD_COMPAT.keyFailReason = lastErr;
  wdCompatLog(`取钥失败 60s 后重试 : ${lastErr}`);
  throw new Error(lastErr);
}

/** 只有「已有缓存密钥 + 不在不匹配冷却期」时，重新取钥才有意义。 */
function wdCompatShouldRefreshKey(state = WD_COMPAT, now = Date.now()) {
  if (!state || !state.key) return false;
  if (state.keyMismatchAt && now - state.keyMismatchAt < WD_COMPAT_KEY_MISMATCH_TTL_MS) return false;
  return true;
}

// 解密失败最常见的原因是客户端升级后 at-rest 密钥轮换：缓存密钥仍然「看起来有效」，
// 于是永远不会重新取钥。这里按需清缓存、重新发现可执行文件并取钥一次；新密钥
// 仍然解不开就进入 5 分钟冷却，避免反复拉起 Electron 子进程。
function wdCompatRotateKeyOnDecryptFailure() {
  if (!wdCompatShouldRefreshKey()) return false;
  const previous = WD_COMPAT.keyFingerprint;
  WD_COMPAT.key = null;
  WD_COMPAT.keyFingerprint = '';
  WD_COMPAT.keyFailAt = 0;
  WD_COMPAT.keyFailReason = '';
  WD_COMPAT_DISCOVERY.key = '';
  WD_COMPAT_DISCOVERY.at = 0;
  try {
    wdCompatStaticKey();
  } catch (e) {
    wdCompatLog(`重新取钥失败 按未解密降级: ${String(e.message || e).slice(0, 120)}`);
    return false;
  }
  if (WD_COMPAT.keyFingerprint === previous) {
    WD_COMPAT.keyMismatchAt = Date.now();
    wdCompatLog('密钥与登录文件信封不匹配 客户端可能更换了 at-rest 密钥 5 分钟内不再重试取钥');
    return false;
  }
  WD_COMPAT.lastRotationAt = Date.now();
  wdCompatLog('检测到 at-rest 密钥轮换 已重新取钥并重试解密');
  return true;
}

function wdCompatSealField(value, key, env) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(wdCompatEnvelopeAAD(env));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { $wbEncrypted: 1, envelope: Buffer.from(JSON.stringify({
    suite: env.suite, keyId: env.keyId || '', nonce: nonce.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'),
  })).toString('base64') };
}

function wdCompatEnvelopeAAD(env) {
  const FRAMING_FIELD = 2, FMT_FIELD = 'WBEV1', AAD_DOMAIN = Buffer.from('WB-AAD\0', 'ascii');
  const lp = (s) => { const b = Buffer.from(s, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  return Buffer.concat([
    AAD_DOMAIN, Buffer.from([1]), lp(FMT_FIELD), lp('sym-v1'), u32(env.suite || 1),
    lp(env.keyId || ''), Buffer.from([FRAMING_FIELD]), Buffer.from([0]), Buffer.from([0]),
  ]);
}

function wdCompatOpenEnvelope(env, key) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.nonce, 'base64'), { authTagLength: 16 });
  d.setAAD(wdCompatEnvelopeAAD(env));
  d.setAuthTag(Buffer.from(env.authTag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(env.ciphertext, 'base64')), d.final()]).toString('utf8');
}

/**
 * 原地解密 JSON 中的全部 $wbEncrypted 信封字段；失败字段保留原值，不抛错。
 * options.keyProvider 仅供诊断/测试注入密钥来源；正常路径使用客户端取钥。
 */
function wdCompatDecryptAuthJson(json, options = {}) {
  if (!json || typeof json !== 'object') return json;
  const keyProvider = typeof options.keyProvider === 'function' ? options.keyProvider : null;
  let firstFail = '';
  let failKeyId = '';
  const walk = () => {
    let failures = 0;
    const visit = (node) => {
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (!node || typeof node !== 'object') return;
      for (const k of Object.keys(node)) {
        const v = node[k];
        if (isWbEncryptedEnvelope(v)) {
          let env = null;
          try {
            env = JSON.parse(Buffer.from(v.envelope, 'base64').toString('utf8'));
            node[k] = wdCompatOpenEnvelope(env, keyProvider ? keyProvider() : wdCompatStaticKey());
            WD_COMPAT.decOk++;
          } catch (e) {
            failures++;
            WD_COMPAT.decFail++;
            if (!firstFail) {
              firstFail = `${k}: ${String(e.message || e).slice(0, 80)}`;
              failKeyId = env && typeof env.keyId === 'string' ? env.keyId : '';
            }
          }
        } else if (v && typeof v === 'object') visit(v);
      }
    };
    visit(json);
    return failures;
  };
  let failures = walk();
  if (failures && !keyProvider && wdCompatRotateKeyOnDecryptFailure()) {
    failures = walk();
    if (failures) WD_COMPAT.keyMismatchAt = Date.now();
  }
  if (failures) {
    // 一次调用只记一条，并按「失败字段数 + keyId」节流到 5 分钟一次：
    // 一份登录文件有 8 个信封字段，备份扫描每 15 秒就会重新解析一次。
    const logKey = `${failures}|${failKeyId}`;
    const now = Date.now();
    if (wdCompatDecryptLog.key !== logKey || now - wdCompatDecryptLog.at > WD_COMPAT_DECRYPT_LOG_MIN_MS) {
      wdCompatDecryptLog = { key: logKey, at: now };
      wdCompatLog(`解密失败 ${failures} 个字段${failKeyId ? ` (keyId=${failKeyId})` : ''}: 首次 ${firstFail}`);
    }
  }
  return json;
}

function wdCompatKeyState() {
  return {
    ready: !!WD_COMPAT.key,
    derivedAt: WD_COMPAT.derivedAt || null,
    failedAt: WD_COMPAT.keyFailAt || null,
    lastError: WD_COMPAT.keyFailReason || '',
    mismatchAt: WD_COMPAT.keyMismatchAt || null,
    lastRotationAt: WD_COMPAT.lastRotationAt || null,
    decryptedFields: WD_COMPAT.decOk,
    failedFields: WD_COMPAT.decFail,
  };
}

/** 按原备份的字段信封加密刷新结果；密钥或模板不可用时拒绝写入，绝不降级明文。 */
function wdCompatEncryptAuthJson(json, template) {
  if (!wdCompatContainsEncryptedFields(template)) throw new Error('missing-encryption-template');
  const key = wdCompatStaticKey();
  let fallbackEnvelope = null;
  const envelopes = new Map();
  const inspect = (node) => {
    if (isWbEncryptedEnvelope(node)) {
      const env = JSON.parse(Buffer.from(node.envelope, 'base64').toString('utf8'));
      if (env.suite !== 1) throw new Error('unsupported-encryption-suite');
      wdCompatOpenEnvelope(env, key); // 先验证原信封及密钥，再允许刷新/写入。
      envelopes.set(node, env);
      if (!fallbackEnvelope) fallbackEnvelope = env;
    } else if (node && typeof node === 'object') Object.values(node).forEach(inspect);
  };
  inspect(template);
  const seal = (value, env) => wdCompatSealField(value, key, env);
  const credentialKeys = new Set(['accessToken', 'access_token', 'refreshToken', 'refresh_token', 'idToken', 'id_token', 'token']);
  const walk = (value, original, inAuth = false, field = '') => {
    if (isWbEncryptedEnvelope(original)) {
      if (isWbEncryptedEnvelope(value) && value.envelope === original.envelope) return { ...original };
      if (typeof value !== 'string') throw new Error('invalid-encrypted-field-type');
      return seal(value, envelopes.get(original));
    }
    if (inAuth && credentialKeys.has(field) && typeof value === 'string') return seal(value, fallbackEnvelope);
    if (Array.isArray(value)) return value.map((item, index) => walk(item, original && original[index], inAuth));
    if (value && typeof value === 'object') {
      const result = {};
      for (const name of Object.keys(value)) result[name] = walk(value[name], original && original[name], inAuth || name === 'auth', name);
      return result;
    }
    return value;
  };
  return walk(json, template);
}
// ===================== [wd-compat] 适配层结束 =====================

function samePath(a, b) {
  return !!a && !!b && path.resolve(a) === path.resolve(b);
}

function isLegacyDataDir(dataDir) {
  return !!LEGACY_DATA_DIR && samePath(dataDir, LEGACY_DATA_DIR);
}

// 登录凭据文件：<扩展数据根>/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info
//   macOS: ~/Library/Application Support/...   Windows: %LOCALAPPDATA%\...   Linux: ~/.local/share/...
// 正常路径已由 profile 给出；此处的兜底仅在 profile 未提供 authFile 时使用。
const ACTIVE_PROFILE = getProfile();
// 空字符串/纯空白的 WBSWITCH_AUTH_FILE 视为「未设置」：历史上把它当成显式路径会得到
// AUTH_FILE=''，daemon 里 currentAccount() 直接返回空、所有账号范围任务被隐藏，
// 排查时却只看到「登录信息文件: (未唯一确认)」。显式路径首尾空白也一并去掉。
const EXPLICIT_AUTH_FILE = String(process.env.WBSWITCH_AUTH_FILE == null ? '' : process.env.WBSWITCH_AUTH_FILE).trim();
const AUTH_FILE = EXPLICIT_AUTH_FILE
  ? EXPLICIT_AUTH_FILE
  : (ACTIVE_PROFILE.authFile === null ? null : (ACTIVE_PROFILE.authFile || path.join(
      plat.extensionAuth,
      'workbuddy-desktop.info'
    )));

const LOGOUT_MARKER = `${AUTH_FILE}.logged-out`;
const DYNAMIC_AUTH_DISCOVERY = ACTIVE_PROFILE.kind !== 'codebuddy' && !EXPLICIT_AUTH_FILE && !!ACTIVE_PROFILE.authFile && !!ACTIVE_PROFILE.capabilities.accounts;

// WorkBuddy 5.13 在宿主升级时把登录文件从 CodeBuddyExtension 迁到 <数据根>/auth/。
// AUTH_FILE 是 daemon 启动时解析的常量：如果客户端在 daemon 运行期间完成迁移，
// 继续读写旧位置会出现「切换显示成功、宿主账号没变」。这里在每次解析/切换前
// 重新探测迁移标记，把新位置作为当前登录位；旧目录仍保留用于读取历史备份。
function resolveAuthFileNow() {
  if (EXPLICIT_AUTH_FILE || ACTIVE_PROFILE.kind !== 'workbuddy' || !ACTIVE_PROFILE.dataRoot || !AUTH_FILE) return AUTH_FILE;
  try {
    const next = resolveWorkBuddyAuthFile(ACTIVE_PROFILE.dataRoot, AUTH_FILE);
    if (next && next !== AUTH_FILE && (fs.existsSync(next) || fs.existsSync(next + '.migrated'))) return next;
  } catch (_) { /* 路径不可读时保持启动时的解析结果 */ }
  return AUTH_FILE;
}

function sameDirectory(a, b) {
  return !!a && !!b && path.resolve(a) === path.resolve(b);
}

/** 当前登录位所在目录 + 旧版历史备份目录（迁移后两者都需要扫描）。 */
function authSearchDirs() {
  const dirs = [];
  for (const dir of [authDir(resolveAuthFileNow()), authDir(AUTH_FILE)]) {
    if (dir && !dirs.some((item) => sameDirectory(item, dir))) dirs.push(dir);
  }
  return dirs;
}

function authDir(file = resolveAuthFileNow()) {
  return file ? path.dirname(path.resolve(file)) : null;
}

/** 官方宿主写入的 <登录文件>.logged-out 是否仍然生效（未被更新的一轮登录覆盖）。
 *  标记比登录文件新（或文件已不存在）才代表当前处于主动退出；用户随后重新登录写入了
 *  更新的登录文件时，残留标记不再屏蔽宿主正在使用的新会话。 */
function isLogoutMarkerActive(file) {
  if (!file) return false;
  try {
    const marker = `${file}.logged-out`;
    if (!fs.existsSync(marker)) return false;
    if (!fs.existsSync(file)) return true;
    return fs.statSync(marker).mtimeMs >= fs.statSync(file).mtimeMs;
  } catch (_) {
    return false;
  }
}

/** 当前登录位的扫描目录：已迁移到 5.13 <数据根>/auth/ 后，旧目录只剩历史存档，
 *  不能再把旧目录里的残留 .info 当作「当前已登录」。 */
function currentAuthScanDirs() {
  const canonicalFile = resolveAuthFileNow();
  const migrated = !!(canonicalFile && AUTH_FILE && !samePath(canonicalFile, AUTH_FILE));
  return migrated ? [authDir(canonicalFile)] : authSearchDirs();
}

function safeAuthFileName(name) {
  const value = String(name || '');
  return value.length > 0 && value.length <= 255 && path.basename(value) === value &&
    !value.includes('\0') && !value.endsWith('.tmp') && /\.info$/i.test(value);
}

function normalizeAuthDomain(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    return url.origin.toLowerCase().replace(/\/$/, '');
  } catch (_) {
    return '';
  }
}

function tokenIssuerOrigin(accessToken) {
  try {
    const part = String(accessToken || '').split('.')[1];
    if (!part) return '';
    const padded = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    return normalizeAuthDomain(payload.iss);
  } catch (_) {
    return '';
  }
}

function profileHostAuthHosts(profile = ACTIVE_PROFILE) {
  const explicit = profile && Array.isArray(profile.hostAuthHosts) ? profile.hostAuthHosts : [];
  const values = explicit.length ? explicit : [profile && profile.authApiHost, profile && profile.apiHost];
  const hosts = [];
  for (const value of values) {
    const host = authOriginHost(value);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

function allowedAuthOrigins(profile = ACTIVE_PROFILE) {
  const origins = new Set();
  const explicitHosts = Array.isArray(profile.hostAuthHosts) && profile.hostAuthHosts.length
    ? profileHostAuthHosts(profile)
    : [];
  if (explicitHosts.length) {
    for (const host of explicitHosts) origins.add(`https://${host}`);
    return origins;
  }
  const profileOrigin = normalizeAuthDomain(profile.apiHost);
  if (profileOrigin) origins.add(profileOrigin);
  if (profile.region === 'cn') {
    origins.add('https://www.workbuddy.cn');
    origins.add('https://www.codebuddy.cn');
    // 国内版新版 Keycloak issuer；保留旧域名以兼容已有账号备份。
    origins.add('https://copilot.tencent.com');
  } else if (profile.region === 'intl') {
    origins.add('https://www.workbuddy.ai');
    origins.add('https://www.codebuddy.ai');
  }
  return origins;
}

// 官方不同版本写进 auth.domain 的域名并不统一（www./不带 www/子域/区域域名），
// 精确 origin 相等会把同一客户端的登录文件判成「外来文件」。这里按当前产品声明的
// 登录域根做后缀匹配：只接受该产品自己的根域及其子域，跨产品与跨区域一律拒绝。
const AUTH_ORIGIN_REGION_DOMAINS = {
  cn: ['workbuddy.cn', 'codebuddy.cn', 'copilot.tencent.com'],
  intl: ['workbuddy.ai', 'codebuddy.ai'],
};

function authOriginHost(origin) {
  const normalized = normalizeAuthDomain(origin);
  if (!normalized) return '';
  try { return new URL(normalized).hostname.toLowerCase().replace(/\.$/, ''); } catch (_) { return ''; }
}

function authOriginSuffixDomains(profile = ACTIVE_PROFILE) {
  if (profile && Array.isArray(profile.hostAuthHosts) && profile.hostAuthHosts.length) {
    const roots = [];
    for (const host of profileHostAuthHosts(profile)) {
      const bare = host.replace(/^www\./, '');
      if (bare && !roots.includes(bare)) roots.push(bare);
    }
    return roots;
  }
  return AUTH_ORIGIN_REGION_DOMAINS[profile.region === 'intl' ? 'intl' : 'cn'];
}

function isAllowedAuthOrigin(origin, profile = ACTIVE_PROFILE) {
  const host = authOriginHost(origin);
  if (!host) return false;
  const allowedHosts = new Set([...allowedAuthOrigins(profile)].map(authOriginHost).filter(Boolean));
  if (allowedHosts.has(host)) return true;
  // www 前缀在官方域名里可省略/互换，统一按裸域比较。
  const bare = host.replace(/^www\./, '');
  if (allowedHosts.has(bare)) return true;
  for (const base of authOriginSuffixDomains(profile)) {
    if (bare === base || bare.endsWith(`.${base}`)) return true;
  }
  return false;
}

/** 明确属于「另一个区域」的域名（CN 读到 .ai / 国际版读到 .cn）：跨区文件一律不认。 */
function isOtherRegionAuthOrigin(origin, profile = ACTIVE_PROFILE) {
  const host = authOriginHost(origin);
  if (!host) return false;
  const bare = host.replace(/^www\./, '');
  const others = AUTH_ORIGIN_REGION_DOMAINS[profile.region === 'intl' ? 'cn' : 'intl'];
  return others.some((base) => bare === base || bare.endsWith(`.${base}`));
}

function isCanonicalAuthFile(file) {
  return !!(file && samePath(file, resolveAuthFileNow()));
}

function tokenLooksExpired(token, auth) {
  const now = Date.now();
  const rawExpiry = Number(auth && (auth.expiresAt || auth.expires_at || auth.expiresAtMs));
  if (Number.isFinite(rawExpiry) && rawExpiry > 0) {
    const ms = rawExpiry < 1e12 ? rawExpiry * 1000 : rawExpiry;
    if (ms <= now) return true;
  }
  const part = String(token || '').split('.')[1];
  if (!part) return false;
  try {
    const padded = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    return Number.isFinite(Number(payload.exp)) && Number(payload.exp) * 1000 <= now;
  } catch (_) {
    return false;
  }
}

function wdCompatPlaintextToken(candidate, uid) {
  const json = candidate && typeof candidate === 'object' ? candidate : null;
  if (!json) return null;
  const acct = json.account && typeof json.account === 'object' ? json.account : null;
  if (!acct || accountIdentity(acct) !== uid) return null;
  const auth = json.auth && typeof json.auth === 'object' ? json.auth : {};
  const token = auth.accessToken ?? auth.access_token ?? auth.token;
  if (typeof token !== 'string' || token.length < 20 || isWbEncryptedEnvelope(token)) return null;
  if (tokenLooksExpired(token, auth)) return null;
  return { token, authDomain: normalizeAuthDomain(auth.domain || auth.issuer || ''), file: candidate.file };
}

/**
 * 取钥失败时的只读降级：从 WBSWITCH_AUTH_FILE、当前/旧 auth 目录、新版
 * <数据根>/auth、以及本产品 accounts/ 备份里寻找同一 uid 的明文 token。
 * 只在 token 未过期且 uid 完全一致时使用；不会把明文写回任何文件。
 */
function wdCompatPlaintextCredentialFallback(uid, options = {}) {
  const accountUid = String(uid || '').trim();
  if (!accountUid) return null;
  const files = [];
  const add = (file) => {
    if (!file) return;
    const resolved = path.resolve(file);
    if (!files.includes(resolved)) files.push(resolved);
  };
  add(options.file);
  add(EXPLICIT_AUTH_FILE);
  add(AUTH_FILE);
  const explicitFiles = Array.isArray(options.files) ? options.files : null;
  if (explicitFiles) {
    explicitFiles.forEach(add);
  } else {
    for (const dir of authSearchDirs()) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch (_) { continue; }
      for (const name of names.filter(safeAuthFileName).slice(0, 80)) add(path.join(dir, name));
    }
    try {
      const dataRoot = ACTIVE_PROFILE.dataRoot;
      if (dataRoot) {
        const authRoot = path.join(dataRoot, 'auth');
        for (const name of fs.readdirSync(authRoot).filter(safeAuthFileName).slice(0, 80)) add(path.join(authRoot, name));
      }
    } catch (_) {}
    try {
      const accounts = path.join(defaultDataDir(), 'accounts');
      add(path.join(accounts, `${accountUid}.info`));
      for (const name of fs.readdirSync(accounts).filter(safeAuthFileName).slice(0, 80)) add(path.join(accounts, name));
    } catch (_) {}
  }
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      const candidate = wdCompatPlaintextToken({ ...JSON.parse(fs.readFileSync(file, 'utf8')), file }, accountUid);
      if (candidate) return candidate;
    } catch (_) { /* 单份文件损坏不影响其他来源 */ }
  }
  return null;
}

function authRecordFromJson(file, json, { strict = DYNAMIC_AUTH_DISCOVERY, canonical = undefined } = {}) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const acct = json.account || (Array.isArray(json.accounts) && json.accounts[0]) || null;
  if (!acct || !acct.uid) return null;
  const auth = json.auth && typeof json.auth === 'object' ? json.auth : {};
  const rawToken = auth.accessToken ?? auth.access_token ?? auth.token;
  // [wd-compat] 信封对象不能 String()——避免 "[object Object]" 污染 issuer 校验
  let accessToken = wdCompatAuthToken(auth);
  const encryptedToken = isWbEncryptedEnvelope(rawToken);
  const authDomain = normalizeAuthDomain(auth.domain || auth.issuer || '');
  // 取钥失败时 token 仍是信封：只读降级到同 uid 的明文备份（auth/、accounts/、
  // WBSWITCH_AUTH_FILE），避免 currentAccount 直接变空、authFile 丢失。
  // 只在确实发生过取钥失败/密钥不匹配时扫描，正常解密路径不额外读目录。
  const fallback = !accessToken && (WD_COMPAT.keyFailAt > 0 || WD_COMPAT.keyMismatchAt > 0)
    ? wdCompatPlaintextCredentialFallback(acct.uid, { file })
    : null;
  if (fallback) accessToken = fallback.token;
  const authIssuer = tokenIssuerOrigin(accessToken);
  let credentialVerified = !!accessToken;
  let degradedReason = '';
  if (strict) {
    if (!wdCompatHasAuthCredential(auth)) return null;
    // issuer 只有在 token 可解密时才拿得到；它和明文 domain 一样属于「来源证据」，
    // 判断跨区域时必须两边都看，否则「domain 进了信封 + token 属另一区」会被误降级。
    if (isOtherRegionAuthOrigin(authDomain) || isOtherRegionAuthOrigin(authIssuer)) return null;
    const originOk = [authDomain, authIssuer].some((origin) => isAllowedAuthOrigin(origin));
    if (!originOk) {
      // 剩下两种可能：domain 也进了加密信封（取钥失败），或官方换了新域名而本版本
      // 还不认识。此时不能把官方固定登录文件一起丢掉：那一丢就等于当前账号未知，
      // 面板里所有带账号范围的任务会集体消失、定时器也不再调度。固定文件本身属于
      // 当前 profile，允许降级为「账号已确认、凭据不可用」，并让上层显式提示。
      const canonicalFile = canonical === undefined ? isCanonicalAuthFile(file) : canonical === true;
      if (!canonicalFile) return null;
      credentialVerified = false;
      degradedReason = authDomain ? 'origin-unrecognized' : 'token-undecryptable';
    } else if (!accessToken) {
      // domain 是明文、token 仍在信封里（5.6–5.11 常见）：来源可确认，但凭据用不了。
      // 这种情况必须标成 degraded，否则 /api/status 会给出「degraded:false 且
      // tokenUsable:false」的自相矛盾诊断，面板也不会提示「登录后恢复」。
      credentialVerified = false;
      degradedReason = 'token-undecryptable';
    }
  }
  return {
    uid: String(acct.uid),
    nickname: wdCompatText(acct.nickname),
    uin: typeof acct.uin === 'string' || typeof acct.uin === 'number' ? acct.uin : '',
    phone: wdCompatText(acct.phoneNumber),
    type: typeof acct.type === 'string' ? acct.type : '',
    enterpriseId: String(acct.enterpriseId || '').trim(),
    accountId: accountIdentity(acct),
    raw: json,
    file,
    authFileName: file ? path.basename(file) : '',
    authDomain,
    authIssuer,
    tokenEncrypted: encryptedToken,
    tokenUsable: !!accessToken,
    credentialSource: fallback ? 'fallback' : (accessToken ? 'current' : ''),
    fallbackAuthFile: fallback ? path.basename(fallback.file) : '',
    credentialVerified,
    degradedReason,
    lastLogin: acct.lastLogin === true,
    lastRefreshTime: Number(auth.lastRefreshTime) || 0,
  };
}

function parseAuthFile(file, options = {}) {
  if (!file || !fs.existsSync(file)) return null;
  // 官方已主动退出（.logged-out 生效）：残留登录文件不代表当前已登录，任何入口都不得
  // 再把它解析成当前账号/可用备份来源，否则假退出后旧账号会被当幽灵账号继续备份/迁移。
  if (isLogoutMarkerActive(file)) return null;
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    // [wd-compat] 5.6+ 字段信封读取端解密；options.keyProvider 只在诊断/测试里注入。
    wdCompatDecryptAuthJson(json, options);
    return authRecordFromJson(file, json, options);
  } catch (_) {
    return null;
  }
}

function parseAuthJson(json, options = {}) {
  json = wdCompatDecryptAuthJson(json, options); // [wd-compat]
  return authRecordFromJson(null, json, { ...options, canonical: false });
}

/**
 * Normalize a user-supplied account JSON without destroying encrypted fields.
 * Validation runs on a deep clone because parseAuthJson may decrypt in place.
 */
function normalizeAccountImportJson(candidate) {
  const source = candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate : null;
  if (!source) return null;
  const acct = source.account && typeof source.account === 'object' ? source.account : source;
  const auth = source.auth && typeof source.auth === 'object' ? source.auth : null;
  const uid = String(acct && acct.uid || '').trim();
  const rawToken = auth && (auth.accessToken ?? auth.access_token ?? auth.token);
  const accessToken = typeof rawToken === 'string' ? rawToken.trim() : rawToken;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return null;
  if (!(typeof accessToken === 'string' ? accessToken : isWbEncryptedEnvelope(accessToken))) return null;
  const normalized = {
    account: { ...acct, uid },
    auth: { ...auth, accessToken },
  };
  let authRecord;
  try {
    authRecord = parseAuthJson(JSON.parse(JSON.stringify(normalized)));
  } catch (_) {
    return null;
  }
  return authRecord && authRecord.uid === uid ? { uid, normalized, authRecord } : null;
}

function listAuthRecords() {
  if (!AUTH_FILE) return [];
  if (!DYNAMIC_AUTH_DISCOVERY) {
    const file = resolveAuthFileNow();
    // 官方已主动退出的登录位不能继续解析成「当前已登录」。
    const record = file && !isLogoutMarkerActive(file) ? parseAuthFile(file, { strict: false }) : null;
    return record ? [record] : [];
  }
  const records = [];
  const seen = new Set();
  for (const dir of currentAuthScanDirs()) {
    let names;
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of names.filter(safeAuthFileName)) {
      const file = path.join(dir, name);
      // 有效退出标记说明宿主当前未登录：残留旧文件不是当前会话。
      if (isLogoutMarkerActive(file)) continue;
      const key = path.resolve(file);
      if (seen.has(key)) continue;
      seen.add(key);
      const record = parseAuthFile(file);
      if (record) records.push(record);
    }
  }
  return records;
}

/**
 * 从「已解析的记录列表」里挑出当前登录文件（纯函数，便于用合成记录锁定判定顺序）。
 * reason 取值：unique / canonical / canonical-degraded / last-login / conflict / no-records。
 * degraded 表示账号已确认但凭据（token）不可用——上层必须显式提示，不能当成未登录。
 */
function resolveAuthRecords(records, canonicalFile = resolveAuthFileNow()) {
  const list = Array.isArray(records) ? records.filter(Boolean) : [];
  if (!list.length) return { file: null, record: null, ambiguous: false, reason: 'no-records', degraded: false, recordCount: 0 };
  const count = list.length;
  if (count === 1) {
    return { file: list[0].file, record: list[0], ambiguous: false, reason: 'unique', degraded: !!list[0].degradedReason, recordCount: count };
  }
  // 官方固定文件（workbuddy-desktop.info / workbuddy-desktop-ai.info）是官方实际读取的
  // 当前登录文件：多份历史备份可能都残留 lastLogin 标记，只有固定文件是可信的「当前」。
  // 固定文件有效时优先采用，避免被历史标记拖入 ambiguous 而拒绝切换/备份。
  const canonical = canonicalFile
    ? list.find((record) => record.file && path.resolve(record.file) === path.resolve(canonicalFile))
    : null;
  if (canonical) {
    return {
      file: canonical.file,
      record: canonical,
      ambiguous: false,
      reason: canonical.degradedReason ? 'canonical-degraded' : 'canonical',
      degraded: !!canonical.degradedReason,
      recordCount: count,
    };
  }
  const marked = list.filter((record) => record.lastLogin);
  if (marked.length === 1) {
    return { file: marked[0].file, record: marked[0], ambiguous: false, reason: 'last-login', degraded: !!marked[0].degradedReason, recordCount: count };
  }
  return { file: null, record: null, ambiguous: true, reason: 'conflict', degraded: false, recordCount: count, records: list };
}

function resolveCurrentAuth() {
  const canonicalFile = resolveAuthFileNow();
  if (!DYNAMIC_AUTH_DISCOVERY) {
    const record = canonicalFile && !isLogoutMarkerActive(canonicalFile)
      ? parseAuthFile(canonicalFile, { strict: false })
      : null;
    // 显式路径 / CodeDaddy 不做 strict 校验，但「账号在、凭据用不了」仍然要如实上报，
    // 否则诊断里会出现 degraded:false + tokenUsable:false 的组合。
    const degraded = !!(record && record.tokenUsable === false);
    return {
      file: canonicalFile,
      record,
      ambiguous: false,
      reason: canonicalFile ? 'explicit' : 'unconfigured',
      degraded,
      degradedReason: degraded ? 'token-undecryptable' : '',
      recordCount: canonicalFile ? 1 : 0,
    };
  }
  return resolveAuthRecords(listAuthRecords(), canonicalFile);
}

/** /api/status 与启动日志共用的登录解析摘要；不含任何令牌内容。 */
function authResolutionSummary() {
  const resolution = resolveCurrentAuth();
  const record = resolution.record || null;
  const records = Array.isArray(resolution.records) ? resolution.records : (record ? [record] : []);
  const encryptedRecords = records.filter((item) => item.tokenEncrypted && !item.tokenUsable).length;
  const fallbackRecords = records.filter((item) => item.credentialSource === 'fallback').length;
  let authFileCount = records.length;
  if (!authFileCount && (resolution.reason === 'conflict' || resolution.reason === 'no-records')) {
    for (const dir of authSearchDirs()) {
      try { authFileCount += fs.readdirSync(dir).filter(safeAuthFileName).length; } catch (_) {}
    }
  }
  return {
    file: resolution.file || null,
    fileName: resolution.file ? path.basename(resolution.file) : '',
    ambiguous: !!resolution.ambiguous,
    degraded: !!resolution.degraded,
    degradedReason: (record && record.degradedReason) || resolution.degradedReason || '',
    reason: resolution.reason || '',
    uid: record ? String(record.accountId || record.uid || '') : '',
    rawUid: record ? String(record.uid || '') : '',
    tokenUsable: !!(record && record.tokenUsable),
    recordCount: Number(resolution.recordCount) || 0,
    authFileCount,
    encryptedRecordCount: encryptedRecords,
    fallbackRecordCount: fallbackRecords,
    key: wdCompatKeyState(),
  };
}

function currentAuthFile() {
  return resolveCurrentAuth().file;
}

function resolveLogoutAuth() {
  const resolution = resolveCurrentAuth();
  if (resolution.file || resolution.ambiguous || !DYNAMIC_AUTH_DISCOVERY) return resolution;
  // 假退出已删掉登录文件，扫码取消后可以再次打开登录页。仅在没有未标记退出的 info 文件时
  // 使用官方固定路径；未知/损坏文件仍拒绝猜测。
  try {
    const hasActiveFile = currentAuthScanDirs().some((dir) => {
      try {
        return fs.readdirSync(dir).some((name) => {
          if (!safeAuthFileName(name)) return false;
          return !isLogoutMarkerActive(path.join(dir, name));
        });
      } catch (_) {
        return false;
      }
    });
    if (!hasActiveFile) {
      // 未登录回归的落点必须是当前最新登录位（5.13 迁移后的 <数据根>/auth/），
      // 用启动常量会把假退出的删除/退出标记写到旧目录，宿主重新打开后仍读到旧文件。
      return { file: resolveAuthFileNow() || AUTH_FILE, record: null, ambiguous: false };
    }
  } catch (_) { /* 不把权限或路径错误当成未登录 */ }
  return resolution;
}

function defaultDataDir() {
  // 旧版 launchd 可能把 WBSWITCH_DATA_DIR 设成 HelloBuddy；新版本始终落到 WorkDaddy，
  // 避免旧服务被新 daemon 拉起后继续写入旧目录。
  const configured = process.env.WBSWITCH_DATA_DIR;
  return configured && !isLegacyDataDir(configured) ? configured : profileDataDir(ACTIVE_PROFILE);
}

function accountsDir(dataDir) {
  return path.join(dataDir, 'accounts');
}
function metaFile(dataDir) {
  return path.join(dataDir, 'meta.json');
}


function checkinDisplayValue(record, today) {
  if (!record || !today || record.date !== today || !record.ok || record.inactive) return null;
  return { ok: true, already: !!record.already, code: record.code, message: record.message };
}


function metaIntegrityError(file, error, detail) {
  const wrapped = new Error(
    detail + ' ' + file + ' 请先备份并修复或恢复该文件 WorkDaddy 已停止本次操作 未覆盖原文件'
  );
  wrapped.code = error && error.code ? error.code : 'EINVALIDMETA';
  wrapped.path = file;
  wrapped.metaPath = file;
  wrapped.cause = error;
  return wrapped;
}

function readMeta(dataDir) {
  const file = metaFile(dataDir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // 只有文件不存在才代表首次运行；权限、I/O 等错误必须显式失败，不能伪装成空配置。
    if (error && error.code === 'ENOENT') return { accounts: {} };
    throw metaIntegrityError(file, error, '无法读取元数据');
  }
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch (error) {
    throw metaIntegrityError(file, error, '元数据 JSON 损坏');
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw metaIntegrityError(file, null, '元数据 JSON 顶层必须是对象');
  }
  if (!meta.accounts || typeof meta.accounts !== 'object' || Array.isArray(meta.accounts)) meta.accounts = {};
  return meta;
}

// meta.json 是整个应用的中枢配置。断电后若主文件损坏但备份目录里还有一份
// 可解析的 meta，启动时自动把它恢复回来，避免用户卡在「元数据损坏」走不动。
// 损坏的原文件先原样留存为 .corrupt-<时间戳>，不覆盖任何证据。
function metaLastGoodFile(dataDir) {
  return path.join(dataDir, 'meta.json.last-good');
}

// 区分「不存在 / 读不了（权限、I/O）/ 能读但内容损坏 / 有效」：只有内容损坏
// 才允许用备份恢复覆盖，权限或 I/O 错误必须原样保留文件并如实返回原因。
function inspectMetaCandidate(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { exists: false, readable: false, valid: false, mtimeMs: 0, errorCode: '' };
    }
    return { exists: true, readable: false, valid: false, mtimeMs: 0, errorCode: (error && error.code) || 'EIO' };
  }
  const mtimeMs = Number(stat && stat.mtimeMs) || 0;
  if (!stat || !stat.isFile()) {
    return { exists: true, readable: false, valid: false, mtimeMs, errorCode: 'EINVAL' };
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { exists: true, readable: false, valid: false, mtimeMs, errorCode: (error && error.code) || 'EIO' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return { exists: true, readable: true, valid: false, mtimeMs, errorCode: '' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, readable: true, valid: false, mtimeMs, errorCode: '' };
  }
  if (!parsed.accounts || typeof parsed.accounts !== 'object' || Array.isArray(parsed.accounts)) {
    return { exists: true, readable: true, valid: false, mtimeMs, errorCode: '' };
  }
  return { exists: true, readable: true, valid: true, raw, meta: parsed, mtimeMs, errorCode: '' };
}

function recoverCorruptMetaFromBackup(dataDir) {
  const mf = metaFile(dataDir);
  const current = inspectMetaCandidate(mf);
  if (!current.exists) return { recovered: false, reason: 'missing' };
  if (!current.readable) return { recovered: false, reason: 'unreadable', code: current.errorCode || '' };
  if (current.valid) return { recovered: false, reason: 'valid' };
  // 候选按 mtime 取最新；同样新时保持原有优先级（共享池备份在后备 last-good 之前）。
  const candidates = [
    path.join(dataDir, 'shared-pool-backup', 'meta.json'),
    metaLastGoodFile(dataDir),
  ];
  const validCandidates = [];
  candidates.forEach((file, index) => {
    const info = inspectMetaCandidate(file);
    if (info.valid) validCandidates.push({ file, index, raw: info.raw, mtimeMs: info.mtimeMs });
  });
  validCandidates.sort((left, right) => (right.mtimeMs - left.mtimeMs) || (left.index - right.index));
  const chosen = validCandidates[0];
  if (!chosen) return { recovered: false, reason: 'no-valid-backup' };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  const corruptCopy = mf + '.corrupt-' + stamp;
  try { fs.copyFileSync(mf, corruptCopy); } catch (_) {}
  replaceFileWithRetry(mf, chosen.raw, 0o600);
  try { fs.chmodSync(mf, 0o600); } catch (_) {}
  try {
    const lastGood = metaLastGoodFile(dataDir);
    if (path.resolve(chosen.file) !== path.resolve(lastGood)) {
      fs.copyFileSync(mf, lastGood);
      try { fs.chmodSync(lastGood, 0o600); } catch (_) {}
    }
  } catch (_) {}
  invalidateAutoCopyConfigCache(dataDir);
  return { recovered: true, from: chosen.file, corruptCopy };
}

// autoCopy 配置的指纹缓存挂在 writeMeta 之后失效：mtime+size 在粗粒度文件系统
// （exFAT/SMB 常见 10ms~2s）上可能两次写完全相同，缓存会一直返回旧值。
// 用钩子而不是直接引用缓存变量，避免 writeMeta 依赖后面才声明的 const。
let invalidateAutoCopyConfigCacheHook = null;

function writeMeta(dataDir, meta, options) {
  // 即使调用方绕过 readMeta，也不能用新内容静默覆盖损坏或不可读的元数据。
  // 同一同步调用栈内刚 readMeta 成功并持有解析结果的读改写路径（如
  // mutateAutoCopyConfig）可传 { verified: true } 跳过二次解析；其余直接写入
  // 必须继续校验，损坏或不可读时抛错且不覆盖原文件。
  const verified = !!(options && options.verified === true);
  if (!verified) readMeta(dataDir);
  ensureDirs(dataDir);
  const mf = metaFile(dataDir);
  // 必须先 fsync 临时文件再 rename：否则断电/崩溃后 NTFS 可能留下
  // 「文件名已就位、内容全是 NUL」的 meta.json，整个应用随之瘫痪。
  replaceFileWithRetry(mf, JSON.stringify(meta, null, 2), 0o600);
  try { fs.chmodSync(mf, 0o600); } catch (_) {}
  // 每次成功写入后刷新 last-good：下一次主文件损坏时能回到最近一份有效配置。
  // 用 copy 而不是再走一次 rename，保持一次写盘只替换 meta.json 一次。
  try {
    const lastGood = metaLastGoodFile(dataDir);
    fs.copyFileSync(mf, lastGood);
    try { fs.chmodSync(lastGood, 0o600); } catch (_) {}
  } catch (_) {}
  // rename 成功之后才失效：写失败时磁盘仍是旧值，缓存也该保持旧值。
  if (invalidateAutoCopyConfigCacheHook) invalidateAutoCopyConfigCacheHook(dataDir);
}

// ===== 共享会话池设置 =====
// 池模式下所有账号共用同一批物理会话，切换账号只转移 user_id。设置保存在
// meta.sharedSessionPool；关闭开关不改动任何会话数据，只停止后续归属转移。
function normalizeSharedSessionPool(raw) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const deduped = value.deduped && typeof value.deduped === 'object' && !Array.isArray(value.deduped) ? value.deduped : {};
  const count = (item) => {
    const number = Number(item);
    return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
  };
  return {
    enabled: value.enabled === true,
    enabledAt: count(value.enabledAt) || null,
    disabledAt: count(value.disabledAt) || null,
    backupDir: typeof value.backupDir === 'string' ? value.backupDir : '',
    autoCopyAllDisabled: value.autoCopyAllDisabled === true,
    deduped: {
      removed: count(deduped.removed),
      kept: count(deduped.kept),
      branches: count(deduped.branches),
      freedBytes: count(deduped.freedBytes),
      at: count(deduped.at) || null,
    },
  };
}

function readSharedSessionPool(dataDir) {
  const meta = readMeta(dataDir);
  return normalizeSharedSessionPool(meta.sharedSessionPool);
}

function writeSharedSessionPool(dataDir, patch, options = {}) {
  const meta = readMeta(dataDir);
  const current = normalizeSharedSessionPool(meta.sharedSessionPool);
  const next = normalizeSharedSessionPool(Object.assign({}, current, patch || {}));
  meta.sharedSessionPool = next;
  // 池开关与「关掉全量镜像」必须一次写盘：分两次写，崩在中间会得到
  // 共享池未开启 + 同步档位已关，既不是旧值也不是新值，用户再点一次开启
  // 就会在错误假设上重跑一遍备份与去重。
  const autoCopy = options.autoCopy;
  if (autoCopy && (autoCopy.mode !== undefined || autoCopy.allSessions !== undefined)) {
    if (autoCopy.mode !== undefined && autoCopy.mode !== 'off' && autoCopy.mode !== 'session') {
      throw new Error('无效的同步模式');
    }
    const config = ensureAutoCopyMeta(meta);
    if (autoCopy.mode !== undefined) {
      config.mode = autoCopy.mode;
      config.modeChosen = true;
    }
    if (autoCopy.allSessions !== undefined) config.allSessions = autoCopy.allSessions === true;
  }
  // 开池时把「连接」一次清干净：池模式下所有账号共用一份，逐会话名单、工作区
  // 目标、默认名单与显式断开标记都没有意义；留着会在关池后突然按旧名单复制。
  // 所有 lineage 一并回到「已连接」，池里的语义就是全部会话连到全部账号，
  // 不能留下几条 enabled:false 让图上看成「这条还没连」。与开关同一份 meta、
  // 同一次写盘，崩在中间也不会留下「池开了、连接还在」。
  if (options.resetConnections === true) {
    const config = ensureAutoCopyMeta(meta);
    config.targets.default = null;
    config.targets.workspaces = {};
    config.targets.sessions = {};
    for (const lineage of Object.values(config.sessions)) {
      if (!lineage || typeof lineage !== 'object') continue;
      delete lineage.userDisabled;
      lineage.enabled = true;
    }
  }
  writeMeta(dataDir, meta);
  return next;
}

/** 使用稳定路径键，不要求路径当前存在（空间可能已被移动或卸载）。 */
function canonicalWorkspace(cwd) {
  let value = String(cwd || '').trim();
  if (!value) return '';
  value = value.replace(/\\/g, '/');
  value = path.posix.normalize(value);
  if (value === '.') return '';
  if (value.length > 1) value = value.replace(/\/+$/, '');
  // Windows filesystem matching is case-insensitive, but this key is also
  // displayed to users and must retain WorkBuddy's original path spelling.
  return value;
}

// 匹配键统一小写：Windows 下 D:\Proj 与 d:\proj 是同一目录；写盘仍保留原拼写。
function workspaceMatchKey(cwd) {
  return canonicalWorkspace(cwd).toLowerCase();
}

// 动态对象键（会话 id/lineage/工作区键）禁止原型链保留名，避免写入时污染原型。
function isUnsafeObjectKey(value) {
  const key = String(value == null ? '' : value);
  return key === '__proto__' || key === 'prototype' || key === 'constructor';
}

function hasOwnKey(object, key) {
  return !!object && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key);
}

// 在已有工作区键里按大小写不敏感查找实际存储拼写，查找/更新/删除共用同一口径。
function findWorkspaceEntryKey(workspaces, workspace) {
  if (!workspaces || typeof workspaces !== 'object' || Array.isArray(workspaces)) return '';
  const canonical = canonicalWorkspace(workspace);
  if (!canonical || isUnsafeObjectKey(canonical)) return '';
  if (hasOwnKey(workspaces, canonical)) return canonical;
  const matchKey = canonical.toLowerCase();
  for (const key of Object.keys(workspaces)) {
    if (isUnsafeObjectKey(key)) continue;
    if (canonicalWorkspace(key).toLowerCase() === matchKey) return key;
  }
  return '';
}

// 官方 WorkBuddy 的「空间」（spaces 表）是会话分组的唯一来源：name 是侧边栏
// 显示名，create_folder_path / space_folders 只是实际目录，不能拿来当分组标题。
// 这里把空间表整理成「按 id 取元数据 + 按目录反查 id」的索引，供会话列表使用；
// 旧版本或 CodeDaddy 没有 spaces 表时返回空索引，调用方退回按 cwd 分组。
// 目录键用 canonicalWorkspace 归一（D:\x 与 D:/x 是同一个空间），Windows 大小写
// 不敏感，所以查找键统一小写；name 保留原始拼写用于显示。
function spacePathKey(value) {
  return canonicalWorkspace(value).toLowerCase();
}

function emptySpaceIndex() {
  return { supported: false, byId: Object.create(null), byPath: new Map() };
}

function buildSpaceIndex(spaces, folders) {
  const byId = Object.create(null);
  const byPath = new Map();
  // 空间没有会话时也要能显示（用户要求「空分组也列出」），所以要保留一个可读的
  // 实际目录用于悬停提示。优先级：空间自身目录 → 关联目录(space_folders) → 官方
  // 管理目录，最后这个只是兜底，不能当主标题。
  const createPathById = Object.create(null);
  // 同一台机器上多个账号的工作目录可能完全相同（共享项目），同名目录在不同账号
  // 下可能是不同的空间。路径映射按 uid 分域，另保留一份无 uid 的全局映射给没有
  // user_id 的历史行兜底。
  const addPath = (value, id, uid) => {
    const key = spacePathKey(value);
    if (!key) return;
    const scoped = uid + '::' + key;
    if (!byPath.has(scoped)) byPath.set(scoped, id);
    if (!byPath.has('::' + key)) byPath.set('::' + key, id);
  };
  (Array.isArray(spaces) ? spaces : []).forEach((space) => {
    const id = String((space && space.id) || '').trim();
    if (!id) return;
    const uid = String((space && space.user_id) || '').trim();
    byId[id] = {
      id,
      uid,
      name: String((space && space.name) || '').trim(),
      order: Number(space && space.sort_order) || 0,
      pinned: Number(space && space.pinned) === 1,
      path: String((space && space.primary_folder_path) || '').trim(),
    };
    createPathById[id] = String((space && space.create_folder_path) || '').trim();
    addPath(space && space.primary_folder_path, id, uid);
    addPath(space && space.create_folder_path, id, uid);
  });
  (Array.isArray(folders) ? folders : []).forEach((folder) => {
    const id = String((folder && folder.space_id) || '').trim();
    if (!byId[id]) return;
    const folderPath = String((folder && folder.path) || '').trim();
    if (!byId[id].path && folderPath) byId[id].path = folderPath;
    addPath(folder && folder.path, id, byId[id].uid);
  });
  Object.keys(byId).forEach((id) => {
    if (!byId[id].path) byId[id].path = createPathById[id] || '';
  });
  return { supported: true, byId, byPath };
}

// 优先用官方会话行上的 space_id；老会话没有这个字段时按 cwd 反查空间目录。
// 反查必须严格按账号分域：本账号没有登记这个目录时不能借用别的账号的空间，
// 否则 B 账号的会话会显示成 A 账号的空间名（多账号共用项目目录时必然踩到）。
// 只有完全没有 user_id 的历史行才允许走全局兜底。
function resolveSessionSpace(row, index) {
  if (!row || !index) return null;
  const direct = String(row.space_id || '').trim();
  // 官方 space_id 是权威归属：即使目录与账号映射不一致也以它为准。
  if (direct && index.byId[direct]) return index.byId[direct];
  if (!index.byPath) return null;
  const key = spacePathKey(row.cwd);
  if (!key) return null;
  const uid = String(row.user_id || '').trim();
  if (uid) {
    const scoped = index.byPath.get(uid + '::' + key);
    const hit = scoped && index.byId[scoped];
    // 映射里可能残留别的账号的空间 id（历史数据 / 迁移），命中后仍要核对归属。
    return hit && (!hit.uid || hit.uid === uid) ? hit : null;
  }
  const fallback = index.byPath.get('::' + key);
  return fallback && index.byId[fallback] ? index.byId[fallback] : null;
}

// 目标账号名单：null 表示全部已登录账号，数组（含空数组）表示明确名单。
// 数组去重、去空串、只留字符串，保证读回来的值与写入时的语义一致。
function normalizeAutoCopyTargetUids(value) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  const list = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const uid = item.trim();
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    list.push(uid);
  }
  return list;
}

// 三档只存两档：pool 由 sharedSessionPoolEnabled 表达，配置里只有 off/session。
function normalizeAutoCopyMode(value) {
  return value === 'session' ? 'session' : 'off';
}

function normalizeAutoCopyTargets(value) {
  const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const workspaces = {};
  const sessions = {};
  const wsSrc = src.workspaces && typeof src.workspaces === 'object' && !Array.isArray(src.workspaces) ? src.workspaces : {};
  for (const rawKey of Object.keys(wsSrc)) {
    const canonical = canonicalWorkspace(rawKey);
    if (!canonical || isUnsafeObjectKey(canonical)) continue;
    const storageKey = findWorkspaceEntryKey(workspaces, canonical) || canonical;
    // null 是显式「全部账号」的哨兵：键还在表示这一层自己定了，不再继承父级。
    // 旧格式没写过 null，只有数组，读到未知值仍按原逻辑丢弃。
    if (wsSrc[rawKey] === null) { workspaces[storageKey] = null; continue; }
    const uids = normalizeAutoCopyTargetUids(wsSrc[rawKey]);
    if (uids) workspaces[storageKey] = uids;
  }
  const sessionSrc = src.sessions && typeof src.sessions === 'object' && !Array.isArray(src.sessions) ? src.sessions : {};
  for (const lineageId of Object.keys(sessionSrc)) {
    const key = String(lineageId || '').trim();
    if (!key || isUnsafeObjectKey(key)) continue;
    if (sessionSrc[lineageId] === null) { sessions[key] = null; continue; }
    const uids = normalizeAutoCopyTargetUids(sessionSrc[lineageId]);
    if (uids) sessions[key] = uids;
  }
  return {
    default: normalizeAutoCopyTargetUids(src.default),
    workspaces,
    sessions,
  };
}

function cloneAutoCopyTargets(value) {
  return normalizeAutoCopyTargets(value);
}

// version 2 的判定只看这四个集合字段；mode/targets 是后补字段，补齐时不升 version，
// 已有规则一律保留，避免为了加字段把用户配置整个重建。
function isCurrentAutoCopyMeta(value) {
  return !!(value && value.version === 2 && value.sessions && value.sessionIndex && value.workspaces && value.copies);
}

// 「是否已有可用规则」只做判定，不改写：v2 的线图与 v1 的 uid 分桶都只看顶层有没有条目，
// 用来给缺失的 modeChosen 补默认值（有规则的老用户不可能还没做过首次选择）。
function hasAutoCopyRules(config) {
  if (!config || typeof config !== 'object') return false;
  if (config.allSessions === true) return true;
  const sessions = config.sessions && typeof config.sessions === 'object' && !Array.isArray(config.sessions) ? config.sessions : null;
  const workspaces = config.workspaces && typeof config.workspaces === 'object' && !Array.isArray(config.workspaces) ? config.workspaces : null;
  return !!(sessions && Object.keys(sessions).length) || !!(workspaces && Object.keys(workspaces).length);
}

function ensureAutoCopyMeta(meta) {
  const current = meta.autoCopy;
  if (isCurrentAutoCopyMeta(current)) {
    if (current.mode !== 'off' && current.mode !== 'session') current.mode = 'off';
    // modeChosen 记录「用户做过首次同步方式选择」，缺省时按「是否已有可用规则」补：
    // 升级前已经配过全量档或名单/工作区规则的老用户显然选过了，补成 false 会让
    // 他们一进会话页就被弹首次进入的卡片。
    if (typeof current.modeChosen !== 'boolean') current.modeChosen = hasAutoCopyRules(current);
    const targets = current.targets && typeof current.targets === 'object' && !Array.isArray(current.targets)
      ? current.targets
      : (current.targets = {});
    if (!Object.prototype.hasOwnProperty.call(targets, 'default') || (targets.default !== null && !Array.isArray(targets.default))) targets.default = null;
    if (!targets.workspaces || typeof targets.workspaces !== 'object' || Array.isArray(targets.workspaces)) targets.workspaces = {};
    if (!targets.sessions || typeof targets.sessions !== 'object' || Array.isArray(targets.sessions)) targets.sessions = {};
    return current;
  }

  // 1.0.15 stored rules under sourceUid. Convert them once to global session lineages
  // and global workspace paths so a migration/copy keeps the same shared identity.
  const legacy = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  const next = { version: 2, allSessions: false, mode: 'off', modeChosen: false, targets: { default: null, workspaces: {}, sessions: {} }, sessions: {}, sessionIndex: {}, workspaces: {}, copies: {} };
  // 重建分支也要保住已写的同步设置，否则重建会把档位与目标账号清掉。
  if (legacy.mode === 'session') next.mode = 'session';
  // 旧格式没有 modeChosen：只要带 legacy 规则就视为选过，否则升级后会再弹一次卡片。
  if (legacy.modeChosen === true || hasAutoCopyRules(legacy)) next.modeChosen = true;
  if (legacy.targets) next.targets = normalizeAutoCopyTargets(legacy.targets);
  // 重建会把所有 lineageId 重新生成，旧 targets.sessions 的键（lineageId）
  // 全部失效；留着只会是一批永远解析不到的孤儿键，直接清空。
  // targets.default 与 targets.workspaces 按账号/路径取值，与 lineage 无关，保留。
  next.targets.sessions = {};
  const legacySessions = legacy.sessions && typeof legacy.sessions === 'object' ? legacy.sessions : {};
  for (const sourceUid of Object.keys(legacySessions)) {
    if (isUnsafeObjectKey(sourceUid)) continue;
    const bucket = legacySessions[sourceUid];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    for (const sessionId of Object.keys(bucket)) {
      if (isUnsafeObjectKey(sessionId)) continue;
      const legacyRule = bucket[sessionId];
      if (legacyRule === false || (legacyRule && typeof legacyRule === 'object' && legacyRule.enabled === false)) continue;
      const lineageId = crypto.randomUUID();
      next.sessions[lineageId] = { enabled: true, members: [{ uid: sourceUid, id: sessionId }], createdAt: Date.now() };
      if (!hasOwnKey(next.sessionIndex, sourceUid)) next.sessionIndex[sourceUid] = {};
      next.sessionIndex[sourceUid][sessionId] = lineageId;
    }
  }
  const legacyWorkspaces = legacy.workspaces && typeof legacy.workspaces === 'object' ? legacy.workspaces : {};
  for (const sourceUid of Object.keys(legacyWorkspaces)) {
    const bucket = legacyWorkspaces[sourceUid];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    for (const cwd of Object.keys(bucket)) {
      if (bucket[cwd] === false) continue;
      const canonical = canonicalWorkspace(cwd);
      if (canonical && !isUnsafeObjectKey(canonical)) next.workspaces[canonical] = String(bucket[cwd] || cwd);
    }
  }
  const legacyCopies = legacy.copies && typeof legacy.copies === 'object' ? legacy.copies : {};
  for (const oldKey of Object.keys(legacyCopies)) {
    try {
      const parts = JSON.parse(oldKey);
      if (!Array.isArray(parts) || parts.length !== 3) continue;
      const lineageId = next.sessionIndex[String(parts[0] || '')] && next.sessionIndex[String(parts[0] || '')][String(parts[2] || '')];
      if (lineageId) next.copies[JSON.stringify([lineageId, String(parts[1] || '')])] = legacyCopies[oldKey];
    } catch (_) {}
  }
  meta.autoCopy = next;
  return next;
}

// Auto-copy rules are read several times per session during a sync batch.
// Memoize on the meta file fingerprint; normal writes go through writeMeta
// (tmp + rename) and actively invalidate this cache. External meta replacements
// (for example shared-pool restore) must call invalidateAutoCopyConfigCache too,
// because coarse filesystems can preserve both mtime and size.
// Callers (including auto-copy planning) must reuse readAutoCopyConfig instead
// of re-reading meta.json; the single mtime/size cache already covers them all.
const autoCopyConfigCache = new Map();
// Cheap process-level counters for diagnosing how often planning reparses
// meta.json. Returns a copy so callers cannot mutate the counters.
const autoCopyConfigStats = { calls: 0, misses: 0 };
function getAutoCopyConfigStats() {
  return { ...autoCopyConfigStats };
}
// 每次写盘后清掉本目录的缓存，不再只靠 mtime+size 指纹。
invalidateAutoCopyConfigCacheHook = (dataDir) => { autoCopyConfigCache.delete(dataDir); };
function invalidateAutoCopyConfigCache(dataDir) {
  if (invalidateAutoCopyConfigCacheHook) invalidateAutoCopyConfigCacheHook(dataDir);
}
function readAutoCopyConfig(dataDir) {
  autoCopyConfigStats.calls++;
  let fingerprint = null;
  try { const stat = fs.statSync(metaFile(dataDir)); fingerprint = stat.mtimeMs + ':' + stat.size; } catch (_) {}
  const cached = autoCopyConfigCache.get(dataDir);
  if (cached && cached.fingerprint === fingerprint) return cached.value;
  autoCopyConfigStats.misses++;
  const meta = readMeta(dataDir);
  // 后补字段（mode/targets/modeChosen）缺失时同样要回写：否则每次读都要在内存里补一遍，
  // 而且缓存指纹不变会一直返回没有补齐的旧值。非法 mode 也会在
  // ensureAutoCopyMeta 里被规范成 off，因此同样算「不干净」，必须回写修正磁盘脏值。
  const wasCurrent = !!(isCurrentAutoCopyMeta(meta.autoCopy) &&
    meta.autoCopy.mode !== undefined && meta.autoCopy.targets !== undefined &&
    meta.autoCopy.modeChosen !== undefined &&
    (meta.autoCopy.mode === 'off' || meta.autoCopy.mode === 'session'));
  const autoCopy = ensureAutoCopyMeta(meta);
  if (!wasCurrent) {
    writeMeta(dataDir, meta, { verified: true });
    try { const stat = fs.statSync(metaFile(dataDir)); fingerprint = stat.mtimeMs + ':' + stat.size; } catch (_) { fingerprint = null; }
  }
  const value = {
    // 同步会话档就是「全量」：选它等于所有已有会话和新会话都同步，逐行只在这之上
    // 断开（userDisabled）或换账号。旧版本曾把这两个字段写成「档位已切、全量未跟」，
    // 那样面板会显示已连接 0 而档位停在同步会话，这里按档位把它读正。
    allSessions: autoCopy.allSessions === true || normalizeAutoCopyMode(autoCopy.mode) === 'session',
    mode: normalizeAutoCopyMode(autoCopy.mode),
    modeChosen: autoCopy.modeChosen === true,
    targets: cloneAutoCopyTargets(autoCopy.targets),
    sessions: autoCopy.sessions,
    sessionIndex: autoCopy.sessionIndex,
    workspaces: autoCopy.workspaces,
    copies: autoCopy.copies,
    // normalizeAutoCopyLineages 据此判断重复项是否变化，命中缓存时无需再读盘。
    duplicates: Array.isArray(autoCopy.duplicates) ? autoCopy.duplicates : [],
  };
  autoCopyConfigCache.set(dataDir, { fingerprint, value });
  return value;
}

function autoCopyRuleKey(lineageId, targetUid) {
  return JSON.stringify([String(lineageId || ''), String(targetUid || '')]);
}

// autoCopy 配置的唯一读改写入口：一次 readMeta、一次 writeMeta。
// 分成两次调用会留下「成员已加、映射未写」的持久态，崩溃后要等下一次同步计划
// 重算才自愈，面板在这期间把这条会话显示成未同步。
// mutator 必须是同步的：writeMeta 没有比较后写入，中间任何 await 之后写盘都会
// 用旧视图覆盖别人刚写进去的内容。
function mutateAutoCopyConfig(dataDir, mutate) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const outcome = mutate(config) || {};
  if (outcome.changed !== false) writeMeta(dataDir, meta, { verified: true });
  return outcome.value;
}

// 复制成功后「挂成员 + 写映射」必须一次落盘。找不到 lineage 时仍然写映射：
// 与原来两个独立调用串联时的行为一致，映射缺失会让面板一直显示未同步。
function setAutoCopySessionMemberAndMapping(dataDir, lineageId, uid, sessionId, mapping, options = {}) {
  return mutateAutoCopyConfig(dataDir, (config) => {
    const memberAdded = applyLineageMember(config, lineageId, uid, sessionId, options);
    const key = autoCopyRuleKey(lineageId, uid);
    config.copies[key] = Object.assign({}, mapping, { updatedAt: Date.now() });
    return { value: { memberAdded, mapping: config.copies[key] } };
  });
}

function getAutoCopyRules(dataDir, uid) {
  const config = readAutoCopyConfig(dataDir);
  const sourceUid = String(uid || '').trim();
  const sourceIndex = hasOwnKey(config.sessionIndex, sourceUid) && !isUnsafeObjectKey(sourceUid)
    ? config.sessionIndex[sourceUid]
    : null;
  const index = sourceIndex && typeof sourceIndex === 'object' && !Array.isArray(sourceIndex) ? sourceIndex : {};
  const sessionIds = [];
  const lineages = {};
  const allLineages = {};
  const branchSessionIds = [];
  const disabledSessionIds = [];
  for (const sessionId of Object.keys(index)) {
    if (isUnsafeObjectKey(sessionId)) continue;
    const lineageId = hasOwnKey(index, sessionId) ? index[sessionId] : '';
    const lineage = lineageId && hasOwnKey(config.sessions, lineageId) ? config.sessions[lineageId] : null;
    if (lineage) {
      allLineages[sessionId] = lineageId;
      if ((Array.isArray(lineage.members) ? lineage.members : []).some(member => member && member.uid === sourceUid && member.id === sessionId && member.branchCopy === true)) branchSessionIds.push(sessionId);
    }
    if (lineage && lineage.enabled !== false) {
      sessionIds.push(sessionId);
      lineages[sessionId] = lineageId;
    }
    // enabled:false 只是「这条 lineage 不是用户显式开启的」哨兵（手动复制建档、
    // 全量档下隐式建档都这么写），不代表用户关掉了同步。禁用名单只收显式关闭。
    if (lineage && lineage.userDisabled === true) {
      disabledSessionIds.push(sessionId);
    }
  }
  return {
    allSessions: config.allSessions === true,
    mode: config.mode,
    targets: cloneAutoCopyTargets(config.targets),
    disabledSessionIds,
    sessionIds,
    lineages,
    allLineages,
    branchSessionIds,
    workspaces: Object.keys(config.workspaces),
  };
}

// Hide redundant legacy copies in lists, but keep explicit branch copies
// visible beside the original. Sync plans still inspect every physical row.
function dedupeAutoCopySessionRows(rows, lineagesByUid, branchesByUid = {}) {
  if (!Array.isArray(rows)) return [];
  const seen = new Set();
  return rows.filter((row) => {
    const uid = String(row && row.user_id || '').trim();
    const id = String(row && row.id || '').trim();
    const lineageId = lineagesByUid && lineagesByUid[uid] && lineagesByUid[uid][id];
    if (!lineageId || branchesByUid[uid]?.has(id)) return true;
    const key = uid + '::' + String(lineageId);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function setAutoCopyAllSessions(dataDir, enabled) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  config.allSessions = enabled === true;
  writeMeta(dataDir, meta);
  return { allSessions: config.allSessions };
}

// 关闭同步档＝断联所有连接：档位只决定「要不要同步」，连着谁记在 list/lineage 里。
// 只把 mode 改成 off 会把旧名单留在盘上，下次开同步时它们悄悄生效（看起来像自己连上
// 了）。这里一次清干净：目标账号名单、工作区规则、逐会话的「已连接」，全部断开。
// lineage 本身必须保留（members 与 sessionIndex 是副本去重的身份），只把 enabled 打回
// 「非用户显式开启」的哨兵值、去掉 userDisabled：留着显式关闭的话，重新开「同步会话」
// 这些会话会被当成用户关过而不连。
function disconnectAllAutoCopyConnections(config) {
  let changed = false;
  const targets = config.targets && typeof config.targets === 'object' && !Array.isArray(config.targets)
    ? config.targets
    : (config.targets = {});
  if (targets.default !== null && targets.default !== undefined) { targets.default = null; changed = true; }
  if (targets.workspaces && Object.keys(targets.workspaces).length) { targets.workspaces = {}; changed = true; }
  if (targets.sessions && Object.keys(targets.sessions).length) { targets.sessions = {}; changed = true; }
  const lineages = config.sessions && typeof config.sessions === 'object' && !Array.isArray(config.sessions)
    ? config.sessions
    : {};
  for (const lineageId of Object.keys(lineages)) {
    const lineage = lineages[lineageId];
    if (!lineage || typeof lineage !== 'object' || Array.isArray(lineage)) continue;
    if (lineage.enabled !== false) { lineage.enabled = false; changed = true; }
    // 显式关闭标记（true）与「显式开启过」的 false 都去掉：断联后 lineage 回到
    // 未表态状态，下次开同步不会被当成用户关过。
    if (Object.prototype.hasOwnProperty.call(lineage, 'userDisabled')) { delete lineage.userDisabled; changed = true; }
  }
  if (config.workspaces && typeof config.workspaces === 'object' && !Array.isArray(config.workspaces)
    && Object.keys(config.workspaces).length) {
    config.workspaces = {};
    changed = true;
  }
  return changed;
}

// mode 与 allSessions 是同一次设置的两个字段，必须一次读改写：分开调
// setAutoCopyMode / setAutoCopyAllSessions 会写两次 meta，两次之间留下
// 「档位已切、全量开关未跟」的中途态，并发读会看到不一致的组合。
function setAutoCopySettings(dataDir, { mode, allSessions, modeChosen, disconnectAll } = {}) {
  if (mode !== undefined && mode !== 'off' && mode !== 'session') throw new Error('无效的同步模式');
  if (allSessions !== undefined && typeof allSessions !== 'boolean') throw new Error('无效的全量同步开关');
  if (modeChosen !== undefined && typeof modeChosen !== 'boolean') throw new Error('无效的首次选择标记');
  const meta = readMeta(dataDir);
  // 先记下盘上的原值（含字段缺失/脏值）：三个字段都没变就不写盘，
  // 否则每次设置都抖一次 mtime，readAutoCopyConfig 的指纹缓存与文件监听白跑。
  const raw = meta.autoCopy && typeof meta.autoCopy === 'object' && !Array.isArray(meta.autoCopy) ? meta.autoCopy : {};
  const prevMode = raw.mode === 'off' || raw.mode === 'session' ? raw.mode : null;
  const prevAllSessions = typeof raw.allSessions === 'boolean' ? raw.allSessions : null;
  const prevModeChosen = typeof raw.modeChosen === 'boolean' ? raw.modeChosen : null;
  const config = ensureAutoCopyMeta(meta);
  if (mode !== undefined) config.mode = mode;
  if (allSessions !== undefined) config.allSessions = allSessions === true;
  // 用户既然点了某一档，就算做过首次选择；只有显式传 modeChosen:false 才不置。
  if (modeChosen !== undefined) config.modeChosen = modeChosen === true;
  else if (mode !== undefined) config.modeChosen = true;
  // 关闭档带 disconnectAll 时连同连接一起断：断开改的是名单/lineage，不体现在
  // mode/allSessions 上，所以它自己也要能触发写盘，否则清完不落盘等于没清。
  const disconnected = disconnectAll === true && config.mode === 'off'
    ? disconnectAllAutoCopyConnections(config)
    : false;
  const changed = disconnected
    || config.mode !== prevMode
    || (config.allSessions === true) !== prevAllSessions
    || (config.modeChosen === true) !== prevModeChosen;
  if (changed) writeMeta(dataDir, meta);
  return { mode: config.mode, allSessions: config.allSessions, modeChosen: config.modeChosen === true };
}

// 判定顺序：显式关闭（userDisabled）优先于全量档，全量档优先于名单/工作区。
// 这样 enabled:false 的哨兵 lineage 在全量档下仍然默认同步。
function isAutoCopySessionSelected(rules, session) {
  if (!session) return false;
  const sessionId = String(session.id || '');
  const disabledSessionIds = rules && Array.isArray(rules.disabledSessionIds) ? rules.disabledSessionIds : [];
  if (sessionId && disabledSessionIds.some((id) => String(id) === sessionId)) return false;
  if (rules && rules.allSessions === true) return true;
  const workspace = workspaceMatchKey(session.cwd);
  const sessionIds = rules && Array.isArray(rules.sessionIds) ? rules.sessionIds : [];
  const workspaces = rules && Array.isArray(rules.workspaces) ? rules.workspaces : [];
  return sessionIds.some((id) => String(id) === sessionId)
    || workspaces.some((cwd) => workspaceMatchKey(cwd) === workspace);
}

// 三档里的 off/session 两档写在这里；pool 由 sharedSessionPoolEnabled 表达，
// 不落配置，因为开池是破坏性合并，有独立实现。
function setAutoCopyMode(dataDir, mode) {
  if (mode !== 'off' && mode !== 'session') throw new Error('无效的同步模式');
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  config.mode = mode;
  writeMeta(dataDir, meta);
  return { mode: config.mode };
}

// 目标账号名单只有一个写入口：按 default / workspace / session 三种范围写入。
// uids: null = 该范围明确不限账号（workspace/session 括号写 null 哨兵，压过父级名单，
// 不能再靠删键表达——删键会回落继承工作区或默认名单，把「全部账号」变成「随父级」）；
// 空数组 = 明确不同步任何账号；clear: true = 取消该范围的限定、回退继承父级。
function setAutoCopyTargets(dataDir, { scope, key, uids, clear } = {}) {
  if (scope !== 'default' && scope !== 'workspace' && scope !== 'session') throw new Error('无效的目标账号范围');
  const remove = clear === true;
  if (!remove && uids !== null && !Array.isArray(uids)) throw new Error('目标账号名单无效');
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const targets = config.targets;
  if (scope === 'default') {
    targets.default = remove || uids === null ? null : normalizeAutoCopyTargetUids(uids);
    writeMeta(dataDir, meta);
    return cloneAutoCopyTargets(targets);
  }
  if (scope === 'workspace') {
    const workspace = canonicalWorkspace(key);
    if (!workspace) throw new Error('缺少工作区路径');
    if (isUnsafeObjectKey(workspace)) throw new Error('无效的工作区路径');
    const existingKey = findWorkspaceEntryKey(targets.workspaces, workspace);
    const storageKey = existingKey || workspace;
    if (remove) delete targets.workspaces[storageKey];
    else targets.workspaces[storageKey] = uids === null ? null : normalizeAutoCopyTargetUids(uids);
    writeMeta(dataDir, meta);
    return cloneAutoCopyTargets(targets);
  }
  const lineageId = String(key || '').trim();
  if (!lineageId) throw new Error('缺少会话同步规则标识');
  if (isUnsafeObjectKey(lineageId)) throw new Error('无效的会话同步规则标识');
  // 只在已有 lineage 上写名单，避免留下永远不会被解析到的孤儿键。
  if (!hasOwnKey(config.sessions, lineageId) || !config.sessions[lineageId]) throw new Error('会话同步规则不存在');
  if (remove) delete targets.sessions[lineageId];
  else targets.sessions[lineageId] = uids === null ? null : normalizeAutoCopyTargetUids(uids);
  writeMeta(dataDir, meta);
  return cloneAutoCopyTargets(targets);
}

// 解析优先级：会话 lineage 命中优先，其次工作区，最后 default。
// 返回 null 表示不限账号，返回数组表示只允许名单内的目标账号。
// 命中一层但值是 null 哨兵＝这一层明确全部账号，直接停止，不能再往下继承。
function resolveAutoCopyTargets(config, { lineageId, workspace } = {}) {
  const targets = config && config.targets && typeof config.targets === 'object' ? config.targets : null;
  if (!targets) return null;
  const lineage = String(lineageId || '');
  if (lineage && !isUnsafeObjectKey(lineage) && hasOwnKey(targets.sessions, lineage)) {
    const own = targets.sessions[lineage];
    if (own === null) return null;
    if (Array.isArray(own)) return own.slice();
  }
  const workspaceKey = workspaceMatchKey(workspace);
  if (workspaceKey && !isUnsafeObjectKey(workspaceKey) && targets.workspaces && typeof targets.workspaces === 'object' && !Array.isArray(targets.workspaces)) {
    const matchedKey = findWorkspaceEntryKey(targets.workspaces, workspace);
    if (matchedKey) {
      const own = targets.workspaces[matchedKey];
      if (own === null) return null;
      if (Array.isArray(own)) return own.slice();
    }
  }
  return Array.isArray(targets.default) ? targets.default.slice() : null;
}

function autoCopyTargetAllows(config, targetUid, ctx) {
  // 允许直接传配置对象，也允许只传 targets 子对象，两条路径都收敛到同一个解析器。
  const targets = config && config.targets && typeof config.targets === 'object' ? config.targets : config;
  const allowed = resolveAutoCopyTargets({ targets }, ctx);
  if (!allowed) return true;
  return allowed.includes(String(targetUid || '').trim());
}

function setAutoCopyRule(dataDir, { uid, kind, key, enabled }) {
  const sourceUid = String(uid || '').trim();
  if (kind !== 'session' && kind !== 'workspace') throw new Error('无效的自动复制规则类型');
  const value = kind === 'workspace' ? canonicalWorkspace(key) : String(key || '').trim();
  if (!value) throw new Error('缺少自动复制规则标识');
  if (isUnsafeObjectKey(value)) throw new Error('无效的自动复制规则标识');
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  if (kind === 'workspace') {
    const existingKey = findWorkspaceEntryKey(config.workspaces, value);
    const storageKey = existingKey || value;
    if (enabled) config.workspaces[storageKey] = String(key || '').trim();
    else delete config.workspaces[storageKey];
    writeMeta(dataDir, meta);
    return getAutoCopyRules(dataDir, sourceUid);
  }
  if (!sourceUid) throw new Error('缺少源账号 uid');
  if (isUnsafeObjectKey(sourceUid)) throw new Error('无效的源账号 uid');
  if (!hasOwnKey(config.sessionIndex, sourceUid) || !config.sessionIndex[sourceUid]
    || typeof config.sessionIndex[sourceUid] !== 'object' || Array.isArray(config.sessionIndex[sourceUid])) {
    config.sessionIndex[sourceUid] = {};
  }
  const sourceIndex = config.sessionIndex[sourceUid];
  const lineageId = hasOwnKey(sourceIndex, value) ? sourceIndex[value] : '';
  if (enabled) {
    const existing = lineageId && hasOwnKey(config.sessions, lineageId) ? config.sessions[lineageId] : null;
    const lineage = existing || { enabled: true, userDisabled: false, members: [], createdAt: Date.now() };
    // 开启时两个标记一起恢复：enabled 的旧语义（是否显式开启）保持不变。
    lineage.enabled = true;
    lineage.userDisabled = false;
    // 索引指向的 lineage 已被清理时，旧 id 就是悬空指针：必须换成新建的 id，
    // 否则新 lineage 既没挂进 config.sessions，也无法被后续关闭/清理找到。
    if (!existing) {
      const createdId = crypto.randomUUID();
      config.sessions[createdId] = lineage;
      sourceIndex[value] = createdId;
    }
    addLineageMember(lineage, sourceUid, value);
  } else {
    // 全量档下从未建过 lineage 的会话也要能显式关闭：只写 userDisabled 不够，
    // 没有 lineage 时旧逻辑直接跳过，接口回 ok 但禁用名单不变，界面像断开失败。
    // 新建时 enabled 留 false 哨兵（非用户显式开启），关闭只由 userDisabled 表达。
    let targetLineageId = lineageId && hasOwnKey(config.sessions, lineageId) ? lineageId : '';
    let lineage = targetLineageId ? config.sessions[targetLineageId] : null;
    if (!lineage) {
      targetLineageId = crypto.randomUUID();
      lineage = { enabled: false, userDisabled: true, members: [], createdAt: Date.now() };
      config.sessions[targetLineageId] = lineage;
      sourceIndex[value] = targetLineageId;
    }
    // 用户关闭只记在 userDisabled 上，不动 enabled：否则会与「非显式开启」
    // 的哨兵值混在一起，全量档下新建的 lineage 会被误判成用户关闭。
    lineage.userDisabled = true;
    addLineageMember(lineage, sourceUid, value);
  }
  writeMeta(dataDir, meta);
  return getAutoCopyRules(dataDir, sourceUid);
}

function addLineageMember(lineage, uid, id) {
  if (!Array.isArray(lineage.members)) lineage.members = [];
  if (!lineage.members.some((member) => member && member.uid === uid && member.id === id)) {
    lineage.members.push({ uid, id });
  }
}

function getAutoCopySession(dataDir, uid, sessionId) {
  const config = readAutoCopyConfig(dataDir);
  const sourceUid = String(uid || '').trim();
  const sessionKey = String(sessionId || '').trim();
  const sourceIndex = sourceUid && !isUnsafeObjectKey(sourceUid) && hasOwnKey(config.sessionIndex, sourceUid)
    ? config.sessionIndex[sourceUid]
    : null;
  const lineageId = sourceIndex && sessionKey && !isUnsafeObjectKey(sessionKey) && hasOwnKey(sourceIndex, sessionKey)
    ? sourceIndex[sessionKey]
    : '';
  const lineage = lineageId && hasOwnKey(config.sessions, lineageId) ? config.sessions[lineageId] : null;
  return { lineageId: lineageId || null, enabled: !!(lineage && lineage.enabled !== false) };
}

// Return all persisted session ids for one account in a lineage.  A lineage
// should have at most one live session per uid, but keeping the full list lets
// the copier repair stale mappings without creating another row.
function getAutoCopySessionMembers(dataDir, lineageId, uid) {
  const config = readAutoCopyConfig(dataDir);
  const lineageKey = String(lineageId || '');
  const lineage = lineageKey && !isUnsafeObjectKey(lineageKey) && hasOwnKey(config.sessions, lineageKey)
    ? config.sessions[lineageKey]
    : null;
  if (!lineage || !Array.isArray(lineage.members)) return [];
  const targetUid = uid === undefined || uid === null ? null : String(uid);
  const seen = new Set();
  const result = [];
  for (const member of lineage.members) {
    if (!member || (targetUid !== null && String(member.uid || '') !== targetUid)) continue;
    const id = String(member.id || '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

// Return the de-duplicated account/session pairs for a lineage.  The copier
// needs the uid as well as the id so it can refresh every live account member,
// not only the account that happened to be active during the switch.
function getAutoCopySessionMemberRecords(dataDir, lineageId) {
  const config = readAutoCopyConfig(dataDir);
  const lineageKey = String(lineageId || '');
  const lineage = lineageKey && !isUnsafeObjectKey(lineageKey) && hasOwnKey(config.sessions, lineageKey)
    ? config.sessions[lineageKey]
    : null;
  if (!lineage || !Array.isArray(lineage.members)) return [];
  const seen = new Set();
  const result = [];
  for (const member of lineage.members) {
    const uid = String(member && member.uid || '').trim();
    const id = String(member && member.id || '').trim();
    if (!uid || !id) continue;
    const key = JSON.stringify([uid, id]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ uid, id });
  }
  return result;
}

// Pick the freshest member snapshot.  Message files are authoritative; the
// database timestamp is only a deterministic fallback for legacy/missing
// files.  Ties are resolved by member order so repeated switches stay stable.
function selectLatestAutoCopyMember(members) {
  if (!Array.isArray(members) || !members.length) return null;
  let best = null;
  members.forEach((member, index) => {
    if (!member || !member.id) return;
    const contentMtime = Number(member.contentMtime || 0);
    const updatedAt = Number(member.updatedAt || 0);
    if (!best || contentMtime > best.contentMtime ||
        (contentMtime === best.contentMtime && updatedAt > best.updatedAt)) {
      best = Object.assign({ memberIndex: index }, member, { contentMtime, updatedAt });
    }
  });
  return best ? members[best.memberIndex] : null;
}

function ensureAutoCopySessions(dataDir, uid, sessionIds, options) {
  const meta = readMeta(dataDir);
  const previousConfig = meta.autoCopy;
  const config = ensureAutoCopyMeta(meta);
  let changed = config !== previousConfig;
  const sourceUid = String(uid || '').trim();
  const ids = Array.from(new Set((Array.isArray(sessionIds) ? sessionIds : [sessionIds])
    .map((id) => String(id || '').trim())
    .filter(Boolean)));
  if (!sourceUid || !ids.length) throw new Error('缺少共享会话标识');
  if (!config.sessionIndex[sourceUid]) {
    config.sessionIndex[sourceUid] = {};
    changed = true;
  }
  const lineages = {};
  ids.forEach((id) => {
    let lineageId = config.sessionIndex[sourceUid][id];
    if (!lineageId || !config.sessions[lineageId]) {
      lineageId = crypto.randomUUID();
      config.sessions[lineageId] = { enabled: !(options && options.enabled === false), members: [], createdAt: Date.now() };
      config.sessionIndex[sourceUid][id] = lineageId;
      changed = true;
    }
    const lineage = config.sessions[lineageId];
    const hasMember = Array.isArray(lineage.members)
      && lineage.members.some((member) => member && member.uid === sourceUid && member.id === id);
    addLineageMember(lineage, sourceUid, id);
    if (!hasMember) changed = true;
    lineages[id] = lineageId;
  });
  if (changed) writeMeta(dataDir, meta);
  return lineages;
}

function ensureAutoCopySession(dataDir, uid, sessionId, options) {
  const id = String(sessionId || '').trim();
  if (!id) throw new Error('缺少共享会话标识');
  return ensureAutoCopySessions(dataDir, uid, [id], options)[id];
}

// Audit duplicate physical sessions without changing their lineage. Splitting
// them here makes the next copy treat the detached row as a new logical
// session, which can create another duplicate on every account switch.
function collectAutoCopyDuplicates(config) {
  const duplicates = [];
  for (const lineageId of Object.keys(config.sessions)) {
    const lineage = config.sessions[lineageId];
    if (!lineage || !Array.isArray(lineage.members)) continue;
    const seenUids = new Set();
    for (const member of lineage.members) {
      const uid = String(member && member.uid || '').trim();
      const id = String(member && member.id || '').trim();
      if (!uid || !id) continue;
      if (!seenUids.has(uid)) { seenUids.add(uid); continue; }
      duplicates.push({ lineageId, uid, id });
    }
  }
  return duplicates;
}

function normalizeAutoCopyLineages(dataDir) {
  // 计划生成时每次都会调用：命中 readAutoCopyConfig 缓存就直接判断重复项，
  // 无变化时不再额外解析或写盘；有变化才走既有的读改写与缓存失效。
  const config = readAutoCopyConfig(dataDir);
  const duplicates = collectAutoCopyDuplicates(config);
  const previous = Array.isArray(config.duplicates) ? config.duplicates : [];
  const unchanged = previous.length === duplicates.length && previous.every((item, index) => item
    && String(item.lineageId) === duplicates[index].lineageId
    && String(item.uid) === duplicates[index].uid
    && String(item.id) === duplicates[index].id);
  if (unchanged) return false;
  const meta = readMeta(dataDir);
  ensureAutoCopyMeta(meta).duplicates = duplicates;
  writeMeta(dataDir, meta, { verified: true });
  return true;
}

function mergeAutoCopyLineages(dataDir, fromLineageId, intoLineageId) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const from = String(fromLineageId || '').trim();
  const into = String(intoLineageId || '').trim();
  if (!from || !into || from === into) return { ok: false, reason: 'invalid' };
  const fromLineage = config.sessions[from];
  const intoLineage = config.sessions[into];
  if (!fromLineage || !intoLineage) return { ok: false, reason: 'missing' };
  if (fromLineage.excludedUids || intoLineage.excludedUids) {
    intoLineage.excludedUids = Array.from(new Set([...(intoLineage.excludedUids || []), ...(fromLineage.excludedUids || [])]));
  }

  const knownMembers = new Set((intoLineage.members || []).map((member) =>
    JSON.stringify([String(member && member.uid || ''), String(member && member.id || '')])));
  let movedMembers = 0;
  for (const member of fromLineage.members || []) {
    const uid = String(member && member.uid || '').trim();
    const id = String(member && member.id || '').trim();
    const key = JSON.stringify([uid, id]);
    if (!uid || !id || knownMembers.has(key)) continue;
    intoLineage.members = intoLineage.members || [];
    intoLineage.members.push({ uid, id });
    knownMembers.add(key);
    movedMembers++;
  }
  for (const uid of Object.keys(config.sessionIndex)) {
    const index = config.sessionIndex[uid];
    for (const sessionId of Object.keys(index || {})) {
      if (index[sessionId] === from) index[sessionId] = into;
    }
  }
  for (const key of Object.keys(config.copies || {})) {
    let lineageKey;
    let targetUid;
    try { [lineageKey, targetUid] = JSON.parse(key); } catch (_) { continue; }
    if (lineageKey !== from) continue;
    const destinationKey = autoCopyRuleKey(into, targetUid);
    if (!config.copies[destinationKey]) config.copies[destinationKey] = config.copies[key];
    delete config.copies[key];
  }
  delete config.sessions[from];
  config.duplicates = collectAutoCopyDuplicates(config);
  writeMeta(dataDir, meta);
  return { ok: true, movedMembers };
}

// 把一条会话挂到 lineage 上（含 sessionIndex 迁移与 branchCopy 标记）。
// 只改传进来的 config 对象，不读盘不写盘：调用方要么走 mutateAutoCopyConfig，
// 要么自己 readMeta/writeMeta。原来这段逻辑内联在 addAutoCopySessionMember 里，
// 复制成功时需要和映射一起落盘，只能抽出来复用。
function applyLineageMember(config, lineageId, uid, sessionId, options = {}) {
  const lineage = config.sessions[String(lineageId || '')];
  if (!lineage) return false;
  const sourceUid = String(uid || '').trim();
  const id = String(sessionId || '').trim();
  if (!sourceUid || !id) return false;
  if (!config.sessionIndex[sourceUid]) config.sessionIndex[sourceUid] = {};
  const previousLineageId = config.sessionIndex[sourceUid][id];
  if (previousLineageId && previousLineageId !== String(lineageId) && config.sessions[previousLineageId]) {
    config.sessions[previousLineageId].members = (config.sessions[previousLineageId].members || [])
      .filter((member) => !(member && member.uid === sourceUid && member.id === id));
  }
  config.sessionIndex[sourceUid][id] = String(lineageId);
  addLineageMember(lineage, sourceUid, id);
  if (options.branchCopy === true) lineage.members.find(member => member.uid === sourceUid && member.id === id).branchCopy = true;
  return true;
}

function addAutoCopySessionMember(dataDir, lineageId, uid, sessionId, options = {}) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const applied = applyLineageMember(config, lineageId, uid, sessionId, options);
  // 原来在找不到 lineage 时直接返回，不写盘；保持「没有生效就不落盘」。
  if (applied) writeMeta(dataDir, meta);
  return applied;
}

// Remove only one member from a lineage.  Unlike removeAutoCopySession this
// intentionally leaves the lineage and other account members intact.
function removeAutoCopySessionMember(dataDir, lineageId, uid, sessionId) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const id = String(lineageId || '').trim();
  const sourceUid = String(uid || '').trim();
  const sessionIdValue = String(sessionId || '').trim();
  const lineage = config.sessions[id];
  if (!lineage || !sourceUid || !sessionIdValue) return false;
  const before = Array.isArray(lineage.members) ? lineage.members.length : 0;
  lineage.members = (lineage.members || []).filter((member) => !(member && String(member.uid || '') === sourceUid && String(member.id || '') === sessionIdValue));
  if (config.sessionIndex[sourceUid] && config.sessionIndex[sourceUid][sessionIdValue] === id) {
    delete config.sessionIndex[sourceUid][sessionIdValue];
    if (!Object.keys(config.sessionIndex[sourceUid]).length) delete config.sessionIndex[sourceUid];
  }
  const mappingKey = autoCopyRuleKey(id, sourceUid);
  if (config.copies[mappingKey] && String(config.copies[mappingKey].targetId || '') === sessionIdValue) delete config.copies[mappingKey];
  if (before === lineage.members.length) return false;
  writeMeta(dataDir, meta);
  return true;
}

function moveAutoCopySession(dataDir, fromUid, toUid, sessionId) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const from = String(fromUid || '').trim();
  const to = String(toUid || '').trim();
  const id = String(sessionId || '').trim();
  if (!from || !to || !id || from === to) return false;
  const lineageId = config.sessionIndex[from] && config.sessionIndex[from][id];
  if (!lineageId || !config.sessions[lineageId]) return false;
  if (config.sessionIndex[from]) delete config.sessionIndex[from][id];
  if (!config.sessionIndex[to]) config.sessionIndex[to] = {};
  config.sessionIndex[to][id] = lineageId;
  const lineage = config.sessions[lineageId];
  lineage.members = (lineage.members || []).filter((member) => !(member && member.uid === from && member.id === id));
  addLineageMember(lineage, to, id);
  writeMeta(dataDir, meta);
  return true;
}

// 共享池去重后批量摘除 lineage 成员（删除副本或让分支副本独立），一次写盘。
function removeAutoCopyLineageMembers(dataDir, items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return 0;
  const meta = readMeta(dataDir);
  const previous = meta.autoCopy;
  const config = ensureAutoCopyMeta(meta);
  let changed = config !== previous;
  let removed = 0;
  const touchedLineages = new Set();
  for (const item of list) {
    const lineageId = String(item && item.lineageId || '').trim();
    const uid = String(item && item.uid || '').trim();
    const id = String(item && item.id || '').trim();
    const lineage = lineageId ? config.sessions[lineageId] : null;
    if (!lineage || !uid || !id) continue;
    const before = Array.isArray(lineage.members) ? lineage.members.length : 0;
    lineage.members = (lineage.members || []).filter((member) => !(member && String(member.uid || '') === uid && String(member.id || '') === id));
    if (config.sessionIndex[uid] && config.sessionIndex[uid][id] === lineageId) delete config.sessionIndex[uid][id];
    if (config.sessionIndex[uid] && !Object.keys(config.sessionIndex[uid]).length) delete config.sessionIndex[uid];
    const mappingKey = autoCopyRuleKey(lineageId, uid);
    if (config.copies[mappingKey] && String(config.copies[mappingKey].targetId || '') === id) delete config.copies[mappingKey];
    if (before !== lineage.members.length) { changed = true; removed++; }
    touchedLineages.add(lineageId);
  }
  for (const lineageId of touchedLineages) {
    const lineage = config.sessions[lineageId];
    if (lineage && (!Array.isArray(lineage.members) || !lineage.members.length)) {
      delete config.sessions[lineageId];
      // lineage 一旦删除，按 lineageId 存的账号名单就成了永远解析不到的孤儿键。
      if (config.targets && config.targets.sessions) delete config.targets.sessions[lineageId];
      for (const key of Object.keys(config.copies || {})) {
        try {
          const parts = JSON.parse(key);
          if (Array.isArray(parts) && parts[0] === lineageId) delete config.copies[key];
        } catch (_) {}
      }
      changed = true;
    }
  }
  if (changed) {
    config.duplicates = collectAutoCopyDuplicates(config);
    writeMeta(dataDir, meta);
  }
  return removed;
}

// 会话被硬删（面板清理、官方清理或外部工具）后，autoCopy 里会留下指向已不存在
// 会话的成员、索引与复制账本条目。它们不会自己消失，只会在「重复副本管理」里
// 长期显示成失效项。本函数按会话表的实际存在集做一次收敛：
//   1. 摘掉不存在的成员；同一组还有存活成员时写墓碑，恢复入口仍能按 lineage 定位；
//   2. 成员全部失效的组连同 targets/copies 一起删除（这种组已没有可恢复的会话，
//      保留墓碑只会让失效项永远留在面板里）；
//   3. 删掉指向已不存在组的 sessionIndex 项；仍属存活组的索引是恢复线索，保留；
//   4. 目标会话已不存在的 copies 账本条目删除，没有目标 id 的旧条目不动；
//   5. 重算 duplicates。
// 只传会话表里仍存在的 id（软删行也算存在），绝不按标题或内容推断。
function pruneAutoCopyStaleEntries(dataDir, existingIds, options = {}) {
  const dryRun = !!(options && options.dryRun === true);
  const existing = existingIds instanceof Set
    ? existingIds
    : new Set((Array.isArray(existingIds) ? existingIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean));
  const result = { changed: false, removedMembers: 0, removedLineages: 0, removedCopies: 0, removedIndexes: 0 };
  const plan = dryRun ? { lineages: [], members: [], indexes: [], copies: [] } : null;
  const meta = readMeta(dataDir);
  const previous = meta.autoCopy;
  const config = ensureAutoCopyMeta(meta);
  let changed = config !== previous;

  for (const [lineageId, lineage] of Object.entries(config.sessions)) {
    if (!lineage || !Array.isArray(lineage.members)) continue;
    const kept = [];
    const dropped = [];
    const hadTombstones = Array.isArray(lineage.deletedMembers) && lineage.deletedMembers.length > 0;
    for (const member of lineage.members) {
      const uid = String(member && member.uid || '').trim();
      const id = String(member && member.id || '').trim();
      // 没 id 的成员面板上看不到，不能被悄悄删掉，保持原样等人工处理。
      if (!id) { kept.push(member); continue; }
      if (existing.has(id)) { kept.push(member); continue; }
      dropped.push({ uid, id });
      result.removedMembers++;
      if (plan) plan.members.push({ lineageId, uid, id });
      changed = true;
    }
    if (!dropped.length) continue;
    lineage.members = kept;
    // 组里还有成员，或这个组本来就靠墓碑恢复，或仍带删除排除（purge-deleted 走
    // preserveMembers 不写墓碑，排除名单让空组保留），都必须补墓碑：否则空组留下
    // 却失去恢复线索，releaseSessionDeletionLineage 无法按 lineage 解除排除。
    // 完全裸的空组随组删除，免得墓碑反过来把该清理的历史组留在文件里。
    const keptByExcluded = Array.isArray(lineage.excludedUids) && lineage.excludedUids.length > 0;
    if (kept.length || hadTombstones || keptByExcluded) {
      for (const member of dropped) rememberDeletedLineageMember(lineage, member.uid, member.id);
    }
  }

  for (const lineageId of Object.keys(config.sessions)) {
    const lineage = config.sessions[lineageId];
    if (lineage && Array.isArray(lineage.members) && lineage.members.length) continue;
    // 空组也可能带着「这些账号已删除，别再复制回来」的排除名单与恢复墓碑。
    // 把它们随空组删掉，下次切号就会把刚删的会话重新复制回来，也会让恢复
    // 入口失去线索，所以只有完全裸的空组才删除。
    const guarded = !!lineage && (
      (Array.isArray(lineage.excludedUids) && lineage.excludedUids.length)
      || (Array.isArray(lineage.deletedMembers) && lineage.deletedMembers.length)
    );
    if (guarded) continue;
    if (plan) plan.lineages.push(lineageId);
    delete config.sessions[lineageId];
    if (config.targets && config.targets.sessions) delete config.targets.sessions[lineageId];
    result.removedLineages++;
    changed = true;
  }

  for (const uid of Object.keys(config.sessionIndex)) {
    const index = config.sessionIndex[uid] || {};
    for (const id of Object.keys(index)) {
      const lineageId = String(index[id] || '');
      if (config.sessions[lineageId]) continue;
      if (plan) plan.indexes.push({ uid, id, lineageId });
      delete index[id];
      result.removedIndexes++;
      changed = true;
    }
    if (!Object.keys(index).length) {
      delete config.sessionIndex[uid];
      changed = true;
    }
  }

  for (const key of Object.keys(config.copies)) {
    const mapping = config.copies[key];
    const targetId = String(mapping && mapping.targetId || '').trim();
    if (!targetId) continue;
    let lineageId = '';
    let targetUid = '';
    let parsedKey = false;
    try {
      const parts = JSON.parse(key);
      if (Array.isArray(parts) && parts.length === 2) {
        lineageId = String(parts[0] || '');
        targetUid = String(parts[1] || '');
        parsedKey = true;
      }
    } catch (_) { /* 非法旧键不参与判断，和面板的可视范围保持一致。 */ }
    // 解析不出组名的旧键无法对应到面板上任何一条可见记录，保留原样。
    if (!parsedKey) continue;
    const stale = !existing.has(targetId) || !config.sessions[lineageId];
    if (!stale) continue;
    if (plan) plan.copies.push({ lineageId, targetUid, targetId });
    delete config.copies[key];
    result.removedCopies++;
    changed = true;
  }

  const duplicates = collectAutoCopyDuplicates(config);
  const previousDuplicates = Array.isArray(config.duplicates) ? config.duplicates : [];
  const duplicatesUnchanged = previousDuplicates.length === duplicates.length && previousDuplicates.every((item, index) => item
    && String(item.lineageId) === duplicates[index].lineageId
    && String(item.uid) === duplicates[index].uid
    && String(item.id) === duplicates[index].id);
  if (!duplicatesUnchanged) {
    config.duplicates = duplicates;
    changed = true;
  }
  if (changed && !dryRun) writeMeta(dataDir, meta);
  result.changed = changed;
  if (plan) result.plan = plan;
  return result;
}

// 共享池切换账号后，把会话在自动同步元数据中的归属一起迁到目标账号，
// 避免旧 uid 的 lineage 索引在关闭池模式后再次把会话复制出去。
function adoptAutoCopySessions(dataDir, targetUid, sessionIds) {
  const memberKey = (uid, id) => String(uid || '').trim() + '\u0000' + String(id || '').trim();
  const target = String(targetUid || '').trim();
  const ids = Array.isArray(sessionIds) ? new Set(sessionIds.map((id) => String(id || '').trim()).filter(Boolean)) : null;
  if (!target) return 0;
  const meta = readMeta(dataDir);
  const previous = meta.autoCopy;
  const config = ensureAutoCopyMeta(meta);
  let changed = config !== previous;
  let moved = 0;
  for (const uid of Object.keys(config.sessionIndex || {})) {
    if (uid === target) continue;
    const index = config.sessionIndex[uid];
    for (const id of Object.keys(index || {})) {
      if (ids && !ids.has(id)) continue;
      const lineageId = index[id];
      const lineage = config.sessions[lineageId];
      if (!lineage) { delete index[id]; changed = true; continue; }
      delete index[id];
      if (!config.sessionIndex[target]) config.sessionIndex[target] = {};
      config.sessionIndex[target][id] = lineageId;
      // 同一物理会话 id 只保留一个成员；目标账号原有的同 id 成员先移除。
      lineage.members = (lineage.members || []).filter((member) =>
        !(member && String(member.id || '') === id && String(member.uid || '') === target));
      let found = false;
      for (const member of lineage.members) {
        if (member && String(member.id || '') === id) { member.uid = target; found = true; }
      }
      const seen = new Set();
      lineage.members = lineage.members.filter((member) => {
        if (!member) return false;
        const key = memberKey(member.uid, member.id);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (!found) addLineageMember(lineage, target, id);
      // 目标账号现在持有原会话本身，不再是“复制到目标”的映射。
      delete config.copies[autoCopyRuleKey(lineageId, target)];
      moved++;
      changed = true;
    }
    if (!Object.keys(index).length) delete config.sessionIndex[uid];
  }
  if (changed) {
    config.duplicates = collectAutoCopyDuplicates(config);
    writeMeta(dataDir, meta);
  }
  return moved;
}

function removeAutoCopySession(dataDir, uid, sessionId) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const sourceUid = String(uid || '').trim();
  const id = String(sessionId || '').trim();
  const lineageId = config.sessionIndex[sourceUid] && config.sessionIndex[sourceUid][id];
  if (!lineageId) return false;
  delete config.sessionIndex[sourceUid][id];
  const lineage = config.sessions[lineageId];
  if (lineage) {
    lineage.members = (lineage.members || []).filter((member) => !(member && member.uid === sourceUid && member.id === id));
    if (!lineage.members.length) {
      delete config.sessions[lineageId];
      if (config.targets && config.targets.sessions) delete config.targets.sessions[lineageId];
      for (const key of Object.keys(config.copies)) {
        try {
          const parts = JSON.parse(key);
          if (Array.isArray(parts) && parts[0] === lineageId) delete config.copies[key];
        } catch (_) {
          // Ignore malformed legacy mapping keys; they cannot match a valid lineage.
        }
      }
    }
  }
  writeMeta(dataDir, meta);
  return true;
}

// 会话行被真正删掉之后，成员表与 sessionIndex 都要摘除（留着会让复制计划误以为
// 目标账号还持有活副本），但 lineage 本身必须留下一条墓碑：记录「这个物理会话
// 属于我，只是已被删除」。恢复入口（回收站/备份/恢复接口）只能靠这条墓碑按
// lineage 解除排除；没有它，删除就是不可逆的锁死，恢复只是假成功。
// 墓碑只增不减会让 meta.json 随删除历史缓慢膨胀，这里设一个远高于真实设备
// 会话规模的上限，超出时丢弃最旧记录；被丢弃的旧会话已不可能再被恢复。
const MAX_DELETED_LINEAGE_MEMBERS = 500;
function rememberDeletedLineageMember(lineage, uid, id) {
  if (!lineage || !uid || !id) return false;
  const tombstones = Array.isArray(lineage.deletedMembers) ? lineage.deletedMembers : [];
  const known = tombstones.some((member) => member
    && String(member.uid || '').trim() === uid && String(member.id || '').trim() === id);
  if (known) return false;
  const next = tombstones.concat([{ uid, id, at: Date.now() }]);
  lineage.deletedMembers = next.length > MAX_DELETED_LINEAGE_MEMBERS
    ? next.slice(next.length - MAX_DELETED_LINEAGE_MEMBERS)
    : next;
  return true;
}

// 删除即同步（1.1.47 起）：会话在任一账号被删除，就在所有账号一起消失，所以
// 每次删除都要给涉及账号写「已删除」排除，既挡住下一次全量同步把副本复制回来，
// 也让 lineage 的成员信息留在元数据里供恢复时使用。真正的副本删除由调用方
// （daemon 的 deleteSessionCopies / 官方删除核对）按 lineage 执行，本函数只负责
// 记录与索引维护；preserveMembers 供「删除后仍要能重试/恢复」的路径使用。
function recordSessionDeletion(dataDir, rows, options = {}) {
  const families = rows.map(row => {
    const lineageIds = new Set();
    collectLineageMembersForDelete(dataDir, [row.id], lineageIds);
    return { row, lineageIds };
  });
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  for (const { row, lineageIds } of families) {
    const uid = String(row.user_id || '').trim();
    const id = String(row.id || '').trim();
    if (!id) continue;
    // excludeLineageMembers：显式清理路径要保证同 lineage 的所有账号都写入排除，
    // 即使本次只查到其中一个账号的行；其它调用方保持原语义（只排除本行账号）。
    if (uid || options.excludeLineageMembers) {
      for (const lineageId of lineageIds) {
        const lineage = config.sessions[lineageId];
        if (!lineage) continue;
        const excluded = new Set(Array.isArray(lineage.excludedUids) ? lineage.excludedUids : []);
        if (uid) excluded.add(uid);
        if (options.excludeLineageMembers) {
          for (const member of (Array.isArray(lineage.members) ? lineage.members : [])) {
            const memberUid = String(member && member.uid || '').trim();
            if (memberUid) excluded.add(memberUid);
          }
        }
        lineage.excludedUids = Array.from(excluded);
      }
    }
    if (!uid || options.preserveMembers) continue;
    const deletedLineages = new Set(lineageIds);
    for (const [lineageId, lineage] of Object.entries(config.sessions)) {
      const members = Array.isArray(lineage.members) ? lineage.members : [];
      if (!members.some(member => member && member.uid === uid && member.id === id)) continue;
      lineage.members = members.filter(member => !(member && member.uid === uid && member.id === id));
      deletedLineages.add(lineageId);
    }
    if (config.sessionIndex[uid] && config.sessionIndex[uid][id]) {
      deletedLineages.add(config.sessionIndex[uid][id]);
      delete config.sessionIndex[uid][id];
    }
    // 成员与索引摘掉之后再补墓碑，恢复时才能顺着墓碑找回原 lineage。
    for (const lineageId of deletedLineages) rememberDeletedLineageMember(config.sessions[lineageId], uid, id);
    for (const [key, mapping] of Object.entries(config.copies)) {
      if (mapping && String(mapping.targetId || '') === id) delete config.copies[key];
    }
  }
  if (!options.preserveMembers) config.duplicates = collectAutoCopyDuplicates(config);
  writeMeta(dataDir, meta);
  return rows.length;
}

function isAutoCopyTargetExcluded(dataDir, lineageId, uid) {
  const lineage = readAutoCopyConfig(dataDir).sessions[String(lineageId || '')];
  return !!(lineage && Array.isArray(lineage.excludedUids) && lineage.excludedUids.includes(String(uid || '').trim()));
}

// 会话在本账号恢复（官方客户端撤销删除，或 WorkDaddy 恢复接口）后，必须解除
// 「该账号已删除」的排除标记，否则一次删除会永久挡住这个账号的后续同步。
// 与 recordSessionDeletion 一样按来源关系（lineage）定位，不按标题推断。
// 删除已经按 lineage 级联到所有账号，所以恢复也按 lineage 解除：会话重新出现
// 就该在所有账号重新同步，而不是只在恢复它的那个账号存活。
function clearAutoCopyDeletionExclusions(dataDir, rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return 0;
  const meta = readMeta(dataDir);
  const previous = meta.autoCopy;
  const config = ensureAutoCopyMeta(meta);
  let changed = config !== previous;
  let cleared = 0;
  for (const row of list) {
    const uid = String(row && row.user_id || '').trim();
    const id = String(row && row.id || '').trim();
    if (!uid || !id) continue;
    const lineageIds = new Set();
    collectLineageMembersForDelete(dataDir, [id], lineageIds);
    for (const lineageId of lineageIds) {
      const lineage = config.sessions[lineageId];
      if (!lineage || !Array.isArray(lineage.excludedUids)) continue;
      const remaining = options.lineageWide
        ? []
        : lineage.excludedUids.filter((value) => String(value || '').trim() !== uid);
      if (remaining.length === lineage.excludedUids.length) continue;
      lineage.excludedUids = remaining;
      cleared++;
      changed = true;
    }
  }
  if (changed) writeMeta(dataDir, meta);
  return cleared;
}

// 恢复入口（/api/sessions/restore、回收站还原、备份还原）专用：给定被恢复会话的
// uid + id，找回它原本所属的 lineage，按 lineage 解除全部删除排除，并把这条会话
// 重新挂回成员表与 sessionIndex，让下一次同步能为其它账号重新生成副本。
// 面板删除已经把成员与索引摘掉，这里只能顺着删除时写下的墓碑（deletedMembers）
// 定位；与删除一样只按来源关系判断，绝不根据标题或工作目录推断归属。
// 幂等：已解除过时不再写盘，返回值保持稳定；没有任何对应 lineage 时返回
// { released: false, lineageId: null, members: [] }。
function releaseSessionDeletionLineage(dataDir, uid, sessionId) {
  const empty = { released: false, lineageId: null, members: [] };
  const sourceUid = String(uid || '').trim();
  const id = String(sessionId || '').trim();
  if (!id) return empty;
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const indexed = sourceUid && config.sessionIndex[sourceUid] ? config.sessionIndex[sourceUid][id] : null;
  let lineageId = indexed && config.sessions[indexed] ? String(indexed) : '';
  if (!lineageId) {
    for (const [candidateId, lineage] of Object.entries(config.sessions)) {
      if (!lineage || !Array.isArray(lineage.deletedMembers)) continue;
      const hit = lineage.deletedMembers.some((member) => member && String(member.id || '').trim() === id
        && (!sourceUid || String(member.uid || '').trim() === sourceUid));
      if (hit) { lineageId = candidateId; break; }
    }
  }
  if (!lineageId) return empty;
  const lineage = config.sessions[lineageId];
  let changed = false;
  if (Array.isArray(lineage.excludedUids) && lineage.excludedUids.length) {
    lineage.excludedUids = [];
    changed = true;
  }
  if (lineage.deletedMembers !== undefined) {
    delete lineage.deletedMembers;
    changed = true;
  }
  if (lineage.enabled !== true) {
    lineage.enabled = true;
    changed = true;
  }
  if (sourceUid) {
    if (!config.sessionIndex[sourceUid]) config.sessionIndex[sourceUid] = {};
    if (config.sessionIndex[sourceUid][id] !== lineageId) {
      config.sessionIndex[sourceUid][id] = lineageId;
      changed = true;
    }
    const hasMember = (Array.isArray(lineage.members) ? lineage.members : [])
      .some((member) => member && member.uid === sourceUid && member.id === id);
    if (!hasMember) {
      addLineageMember(lineage, sourceUid, id);
      config.duplicates = collectAutoCopyDuplicates(config);
      changed = true;
    }
  }
  if (changed) writeMeta(dataDir, meta);
  const members = [];
  const seen = new Set();
  for (const member of (Array.isArray(lineage.members) ? lineage.members : [])) {
    const memberUid = String(member && member.uid || '').trim();
    const memberId = String(member && member.id || '').trim();
    if (!memberUid || !memberId) continue;
    const key = memberUid + '::' + memberId;
    if (seen.has(key)) continue;
    seen.add(key);
    members.push({ uid: memberUid, id: memberId });
  }
  return { released: true, lineageId, members };
}

// 删除的唯一范围：按 lineage 扩展到全部已关联物理副本（删除即同步）。
// 无 lineage 的会话映射回自身，独立会话删除不会波及别的账号。
// 返回 [{ uid, id, lineageId }]；uid 可能为空（脏索引），id 必有值。
// Copy guards consult provenance repeatedly. Rebuild its graph only after the
// meta-file fingerprint changes, rather than scanning every account per guard.
const lineageDeleteIndexes = new WeakMap();
function collectLineageMembersForDelete(dataDir, sessionIds, relatedLineageIds) {
  const config = readAutoCopyConfig(dataDir);
  const ids = new Set(
    (Array.isArray(sessionIds) ? sessionIds : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean)
  );
  if (!ids.size) return [];
  // 成员表、反向索引及历史复制映射共同证明同源关系。只查成员表会漏掉
  // 旧版复制记录，以及 normalizeAutoCopyLineages 拆出的重复物理会话。
  // 不使用标题、工作目录或消息相似度推断，避免删除独立会话。
  let indexes = lineageDeleteIndexes.get(config);
  if (!indexes) {
    const membersByLineage = new Map();
    const lineagesBySession = new Map();
    const lineagesByOrigin = new Map();
    const addLink = (lineageId, memberUid, memberId) => {
      if (!config.sessions[lineageId]) return;
      const uid = String(memberUid || '').trim();
      const id = String(memberId || '').trim();
      if (!id) return;
      if (!membersByLineage.has(lineageId)) membersByLineage.set(lineageId, new Map());
      membersByLineage.get(lineageId).set(id, { uid, id, lineageId });
      if (!lineagesBySession.has(id)) lineagesBySession.set(id, new Set());
      lineagesBySession.get(id).add(lineageId);
    };
    for (const [lineageId, lineage] of Object.entries(config.sessions)) {
      if (!lineage) continue;
      const origin = String(lineage.originLineageId || lineageId);
      if (!lineagesByOrigin.has(origin)) lineagesByOrigin.set(origin, []);
      lineagesByOrigin.get(origin).push(lineageId);
      for (const member of (Array.isArray(lineage.members) ? lineage.members : [])) {
        addLink(lineageId, member && member.uid, member && member.id);
      }
    }
    for (const [uid, index] of Object.entries(config.sessionIndex)) {
      for (const [id, lineageId] of Object.entries(index || {})) addLink(String(lineageId || ''), uid, id);
    }
    for (const [key, mapping] of Object.entries(config.copies)) {
      try {
        const parts = JSON.parse(key);
        if (Array.isArray(parts) && parts.length === 2) {
          addLink(String(parts[0] || ''), parts[1], mapping && mapping.targetId);
        }
      } catch (_) { /* Malformed legacy keys cannot establish a copy relationship. */ }
    }
    indexes = { membersByLineage, lineagesBySession, lineagesByOrigin };
    lineageDeleteIndexes.set(config, indexes);
  }
  const { membersByLineage, lineagesBySession, lineagesByOrigin } = indexes;
  const members = [];
  const seenIds = new Set();
  const seenLineages = new Set();
  for (const id of ids) {
    const pending = Array.from(lineagesBySession.get(id) || []);
    if (!pending.length && !seenIds.has(id)) {
      seenIds.add(id);
      members.push({ uid: '', id, lineageId: '' });
    }
    for (let i = 0; i < pending.length; i++) {
      const lineageId = pending[i];
      if (seenLineages.has(lineageId)) continue;
      seenLineages.add(lineageId);
      if (relatedLineageIds) relatedLineageIds.add(lineageId);
      const lineage = config.sessions[lineageId];
      const origin = String(lineage.originLineageId || lineageId);
      for (const related of lineagesByOrigin.get(origin) || []) {
        if (!seenLineages.has(related)) pending.push(related);
      }
      for (const member of (membersByLineage.get(lineageId) || new Map()).values()) {
        if (!seenIds.has(member.id)) {
          seenIds.add(member.id);
          members.push(member);
        }
        for (const related of lineagesBySession.get(member.id) || []) {
          if (!seenLineages.has(related)) pending.push(related);
        }
      }
    }
  }
  return members;
}

function removeAutoCopyAccount(dataDir, uid) {
  const sourceUid = String(uid || '').trim();
  if (!sourceUid) return 0;
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const index = config.sessionIndex[sourceUid] || {};
  const entries = Object.keys(index).map((sessionId) => ({ sessionId, lineageId: index[sessionId] }));
  let removed = 0;
  for (const entry of entries) {
    delete index[entry.sessionId];
    const lineage = config.sessions[entry.lineageId];
    if (!lineage) continue;
    lineage.members = (lineage.members || []).filter((member) => !(member && member.uid === sourceUid && member.id === entry.sessionId));
    if (!lineage.members.length) {
      delete config.sessions[entry.lineageId];
      if (config.targets && config.targets.sessions) delete config.targets.sessions[entry.lineageId];
      for (const key of Object.keys(config.copies)) {
        try {
          const parts = JSON.parse(key);
          if (Array.isArray(parts) && parts[0] === entry.lineageId) delete config.copies[key];
        } catch (_) {}
      }
    }
    removed++;
  }
  if (entries.length) {
    delete config.sessionIndex[sourceUid];
    writeMeta(dataDir, meta);
  }
  return removed;
}

function resolveMappingLineage(config, lineageOrUid, maybeSessionId) {
  if (maybeSessionId === undefined) return String(lineageOrUid || '');
  const sourceUid = String(lineageOrUid || '').trim();
  const sessionId = String(maybeSessionId || '').trim();
  return config.sessionIndex[sourceUid] && config.sessionIndex[sourceUid][sessionId]
    ? config.sessionIndex[sourceUid][sessionId]
    : '';
}

// The optional legacy sessionId argument keeps 1.0.15 local callers compatible
// while all persisted keys use lineageId + targetUid.
function getAutoCopyMapping(dataDir, lineageOrUid, targetUid, maybeSessionId) {
  const config = readAutoCopyConfig(dataDir);
  const lineageId = resolveMappingLineage(config, lineageOrUid, maybeSessionId);
  return config.copies[autoCopyRuleKey(lineageId, targetUid)] || null;
}

// Load the mappings for one target account from the memoized auto-copy config
// in one pass. Automatic switching can have hundreds of selected sessions;
// callers should not reparse the same metadata JSON once per session.
function getAutoCopyMappings(dataDir, lineageIds, targetUid) {
  const config = readAutoCopyConfig(dataDir);
  const result = new Map();
  for (const lineageId of new Set(Array.isArray(lineageIds) ? lineageIds : [])) {
    const mapping = config.copies[autoCopyRuleKey(lineageId, targetUid)];
    if (mapping) result.set(String(lineageId || ''), mapping);
  }
  return result;
}

function autoCopyTargetRowRevision(row) {
  return JSON.stringify([
    String(row && row.id || ''), String(row && row.user_id || ''),
    Number(row && row.updated_at || 0), Number(row && row.last_activity_at || 0),
    String(row && row.status || ''), String(row && row.title || ''), String(row && row.custom_title || ''),
  ]);
}

function autoCopyTargetStateRevision(row) {
  return JSON.stringify([
    Number(row && row.updated_at || 0), Number(row && row.last_activity_at || 0),
    String(row && row.status || ''), String(row && row.title || ''), String(row && row.custom_title || ''),
  ]);
}

// Older daemons persisted the source row's timestamps as the target baseline.
// Repair those cheap row-level baselines in one metadata write; file snapshots
// remain the authority for mappings that are actually marked dirty.
function migrateAutoCopyTargetRevisions(dataDir, rowsByKey) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const changed = [];
  for (const [key, mapping] of Object.entries(config.copies || {})) {
    if (!mapping || typeof mapping !== 'object' || !mapping.targetId) continue;
    let parts;
    try { parts = JSON.parse(key); } catch (_) { continue; }
    if (!Array.isArray(parts) || parts.length !== 2) continue;
    const rowKey = JSON.stringify([String(mapping.targetId), String(parts[1] || '')]);
    const row = rowsByKey && typeof rowsByKey.get === 'function' ? rowsByKey.get(rowKey) : null;
    if (!row) continue;
    const targetRevision = autoCopyTargetRowRevision(row);
    const targetStateRevision = autoCopyTargetStateRevision(row);
    if (mapping.targetRevision === targetRevision && mapping.targetStateRevision === targetStateRevision) continue;
    mapping.targetRevision = targetRevision;
    mapping.targetStateRevision = targetStateRevision;
    changed.push(key);
  }
  if (changed.length) writeMeta(dataDir, meta);
  return changed.length;
}

function setAutoCopyMapping(dataDir, lineageOrUid, targetUid, mappingOrSessionId, maybeMapping) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const legacyCall = arguments.length >= 5;
  const lineageId = resolveMappingLineage(config, lineageOrUid, legacyCall ? mappingOrSessionId : undefined);
  const mapping = legacyCall ? maybeMapping : mappingOrSessionId;
  const key = autoCopyRuleKey(lineageId, targetUid);
  config.copies[key] = Object.assign({}, mapping, { updatedAt: Date.now() });
  writeMeta(dataDir, meta);
  return config.copies[key];
}

function deleteAutoCopyMapping(dataDir, lineageOrUid, targetUid, maybeSessionId) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const lineageId = resolveMappingLineage(config, lineageOrUid, maybeSessionId);
  delete config.copies[autoCopyRuleKey(lineageId, targetUid)];
  writeMeta(dataDir, meta);
}
function logFile(dataDir) {
  return path.join(dataDir, 'daemon.log');
}
function migrateAccountIdentities(dataDir) {
  const dir = accountsDir(dataDir);
  let names;
  try { names = fs.readdirSync(dir).filter(name => name.endsWith('.info')); } catch (_) { return; }
  let meta = null;
  for (const name of names) {
    const file = path.join(dir, name);
    const info = parseAuthFile(file, { strict: false });
    if (!info || name !== info.uid + '.info' || info.accountId === info.uid) continue;
    const target = path.join(dir, info.accountId + '.info');
    // Keep a pre-existing scoped backup and preserve the old bytes for recovery.
    if (fs.existsSync(target)) fs.renameSync(file, file + '.legacy.' + crypto.randomUUID());
    else fs.renameSync(file, target);
    if (!meta) meta = readMeta(dataDir);
    rememberAccountIdentity(meta, info.uid, info.accountId);
    meta.accounts[info.accountId] = Object.assign({}, meta.accounts[info.uid], meta.accounts[info.accountId], {
      uid: info.accountId, rawUid: info.uid, type: info.type, enterpriseId: info.enterpriseId,
    });
    delete meta.accounts[info.uid];
    // Historical uid-only session links have no reliable login-context owner.
    // Retain a recovery snapshot, then retire just this owner's links so a later
    // personal login cannot silently inherit the enterprise's synchronization.
    if (meta.autoCopy) {
      if (!meta.retiredAccountSyncRules) meta.retiredAccountSyncRules = {};
      if (!meta.retiredAccountSyncRules[info.accountId]) meta.retiredAccountSyncRules[info.accountId] = JSON.parse(JSON.stringify(meta.autoCopy));
      const config = ensureAutoCopyMeta(meta);
      delete config.sessionIndex[info.uid];
      for (const lineage of Object.values(config.sessions)) {
        lineage.members = (lineage.members || []).filter(member => member.uid !== info.uid);
      }
      for (const key of Object.keys(config.copies)) {
        try { if (JSON.parse(key)[1] === info.uid) delete config.copies[key]; } catch (_) {}
      }
    }
  }
  if (meta) writeMeta(dataDir, meta);
}

function backupPath(dataDir, uid) {
  return path.join(accountsDir(dataDir), `${uid}.info`);
}

/** WorkBuddy ignores auth files while this marker exists; retire it after a switch. */
function retireLogoutMarker(log = () => {}, file = AUTH_FILE) {
  const marker = file ? `${file}.logged-out` : LOGOUT_MARKER;
  if (!marker || !fs.existsSync(marker)) return false;
  try {
    const retired = `${marker}.retired.${process.pid}.${Date.now()}`;
    fs.renameSync(marker, retired);
    try {
      fs.unlinkSync(retired);
    } catch (_) {
      // A leftover retired marker is harmless and keeps the operation recoverable.
    }
    log('[switch] 已清理 WorkBuddy 登录退出标记');
    return true;
  } catch (e) {
    // 只有 macOS 能用 osascript 委托 GUI 会话清理；Windows 目录本就可写，
    // Linux 无 osascript，两者都如实报错而不是走注定失败的回退。
    if (!IS_MAC) {
      throw new Error(`清理登录退出标记失败(${e.code || ''}): ${(e.message || e).toString().slice(0, 200)}`);
    }
    // WorkBuddy may launch the daemon in a sandbox that cannot unlink auth files.
    try {
      const { execFileSync } = require('child_process');
      const markerQ = marker.replace(/"/g, '\\"');
      execFileSync('osascript', ['-e', `do shell script "rm -f \\\"${markerQ}\\\""`], {
        timeout: 15000,
        stdio: 'pipe',
      });
      // 校验的必须是刚清理的那个标记：切换可能写的是 profile/profile 固定文件之外的
      // 目标（retireLogoutMarker(log, target)），核对 LOGOUT_MARKER 会误报仍存在。
      if (fs.existsSync(marker)) throw new Error('标记仍然存在');
      log('[switch] 已通过系统授权清理 WorkBuddy 登录退出标记');
      return true;
    } catch (e2) {
      throw new Error(`清理登录退出标记失败: ${(e2.message || e2).toString().slice(0, 200)}`);
    }
  }
}

/**
 * 兼容旧版账号备份：把 HelloBuddy/accounts 中尚未存在于 WorkDaddy 的账号复制过来。
 * 只对平台默认 WorkDaddy 目录执行，显式自定义数据目录不做隐式迁移。
 * 源目录和文件均保留，重复调用幂等。
 */
function migrateLegacyDataDir(dataDir, log = () => {}) {
  // 旧版 HelloBuddy 目录仅存在于 macOS；其他平台直接跳过（LEGACY_DATA_DIR 为 null）
  if (!LEGACY_DATA_DIR || !samePath(dataDir, PLATFORM_DATA_DIR)) {
    return { migrated: 0, skipped: 0, source: null, target: dataDir };
  }

  const sourceAccounts = accountsDir(LEGACY_DATA_DIR);
  if (!fs.existsSync(sourceAccounts)) {
    return { migrated: 0, skipped: 0, source: LEGACY_DATA_DIR, target: dataDir };
  }

  let names;
  try {
    names = fs
      .readdirSync(sourceAccounts)
      .filter((name) => name.endsWith('.info') && !name.endsWith('.tmp'));
  } catch (_) {
    return { migrated: 0, skipped: 0, source: LEGACY_DATA_DIR, target: dataDir };
  }

  const targetAccounts = accountsDir(dataDir);
  fs.mkdirSync(targetAccounts, { recursive: true, mode: 0o700 });
  let migrated = 0;
  let skipped = 0;
  for (const name of names) {
    const source = path.join(sourceAccounts, name);
    const target = path.join(targetAccounts, name);
    if (fs.existsSync(target)) {
      skipped += 1;
      continue;
    }
    try {
      fs.copyFileSync(source, target);
      fs.chmodSync(target, 0o600);
      migrated += 1;
    } catch (e) {
      log(`[migration] 迁移账号 ${name} 失败: ${e.message}`);
    }
  }
  if (migrated) {
    log(`[migration] 已从 ${LEGACY_DATA_DIR}/accounts 迁移 ${migrated} 个账号到 ${dataDir}/accounts`);
  }
  return { migrated, skipped, source: LEGACY_DATA_DIR, target: dataDir };
}

function ensureDirs(dataDir, log = () => {}) {
  migrateLegacyDataDir(dataDir, log);
  fs.mkdirSync(accountsDir(dataDir), { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dataDir, 0o700);
  } catch (_) {
    /* 已存在时可能失败，忽略 */
  }
}

/** 读取登录信息文件并抽取账号关键字段（不返回令牌内容） */
function readAuthFile(file = currentAuthFile()) {
  if (!ACTIVE_PROFILE.authFile && !process.env.WBSWITCH_AUTH_FILE) {
    throw new Error(`${ACTIVE_PROFILE.name} 没有可读取的明文认证文件`);
  }
  if (!file) throw new Error('未找到唯一的当前登录信息文件');
  const info = parseAuthFile(file, { strict: DYNAMIC_AUTH_DISCOVERY });
  if (!info) throw new Error(`auth 文件无效或不属于当前客户端: ${path.basename(file)}`);
  return info;
}

/** 更新 meta.json（uid -> nickname/uin/phone/时间）。preserveBinding：备份扫描路径
 *  不漂移「账号 -> 登录文件」绑定——auth 目录里的个性化历史存档（带时间戳）即使
 *  残留 lastLogin 标记，也不得覆盖切换路径建立的绑定关系。 */
function knownAccountIdentities(dataDir) { return readMeta(dataDir).accountIdentities || {}; }
function rememberAccountIdentity(meta, rawUid, uid) {
  if (!meta.accountIdentities || typeof meta.accountIdentities !== 'object') meta.accountIdentities = {};
  if (!Array.isArray(meta.accountIdentities[rawUid])) meta.accountIdentities[rawUid] = [];
  if (!meta.accountIdentities[rawUid].includes(uid)) meta.accountIdentities[rawUid].push(uid);
}
function updateMeta(dataDir, info, { preserveBinding = false } = {}) {
  const meta = readMeta(dataDir);
  const now = Date.now();
  const id = info.accountId || accountIdentity(info);
  rememberAccountIdentity(meta, info.rawUid || info.uid, id);
  const prev = meta.accounts[id] || {};
  let authFileName = info.authFileName || prev.authFileName || '';
  if (preserveBinding && prev.authFileName && info.authFileName && prev.authFileName !== info.authFileName) {
    authFileName = prev.authFileName;
  }
  meta.accounts[id] = {
    uid: id,
    rawUid: info.uid,
    type: info.type || '',
    enterpriseId: info.enterpriseId || '',
    nickname: wdCompatNickname(info.nickname) || wdCompatNickname(prev.nickname) || '',
    uin: info.uin || prev.uin || '',
    phone: info.phone || prev.phone || '',
    authFileName,
    authDomain: info.authDomain || prev.authDomain || '',
    authIssuer: info.authIssuer || prev.authIssuer || '',
    sort: Number.isSafeInteger(prev.sort) && prev.sort > 0 ? prev.sort : 0,
    note: typeof prev.note === 'string' ? prev.note : '',
    firstSeen: prev.firstSeen || now,
    lastSeen: now,
  };
  // 账号出现在本机（登录、迁入、切号写入）时结算设置导入暂存的备注与排序。
  settlePendingAccountSettings(meta, id, (uid) => fs.existsSync(backupPath(dataDir, uid)));
  writeMeta(dataDir, meta);
  return meta;
}

// 「凭据不可验证时不覆盖可用备份」的日志去重：备份扫描 15 秒一轮，同一目标只记一次。
let backupGuardLoggedAt = '';
let backupFreshnessLoggedAt = '';

/** 既有备份里还留着可直接发送的 token 吗？（解密不了就不算可用） */
function authBackupHasUsableCredential(file) {
  if (!file || !fs.existsSync(file)) return false;
  try {
    const existing = parseAuthFile(file, { strict: false, canonical: false });
    return !!(existing && existing.tokenUsable);
  } catch (_) {
    return false;
  }
}

/** 凭据新鲜度（只读时间字段，不返回令牌内容）；不可比较时返回 null。 */
function authCredentialFreshness(info) {
  if (!info || info.tokenUsable !== true) return null;
  const auth = info.raw && info.raw.auth && typeof info.raw.auth === 'object' ? info.raw.auth : null;
  if (!auth) return null;
  const lastRefreshTime = Number(auth.lastRefreshTime) || 0;
  const expiresAt = Number(auth.expiresAt) || 0;
  if (!lastRefreshTime && !expiresAt) return null;
  return {
    lastRefreshTime,
    expiresAt,
    hasRefresh: !!(auth.refreshToken || auth.refresh_token),
  };
}

/** 当前登录文件的凭据是否比既有备份更旧（含丢弃 refresh token 的降级）。 */
function authBackupWouldRegress(existingInfo, incomingInfo) {
  const existing = authCredentialFreshness(existingInfo);
  const incoming = authCredentialFreshness(incomingInfo);
  if (!existing || !incoming) return false;
  if (existing.lastRefreshTime > incoming.lastRefreshTime) return true;
  if (existing.lastRefreshTime === incoming.lastRefreshTime && existing.expiresAt > incoming.expiresAt) return true;
  if (existing.hasRefresh && !incoming.hasRefresh && incoming.lastRefreshTime <= existing.lastRefreshTime) return true;
  return false;
}

function backupAuthFile(dataDir, file, log = () => {}) {
  ensureAccountMigrations(dataDir);
  const info = readAuthFile(file);
  const dest = backupPath(dataDir, info.accountId);
  // 内容与既有备份逐字节一致时不再重写：CodeBuddy 原生登录态每 15s 触发一次备份，
  // 无条件 copy+rename 会持续刷盘并把日志冲成一片「已备份」（真实错误因此被淹没）。
  try {
    if (fs.existsSync(dest) && fs.readFileSync(dest).equals(fs.readFileSync(file))) {
      updateMeta(dataDir, info, { preserveBinding: true });
      return info;
    }
  } catch (_) {}
  // 取钥失败/密钥轮换时，当前登录文件对我们「不可验证」（credentialVerified=false）。
  // 这时不能拿它覆盖一份**仍可解密**的既有备份：原备份里的 refresh token 还能续期，
  // 覆盖后连切回该账号都得重新登录。只有两边都不可验证（没什么可保护）才继续写。
  if (info.credentialVerified === false && authBackupHasUsableCredential(dest)) {
    if (backupGuardLoggedAt !== dest) {
      backupGuardLoggedAt = dest;
      log(`[sync] 跳过覆盖 ${info.uid} 当前登录文件凭据不可解密 既有备份仍可用 保留旧备份`);
    }
    return info;
  }
  // 保活刷新把新凭据写进备份后，原生登录文件可能仍是刷新前的旧快照（CodeDaddy 每
  // 15 秒的 native-auth 备份就会把它回写）。旧凭据覆盖新凭据会让刚轮换的 token 当场
  // 丢失、刷新状态签名失配并反复重刷，切换过去只剩即将作废的旧 refresh token。
  // 两边都能解出有效凭据时，只允许用更新的那份覆盖备份（Issue #96）。
  try {
    if (fs.existsSync(dest)) {
      const existing = parseAuthFile(dest, { strict: false, canonical: false });
      if (authBackupWouldRegress(existing, info)) {
        if (backupFreshnessLoggedAt !== dest) {
          backupFreshnessLoggedAt = dest;
          log(`[sync] 跳过覆盖 ${info.uid} 当前登录文件凭据较旧 保留更新的备份`);
        }
        return existing;
      }
    }
  } catch (_) {}
  const tmp = dest + '.tmp';
  // [wd-compat] 密文信封原样落盘；需要查询/刷新时才在内存中解密。
  // 这样不会在 WorkDaddy 目录制造明文 token 副本，也能保留旧版明文 auth 文件。
  fs.copyFileSync(file, tmp);
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, dest);
  fs.chmodSync(dest, 0o600);
  updateMeta(dataDir, info, { preserveBinding: true });
  log(`[sync] 已备份账号 ${info.nickname || info.uid} (${info.uid}) -> ${dest}`);
  return info;
}

/** 把活动登录信息备份到 accounts/<uid>.info（原子写入，0600）。
 *  已有同名备份的账号只接受「官方权威登录位」（固定文件/当前登录位）作为更新源：
 *  auth 目录里的个性化历史存档（同 uid、老 token、残留 lastLogin 标记）不允许
 *  覆盖有效备份——否则切换会写入早已失效的旧 refresh token，导致官方身份过期
 *  （真实事故：s 账号备份曾被 2026-08-21 存档覆盖成 8-19 的 token）。 */
function backupCurrent(dataDir, log = () => {}) {
  if (!ACTIVE_PROFILE.capabilities.accounts) throw new Error(`${ACTIVE_PROFILE.name} 暂不支持账号文件备份`);
  ensureDirs(dataDir, log);
  ensureAccountMigrations(dataDir);
  const records = listAuthRecords();
  if (!records.length) throw new Error('未找到有效的登录信息文件');
  const current = resolveCurrentAuth();
  let result = null;
  let backedUp = 0;
  for (const record of records) {
    const authoritative = current.file && samePath(record.file, current.file);
    const existingBackup = fs.existsSync(backupPath(dataDir, record.accountId));
    if (existingBackup && !authoritative) continue; // 历史存档不覆盖已有备份
    const info = backupAuthFile(dataDir, record.file, log);
    backedUp += 1;
    if (!result || authoritative) result = info;
  }
  return Object.assign(result || {}, { backedUp, ambiguous: !!current.ambiguous });
}

function resolveAuthTarget(dataDir, uid, authJson) {
  const canonicalFile = resolveAuthFileNow();
  if (!DYNAMIC_AUTH_DISCOVERY) return canonicalFile;
  const meta = readMeta(dataDir);
  const record = meta.accounts[String(uid)] || {};
  const backup = authRecordFromJson(null, authJson);
  if (!backup) throw new Error('备份文件认证数据无效 拒绝切换');
  const sameChannel = (candidate) => {
    const expected = new Set([backup.authIssuer, backup.authDomain].filter(Boolean));
    return [candidate && candidate.authIssuer, candidate && candidate.authDomain]
      .some((origin) => origin && expected.has(origin));
  };
  // 官方固定登录位（workbuddy-desktop.info / workbuddy-desktop-ai.info）是官方实际
  // 读取的当前登录文件。它存在时，所有显式切换一律写这里——个性化历史存档（带时间戳
  // 的 info）只是官方多账号机制的存档，写了官方也不读。切换后 updateMeta 会同步修正
  // 「账号 -> 登录文件」绑定，历史上被备份扫描漂移到旧文件的记录在此自愈。
  if (canonicalFile && !isLogoutMarkerActive(canonicalFile) && parseAuthFile(canonicalFile)) return canonicalFile;
  const targetName = safeAuthFileName(record.authFileName) ? record.authFileName : '';
  if (targetName) {
    // 5.13 迁移后固定文件名不变，新位置就是 <数据根>/auth/；历史存档仍在旧目录。
    const target = path.join(path.dirname(canonicalFile), targetName);
    const allowed = authSearchDirs();
    if (!allowed.some((dir) => sameDirectory(path.dirname(path.resolve(target)), dir))) throw new Error('登录文件目标路径无效');
    // 官方已退出（.logged-out 生效）的残留登录文件不是有效当前会话，显式切号可直接覆盖
    // 并清除退出标记；其余存在但解析失败的文件仍拒绝覆盖。
    const existing = fs.existsSync(target) && !isLogoutMarkerActive(target) ? parseAuthFile(target) : null;
    if (fs.existsSync(target) && !existing && !isLogoutMarkerActive(target)) throw new Error('登录文件目标不是当前客户端的有效认证文件 拒绝覆盖');
    if (existing && !sameChannel(existing)) throw new Error('登录文件目标属于其他认证通道 拒绝覆盖');
    return target;
  }
  const records = listAuthRecords();
  const matching = records.filter((item) => item.accountId === String(uid));
  if (matching.length === 1) return matching[0].file;
  const channelMatches = records.filter(sameChannel);
  const canonical = channelMatches.find((item) => canonicalFile && samePath(item.file, canonicalFile));
  if (canonical) return canonical.file;
  if (channelMatches.length === 1) return channelMatches[0].file;
  const legacyRecord = String(record.accountId || record.uid || '') === String(uid) &&
    !record.authFileName && !record.authDomain && !record.authIssuer;
  // legacy 账号（动态发现上线前备份）没有属于自己的文件记录，其唯一正确的落点就是
  // 官方固定登录文件（AUTH_FILE）；无论该文件当前是否被占用，用户显式切换即意图覆盖。
  if (legacyRecord && canonicalFile) return canonicalFile;
  throw new Error('账号缺少已确认的登录文件名 拒绝猜测写入目标');
}

const RESERVED_ACCOUNT_UIDS = new Set(['__proto__', 'prototype', 'constructor']);
const PENDING_NOTES_LIMIT = 2000;
function validAccountUid(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !RESERVED_ACCOUNT_UIDS.has(value);
}
function pendingNotesOf(meta) {
  if (!meta.pendingAccountNotes || typeof meta.pendingAccountNotes !== 'object' || Array.isArray(meta.pendingAccountNotes)) return null;
  return meta.pendingAccountNotes;
}
function dropPendingNote(meta, uid) {
  const pending = pendingNotesOf(meta);
  if (!pending || !Object.prototype.hasOwnProperty.call(pending, uid)) return false;
  delete pending[uid];
  if (!Object.keys(pending).length) delete meta.pendingAccountNotes;
  return true;
}
/** 账号出现时结算暂存的备注与排序：只在该账号还没有备注时套用备注；
 *  排序按暂存顺序把已出现账号排在前面，其余账号保持原 sort 顺序。 */
function settlePendingAccountSettings(meta, uid, accountExists) {
  const pending = pendingNotesOf(meta);
  if (pending && Object.prototype.hasOwnProperty.call(pending, uid)) {
    const entry = pending[uid];
    delete pending[uid];
    if (!Object.keys(pending).length) delete meta.pendingAccountNotes;
    const note = entry && typeof entry === 'object' && typeof entry.note === 'string' ? entry.note.slice(0, 2000) : '';
    const record = meta.accounts[uid] || {};
    if (note && !(typeof record.note === 'string' && record.note.trim())) {
      meta.accounts[uid] = Object.assign({}, record, { uid, note });
    }
  }
  const order = meta.pendingAccountOrder;
  if (!order || !['expiry', 'fixed'].includes(order.mode) || !Array.isArray(order.uids) || !order.uids.includes(uid)) return;
  const remaining = order.uids.filter(validAccountUid);
  const present = remaining.filter((id) => accountExists(id));
  if (!present.length) return;
  const presentSet = new Set(present);
  const rest = Object.keys(meta.accounts)
    .filter((id) => validAccountUid(id) && !presentSet.has(id) && accountExists(id))
    .sort((left, right) => {
      const a = Number(meta.accounts[left] && meta.accounts[left].sort) || 0;
      const b = Number(meta.accounts[right] && meta.accounts[right].sort) || 0;
      const av = a > 0 ? a : Number.MAX_SAFE_INTEGER;
      const bv = b > 0 ? b : Number.MAX_SAFE_INTEGER;
      return av === bv ? 0 : av - bv;
    });
  for (const record of Object.values(meta.accounts)) {
    if (record && typeof record === 'object') delete record.sort;
  }
  let sort = 0;
  for (const id of present.concat(rest)) {
    meta.accounts[id] = Object.assign({}, meta.accounts[id], { sort: ++sort });
  }
  meta.accountOrderMode = order.mode;
  const left = remaining.filter((id) => !presentSet.has(id));
  if (left.length) order.uids = left; else delete meta.pendingAccountOrder;
}

/** 账号展示顺序保存在 profile 元数据中，不改写登录备份格式。0 表示未排序，排在末尾。 */
function getAccountOrder(dataDir) {
  return { mode: readMeta(dataDir).accountOrderMode === 'fixed' ? 'fixed' : 'expiry' };
}

function setAccountOrder(dataDir, value) {
  if (!value || !['expiry', 'fixed'].includes(value.mode) || !Array.isArray(value.uids) ||
      value.uids.length > 10000 || value.uids.some(uid => typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid) || ['__proto__', 'prototype', 'constructor'].includes(uid)) ||
      new Set(value.uids).size !== value.uids.length) throw new Error('无效的账号排序设置');
  const current = new Set(listAccounts(dataDir).map(account => account.uid));
  const meta = readMeta(dataDir);
  for (const account of Object.values(meta.accounts)) {
    if (account && typeof account === 'object') delete account.sort;
  }
  let sort = 0;
  for (const uid of value.uids) {
    if (!current.has(uid)) continue; // 弹窗打开后删除的账号不能复活。
    meta.accounts[uid] = Object.assign({}, meta.accounts[uid], { sort: ++sort });
  }
  meta.accountOrderMode = value.mode;
  delete meta.pendingAccountOrder; // 用户显式调整排序优先于导入暂存的顺序。
  writeMeta(dataDir, meta);
  return getAccountOrder(dataDir);
}

/** 设置导入的账号排序：现有账号按导出顺序排在前面、其余现有账号保持原顺序；
 *  本机还没有的账号存入 pendingAccountOrder，等账号出现时自动落位。 */
function applyImportedAccountOrder(dataDir, order) {
  if (!order || typeof order !== 'object' || !['expiry', 'fixed'].includes(order.mode) || !Array.isArray(order.uids)) {
    return { applied: false, pending: 0 };
  }
  const clean = [];
  const seen = new Set();
  for (const raw of order.uids.slice(0, 10000)) {
    const uid = typeof raw === 'string' ? raw.trim() : '';
    if (!validAccountUid(uid) || seen.has(uid)) continue;
    seen.add(uid);
    clean.push(uid);
  }
  const accounts = listAccounts(dataDir);
  const existing = new Set(accounts.map((account) => String(account.uid)));
  const present = clean.filter((uid) => existing.has(uid));
  const missing = clean.filter((uid) => !existing.has(uid));
  const presentSet = new Set(present);
  const rest = accounts
    .filter((account) => !presentSet.has(account.uid))
    .slice()
    .sort((a, b) => {
      const av = Number(a.sort) > 0 ? Number(a.sort) : Number.MAX_SAFE_INTEGER;
      const bv = Number(b.sort) > 0 ? Number(b.sort) : Number.MAX_SAFE_INTEGER;
      return av === bv ? 0 : av - bv;
    })
    .map((account) => String(account.uid));
  const result = setAccountOrder(dataDir, { mode: order.mode, uids: present.concat(rest) });
  if (missing.length) {
    const meta = readMeta(dataDir);
    meta.pendingAccountOrder = { mode: order.mode, uids: missing, at: Date.now() };
    writeMeta(dataDir, meta);
  }
  return { applied: true, mode: result.mode, pending: missing.length };
}

/** 备注仅写入当前 profile 的元数据，保留认证备份和其他账号设置。 */
function setAccountNote(dataDir, value) {
  if (!value || !validAccountUid(value.uid)) throw new Error('无效的账号');
  if (typeof value.note !== 'string' || value.note.length > 2000) throw new Error('备注不能超过 2000 个字符');
  if (!fs.existsSync(backupPath(dataDir, value.uid))) throw new Error('账号不存在或已删除');
  const meta = readMeta(dataDir);
  meta.accounts[value.uid] = Object.assign({}, meta.accounts[value.uid], { note: value.note });
  dropPendingNote(meta, value.uid); // 用户手工保存备注优先于导入暂存。
  writeMeta(dataDir, meta);
  return { uid: value.uid, note: value.note };
}

/** 校验并裁剪前端提交的通用偏好，只接受白名单字段，避免任意本地键写入导出文件。 */
function normalizeSyncPreferences(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  if (input.language === 'zh' || input.language === 'en') out.language = input.language;
  for (const key of ['accountMask', 'accountNoteHover', 'growthPlanHover', 'creditDetailHover', 'tokenDetailHover']) {
    if (typeof input[key] === 'boolean') out[key] = input[key];
  }
  return out;
}

/** 备注合并：把设置导出里的账号备注合并到本机已有账号，不碰任何登录凭据；
 *  本机没有的账号把备注按 uid 暂存到 meta.pendingAccountNotes，等账号登录或迁入后自动套用。
 *  options.keepLocal 保留本机已有备注，options.dryRun 只计算变更明细不落盘。 */
function applyAccountNotes(dataDir, notes, options) {
  const keepLocal = !!(options && options.keepLocal === true);
  const dryRun = !!(options && options.dryRun === true);
  const list = Array.isArray(notes) ? notes : [];
  const accounts = listAccounts(dataDir);
  const existing = new Set(accounts.map((account) => String(account.uid)));
  const accountByUid = new Map(accounts.map((account) => [String(account.uid), account]));
  const meta = readMeta(dataDir);
  const applied = [];
  const kept = [];
  const details = [];
  const seen = new Set();
  const pendingSeen = new Set();
  let skipped = 0;
  let pending = 0;
  let dirty = false;
  const now = Date.now();
  for (const item of list) {
    const uid = String(item && item.uid || '').trim();
    if (!validAccountUid(uid)) continue;
    if (!existing.has(uid)) {
      skipped += 1;
      const note = typeof item.note === 'string' ? item.note.slice(0, 2000) : '';
      let map = pendingNotesOf(meta);
      if (!note) {
        // 最新导出里该账号没有备注：清掉旧暂存，避免过时备注以后突然冒出来。
        if (map && Object.prototype.hasOwnProperty.call(map, uid)) {
          delete map[uid];
          if (!Object.keys(map).length) delete meta.pendingAccountNotes;
          dirty = true;
        }
        details.push({ uid, action: 'skipped', before: '', after: '' });
        continue;
      }
      if (!map) {
        meta.pendingAccountNotes = {};
        map = meta.pendingAccountNotes;
        dirty = true;
      }
      const hasEntry = Object.prototype.hasOwnProperty.call(map, uid);
      if (!hasEntry && Object.keys(map).length >= PENDING_NOTES_LIMIT) {
        details.push({ uid, action: 'skipped', before: '', after: note });
        continue;
      }
      map[uid] = { note, at: now };
      dirty = true;
      if (!pendingSeen.has(uid)) { pendingSeen.add(uid); pending += 1; }
      details.push({ uid, action: 'pending', before: '', after: note });
      continue;
    }
    const prev = meta.accounts[uid] || {};
    const account = accountByUid.get(uid) || {};
    const prevNote = typeof prev.note === 'string' ? prev.note : '';
    const note = typeof item.note === 'string' ? item.note.slice(0, 2000) : prevNote;
    const base = {
      uid,
      nickname: typeof account.nickname === 'string' ? account.nickname : '',
      phone: typeof account.phone === 'string' ? account.phone : '',
      before: prevNote,
      after: note,
    };
    if (keepLocal && prevNote.trim() && note !== prevNote) {
      kept.push(uid);
      details.push({ ...base, action: 'keep' });
      if (!dryRun && dropPendingNote(meta, uid)) dirty = true;
      continue;
    }
    const action = prevNote === note ? 'unchanged' : (prevNote.trim() ? 'overwrite' : 'create');
    details.push({ ...base, action });
    if (!dryRun) {
      meta.accounts[uid] = Object.assign({}, prev, { uid, note });
      if (dropPendingNote(meta, uid)) dirty = true;
      dirty = true;
    }
    if (!seen.has(uid)) { seen.add(uid); applied.push(uid); }
  }
  if (!dryRun && (dirty || applied.length)) writeMeta(dataDir, meta);
  return { applied, skipped, pending, kept, details };
}

/** 列出所有已备份账号（直接读备份文件提取展示字段，按最近刷新时间倒序） */
// 迁移与读取解耦：迁移只在新进程第一次读取时执行，避免每次 listAccounts 都解析全部账号文件。
let accountMigrationsFor = '';
function ensureAccountMigrations(dataDir) {
  const key = path.resolve(dataDir);
  if (accountMigrationsFor === key) return;
  migrateLegacyDataDir(dataDir);
  migrateAccountIdentities(dataDir);
  accountMigrationsFor = key;
}

// accounts 目录与 meta.json 的 mtime/size 签名：原子替换会改变目录 mtime，内容变化会改变 meta。
// 5 分钟兜底 TTL 防止少数非原子写入或外部工具直接改文件时长期返回旧数据。
const LIST_ACCOUNTS_CACHE_MS = 5 * 60 * 1000;
let listAccountsCache = { key: '', at: 0, list: null };
function listAccountsSignature(dataDir) {
  let signature = '';
  try {
    const stat = fs.statSync(accountsDir(dataDir));
    signature += stat.mtimeMs + ':' + stat.size;
  } catch (_) { signature += 'missing'; }
  try {
    const stat = fs.statSync(metaFile(dataDir));
    signature += '|' + stat.mtimeMs + ':' + stat.size;
  } catch (_) { signature += '|missing'; }
  return signature;
}
function cloneAccountList(list) {
  return list.map((item) => ({ ...item }));
}

function listAccounts(dataDir) {
  if (!ACTIVE_PROFILE.capabilities.accounts) return [];
  ensureAccountMigrations(dataDir);
  const dir = accountsDir(dataDir);
  const signature = listAccountsSignature(dataDir);
  if (listAccountsCache.key === signature && listAccountsCache.list &&
      Date.now() - listAccountsCache.at < LIST_ACCOUNTS_CACHE_MS) {
    return cloneAccountList(listAccountsCache.list);
  }
  let names = [];
  try {
    names = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.info') && !f.endsWith('.tmp'));
  } catch (_) {
    /* 目录不存在 */
  }
  const orderMeta = readMeta(dataDir);
  const pendingNotes = pendingNotesOf(orderMeta);
  const list = names.map((n) => {
    const uid = n.replace(/\.info$/, '');
    const metaEntry = orderMeta.accounts[uid] && typeof orderMeta.accounts[uid] === 'object' ? orderMeta.accounts[uid] : {};
    const savedSort = metaEntry.sort;
    const savedNote = typeof metaEntry.note === 'string' ? metaEntry.note : '';
    const pendingEntry = pendingNotes && Object.prototype.hasOwnProperty.call(pendingNotes, uid) ? pendingNotes[uid] : null;
    const pendingNote = pendingEntry && typeof pendingEntry === 'object' && typeof pendingEntry.note === 'string' ? pendingEntry.note : '';
    const item = {
      uid,
      sort: Number.isSafeInteger(savedSort) && savedSort > 0 ? savedSort : 0,
      note: savedNote || pendingNote,
      nickname: '',
      phone: '',
      uin: '',
      tokenExpiresAt: null,
      refreshExpiresAt: null,
      lastRefreshTime: null,
      lastSeen: null,
      authValid: false,
      // 凭据是「本地能读」还是「本地读不出」：后者不代表账号过期，宿主仍可能在线。
      credentialVerified: false,
      tokenUsable: false,
    };
    try {
      const j = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))); // [wd-compat]
      const parsed = parseAuthJson(j);
      item.authValid = !!parsed;
      item.credentialVerified = !!(parsed && parsed.credentialVerified);
      item.tokenUsable = !!(parsed && parsed.tokenUsable);
      const acct = j.account || (Array.isArray(j.accounts) && j.accounts[0]);
      if (acct) {
        item.nickname = wdCompatNickname(acct.nickname);
        item.phone = wdCompatText(acct.phoneNumber);
        item.uin = typeof acct.uin === 'string' || typeof acct.uin === 'number' ? acct.uin : '';
        item.rawUid = String(acct.uid || uid);
        item.enterpriseId = String(acct.enterpriseId || '').trim();
        item.type = typeof acct.type === 'string' ? acct.type : '';
        item.enterpriseName = typeof acct.enterpriseName === 'string' ? acct.enterpriseName.trim() : '';
      }
      if (j.auth) {
        item.tokenExpiresAt = j.auth.expiresAt || null;
        item.refreshExpiresAt = j.auth.refreshExpiresAt || null;
        item.lastRefreshTime = j.auth.lastRefreshTime || null;
        const tokenPhone = wdCompatTokenPhone(wdCompatAuthToken(j.auth));
        if (tokenPhone) item.phone = tokenPhone;
      }
    } catch (_) {
      /* 文件损坏则显示空字段 */
    }
    // [wd-compat] 备份里的昵称取不到（信封解不开、字段缺失或文件损坏）时回落到
    // meta 里记录过的真实昵称；占位串「(已加密)」不能当昵称写进卡片。
    if (!item.nickname) item.nickname = wdCompatNickname(metaEntry.nickname);
    return item;
  });
  list.sort(
    (a, b) => (b.lastRefreshTime || 0) - (a.lastRefreshTime || 0)
  );
  listAccountsCache = { key: signature, at: Date.now(), list };
  return cloneAccountList(list);
}

/** 备份账号昵称被同步回写后立即失效列表缓存，避免 5 分钟窗口内仍读旧值。 */
function invalidateAccountsCache() {
  listAccountsCache = { key: '', at: 0, list: null };
}

/** 删除 auth 目录中属于该 uid 的全部登录文件（官方固定文件 + 带时间戳的历史存档）。
 *  只删 listAuthRecords 能发现（parseAuthFile 可解析并匹配）的记录，确保之后的
 *  backupCurrent 扫描不会再把这个账号重新备份回来——这是「删除账号重启后又出现」
 *  的根因：删除只清了 backups 目录，auth 目录里残留的存档会在下一次扫描时复活账号。 */
function deleteAuthFilesForUid(uid, log = () => {}) {
  if (!AUTH_FILE) return { removed: 0 };
  if (!DYNAMIC_AUTH_DISCOVERY) {
    const file = resolveAuthFileNow();
    const record = parseAuthFile(file, { strict: false });
    if (record && record.accountId === uid && fs.existsSync(file)) {
      fs.unlinkSync(file);
      log(`[delete] 已删除固定登录文件 ${path.basename(file)}`);
      return { removed: 1 };
    }
    return { removed: 0 };
  }
  let removed = 0;
  for (const dir of authSearchDirs()) {
    let names;
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of names) {
      if (!safeAuthFileName(name)) continue;
      const file = path.join(dir, name);
      const record = parseAuthFile(file);
      if (record && record.accountId === uid && fs.existsSync(file)) {
        try {
          fs.unlinkSync(file);
          removed += 1;
        } catch (e) {
          log(`[delete] 删除认证存档 ${name} 失败: ${e.message}`);
        }
      }
    }
  }
  return { removed };
}

/** 记录当前登录文件及同目录历史登录文件的原字节，供临时切号后完整恢复登录态。 */
function snapshotAuthFile() {
  const files = [];
  const seen = new Set();
  const capture = (file) => {
    if (!file || seen.has(file)) return;
    seen.add(file);
    try {
      files.push({ file, bytes: fs.readFileSync(file) });
    } catch (_) {
      files.push({ file, bytes: null });
    }
  };
  for (const dir of authSearchDirs()) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of names) {
      if (safeAuthFileName(name)) capture(path.join(dir, name));
    }
  }
  const active = resolveAuthFileNow();
  if (active) capture(active);
  return { file: active || '', bytes: files.find((item) => item.file === active)?.bytes || null, files };
}

/** 恢复 snapshotAuthFile 记录的原字节；临时切号新建的登录文件按 uid 清理。 */
function restoreAuthSnapshot(snapshot, options = {}) {
  if (!snapshot) return { restored: false, file: '' };
  const entries = Array.isArray(snapshot.files) && snapshot.files.length
    ? snapshot.files
    : (snapshot.file ? [{ file: snapshot.file, bytes: snapshot.bytes }] : []);
  const originals = new Map();
  let failed = 0;
  for (const item of entries) {
    if (!item || !item.file) continue;
    originals.set(path.resolve(item.file), item);
    try {
      if (item.bytes) {
        const tmp = item.file + '.wbswitch.restore.tmp';
        fs.writeFileSync(tmp, item.bytes, { mode: 0o600 });
        fs.renameSync(tmp, item.file);
        try { fs.chmodSync(item.file, 0o600); } catch (_) {}
      } else {
        try { fs.unlinkSync(item.file); } catch (error) {
          if (!error || error.code !== 'ENOENT') throw error;
        }
      }
    } catch (_) {
      failed += 1;
    }
  }
  // 切换目标账号时官方可能新建了登录文件。它们不在快照里，恢复后必须清掉，
  // 否则会比原登录文件更新，导致「已经恢复」但 currentAccount 仍指向临时账号。
  // 原本未登录时 snapshot.files 为空，这一步同样必须执行，否则临时账号会被留在登录位。
  const removeUids = new Set((options.removeUids || []).map((uid) => String(uid)));
  if (removeUids.size) {
    for (const dir of authSearchDirs()) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch (_) { continue; }
      for (const name of names) {
        if (!safeAuthFileName(name)) continue;
        const file = path.join(dir, name);
        if (originals.has(path.resolve(file))) continue;
        const record = parseAuthFile(file, { strict: false });
        if (record && removeUids.has(String(record.accountId))) {
          try { fs.unlinkSync(file); } catch (_) {}
        }
      }
    }
  }
  return { restored: failed === 0, file: snapshot.file || '', failed };
}

/** 永久删除某个账号的备份文件（不影响当前登录） */
function deleteAccount(dataDir, uid, log = () => {}) {
  if (!ACTIVE_PROFILE.capabilities.accounts) throw new Error(`${ACTIVE_PROFILE.name} 暂不支持账号切换`);
  // 防御：面板已对当前登录账号隐藏删除按钮；走到这里说明状态异常，
  // 拒绝直接删官方正在读取的登录位（删了 WorkBuddy 也会重新写回，删不干净）。
  const current = resolveCurrentAuth();
  if (current.file && !current.ambiguous) {
    const record = parseAuthFile(current.file, { strict: false });
    if (record && record.accountId === uid) {
      throw new Error('不能删除当前登录的账号 请先退出登录或切换到其他账号');
    }
  }
  migrateLegacyDataDir(dataDir);
  // 关键：先清掉 auth 目录里该 uid 的全部登录文件（固定文件 + 历史存档），
  // 否则 backupCurrent 的下一次扫描会把账号重新备份回来（删除后复活的根因）。
  const authResult = deleteAuthFilesForUid(uid, log);
  const files = [backupPath(dataDir, uid)];
  // 旧版 HelloBuddy 目录仍会在每次启动时迁移缺失的账号备份。删除新目录
  // 的文件后若留下旧源文件，下一次 daemon 启动就会把账号重新复制回来。
  if (LEGACY_DATA_DIR && samePath(dataDir, PLATFORM_DATA_DIR)) {
    files.push(backupPath(LEGACY_DATA_DIR, uid));
  }
  let deletedFile = false;
  for (const file of files) {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      deletedFile = true;
    }
  }
  const mf = metaFile(dataDir);
  try {
    const meta = JSON.parse(fs.readFileSync(mf, 'utf8'));
    if (meta.accounts && meta.accounts[uid]) {
      delete meta.accounts[uid];
      fs.writeFileSync(mf, JSON.stringify(meta, null, 2), { mode: 0o600 });
    }
  } catch (_) {
    /* meta 不存在则忽略 */
  }
  return { deleted: deletedFile, uid, authFilesRemoved: authResult.removed };
}

function switchAuthTime(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.round(number < 1e11 ? number * 1000 : number);
}
function switchAuthTokenText(auth, camel, snake) {
  const source = auth && typeof auth === 'object' ? auth : {};
  if (typeof source[camel] === 'string') return source[camel];
  if (typeof source[snake] === 'string') return source[snake];
  return '';
}
function switchCredentialSame(a, b) {
  const ra = switchAuthTokenText(a, 'refreshToken', 'refresh_token');
  const rb = switchAuthTokenText(b, 'refreshToken', 'refresh_token');
  if (ra || rb) return ra === rb;
  return switchAuthTokenText(a, 'accessToken', 'access_token') === switchAuthTokenText(b, 'accessToken', 'access_token');
}
function switchAuthNewer(a, b) {
  const aRefresh = switchAuthTime(a && (a.lastRefreshTime || a.last_refresh_time));
  const bRefresh = switchAuthTime(b && (b.lastRefreshTime || b.last_refresh_time));
  if (aRefresh !== bRefresh) return aRefresh > bRefresh;
  const aExp = switchAuthTime(a && (a.expiresAt || a.expires_at));
  const bExp = switchAuthTime(b && (b.expiresAt || b.expires_at));
  return aExp > bExp;
}
function switchCredentialFingerprint(auth) {
  const refresh = switchAuthTokenText(auth, 'refreshToken', 'refresh_token');
  const access = switchAuthTokenText(auth, 'accessToken', 'access_token');
  const seed = refresh || access;
  if (!seed) return '';
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24);
}
/** 直接调 lib.switchTo 的遗留脚本（scripts/switch.js）也必须遵守持久拒绝记录：
 *  已吊销的备份不能被写回宿主，否则宿主的恢复/刷新会重放死 refresh token。 */
function switchRejectionRecord(dataDir, uid, backupFile, json) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'token-refresh-state.json'), 'utf8'));
    const record = state && state.accounts && state.accounts[String(uid || '')];
    if (!record || record.authRejected !== true) return null;
    let signature = '';
    try {
      const stat = fs.statSync(backupFile);
      signature = `${stat.mtimeMs}:${stat.size}`;
    } catch (_) {}
    if (record.signature && record.signature === signature) return record;
    if (record.credentialKey) {
      const key = switchCredentialFingerprint(json && json.auth);
      // 读不出指纹时保守保持拒绝，不能把可能已吊销的备份写回宿主。
      if (!key || key === record.credentialKey) return record;
      return null;
    }
    // 旧版本拒绝记录没有凭据指纹：签名变化无法证明已换新链，保守保持拒绝；
    // 新登录/接回新链时 daemon 会清掉这条记录（clearTokenRejected/rememberTokenRefreshSuccess）。
    return record;
  } catch (_) { return null; }
}

/** 切换登录账号：把备份文件复制回登录信息文件（先校验 uid 匹配） */
function switchTo(dataDir, uid, log = () => {}) {
  if (!ACTIVE_PROFILE.capabilities.accounts) throw new Error(`${ACTIVE_PROFILE.name} 暂不支持账号切换`);
  migrateLegacyDataDir(dataDir, log);
  migrateAccountIdentities(dataDir);
  // 不再用「当前 auth 目录是否 ambiguous」一票否决：切换写入的目标文件由
  // resolveAuthTarget 精确决定（meta.json 记录 / 唯一 uid 匹配），目标无法唯一
  // 确定时它自己会拒绝，避免历史 lastLogin 残留导致已登录账号切不回去。
  const src = backupPath(dataDir, uid);
  if (!fs.existsSync(src)) {
    throw new Error(`未找到账号 ${uid} 的备份文件`);
  }
  const raw = fs.readFileSync(src, 'utf8');
  const json = wdCompatDecryptAuthJson(JSON.parse(raw)); // [wd-compat] 校验前解密；写回仍用 raw 原字节
  const acct = json.account || (Array.isArray(json.accounts) && json.accounts[0]);
  if (!acct || accountIdentity(acct) !== uid) {
    throw new Error('备份文件校验失败 uid 不匹配 已中止切换');
  }
  const rejectedRecord = switchRejectionRecord(dataDir, uid, src, json);
  if (rejectedRecord) {
    const error = new Error('该账号凭据已被服务端吊销 请重新登录该账号');
    error.code = 'ACCOUNT_CREDENTIAL_REVOKED';
    throw error;
  }
  // 有意不在这里校验 token 能否解密：本地取不到 at-rest 密钥 ≠ 宿主读不懂这份备份。
  // 加上「token 必须可解」前置检查，会让取钥失败期间连账号切换都做不了。
  // 真正需要明文 token 的操作（发起会话、签到、刷新、导出）各自在取用处报错。
  const target = resolveAuthTarget(dataDir, uid, json);
  if (!target) throw new Error('未找到该账号已记录的登录文件名 拒绝猜测写入目标');
  // 同账号的登录位若已经在用一份更新/不同的凭据（宿主刚刷新换发、或 CLI 持有新链），
  // 旧备份覆盖回去会让刚轮换的 refresh token 当场作废并触发复用检测吊销整链。
  try {
    if (fs.existsSync(target)) {
      const live = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(target, 'utf8')));
      const liveAcct = live && (live.account || (Array.isArray(live.accounts) && live.accounts[0]));
      if (liveAcct && accountIdentity(liveAcct) === uid) {
        const liveAuth = live.auth && typeof live.auth === 'object' ? live.auth : {};
        const backupAuth = json.auth && typeof json.auth === 'object' ? json.auth : {};
        if (!switchCredentialSame(liveAuth, backupAuth) && switchAuthNewer(liveAuth, backupAuth)) {
          const error = new Error('当前登录位已在使用该账号的更新凭据 已取消用旧备份覆盖');
          error.code = 'ACCOUNT_CREDENTIAL_CONFLICT';
          throw error;
        }
      }
    }
  } catch (error) {
    if (error && error.code === 'ACCOUNT_CREDENTIAL_CONFLICT') throw error;
  }
  const tmp = target + '.wbswitch.tmp';
  try {
    fs.writeFileSync(tmp, raw, { mode: 0o600 });
    fs.renameSync(tmp, target);
    fs.chmodSync(target, 0o600);
  } catch (e) {
    // 沙箱环境（如从 WorkBuddy 托管后台运行）直接写系统目录会 EPERM。
    // macOS 回退：osascript 委托 GUI 会话复制（不涉及内容转义，只传路径）。
    // Windows：目录在 %LOCALAPPDATA% 用户可写区；Linux：目录在 ~/.local/share 用户可写区。
    // 后两者直写失败即如实报错，不走 osascript（该命令在 Linux 上不存在）。
    if (!IS_MAC) {
      throw new Error(
        `写入登录文件失败(${e.code || ''}): ${(e.message || e).toString().slice(0, 200)}`
      );
    }
    log(`[switch] 直写失败(${e.code}) 改用 osascript 委托写入`);
    const bridge = path.join(dataDir, '.auth-switch-bridge.tmp');
    const authBridge = target + '.wbswitch.tmp';
    const bridgeQ = bridge.replace(/"/g, '\\"');
    const authQ = target.replace(/"/g, '\\"');
    const tmpQ = authBridge.replace(/"/g, '\\"');
    try {
      // 1) 本进程写 bridge（数据目录可写）
      fs.writeFileSync(bridge, raw, { mode: 0o600 });
      // 2) osascript 委托：bridge -> auth 目录
      const script = `do shell script "cp \\"${bridgeQ}\\" \\"${tmpQ}\\" && mv \\"${tmpQ}\\" \\"${authQ}\\" && chmod 600 \\"${authQ}\\" && rm -f \\"${bridgeQ}\\" && echo OK"`;
      const { execFileSync } = require('child_process');
      execFileSync('osascript', ['-e', script], { timeout: 15000, stdio: 'pipe' });
    } catch (e2) {
      try { fs.unlinkSync(bridge); } catch (_) {}
      throw new Error(`写入登录文件失败: ${(e2.message || e2).toString().slice(0, 200)}`);
    }
  }
  // Legacy call shape retained for source-compatible launchers: retireLogoutMarker(log);
  retireLogoutMarker(log, target);
  updateMeta(dataDir, {
    uid: String(acct.uid),
    type: acct.type,
    enterpriseId: acct.enterpriseId,
    nickname: wdCompatText(acct.nickname),
    uin: typeof acct.uin === 'string' || typeof acct.uin === 'number' ? acct.uin : '',
    phone: wdCompatText(acct.phoneNumber),
    authFileName: path.basename(target),
    authDomain: normalizeAuthDomain(json.auth && json.auth.domain),
    authIssuer: tokenIssuerOrigin(json.auth && (json.auth.accessToken || json.auth.access_token)),
  });
  const switchName = wdCompatText(acct.nickname) || uid;
  log(`[switch] 已切换登录账号为 ${switchName} (${uid})`);
  return { uid, rawUid: String(acct.uid), type: acct.type, enterpriseId: acct.enterpriseId, nickname: wdCompatText(acct.nickname), uin: typeof acct.uin === 'string' || typeof acct.uin === 'number' ? acct.uin : '', authFile: target };
}

module.exports = {
  isWbEncryptedEnvelope, // [wd-compat]
  wdCompatExeCandidates, // [wd-compat]
  wdCompatWindowsExeCandidates, // [wd-compat]
  wdCompatInstallRootForBinary, // [wd-compat]
  wdCompatContainsEncryptedFields, // [wd-compat]
  wdCompatText, // [wd-compat]
  wdCompatNickname, // [wd-compat]
  wdCompatAuthToken, // [wd-compat]
  wdCompatTokenPhone, // [wd-compat]
  wdCompatHasAuthCredential, // [wd-compat]
  normalizeAccountImportJson, // [wd-compat]
  wdCompatDecryptAuthJson, // [wd-compat]
  wdCompatEncryptAuthJson, // [wd-compat]
  wdCompatSealField, // [wd-compat] 按信封格式加密单个字段（诊断/测试用）
  wdCompatPlaintextCredentialFallback, // [wd-compat] 取钥失败时的明文凭据只读降级
  resolveAuthFileNow, // [wd-compat] 5.13 auth/ 迁移后的当前登录位
  wdCompatKeyState, // [wd-compat] 取钥与解密诊断（不含密钥内容）
  wdCompatShouldRefreshKey, // [wd-compat] 密钥轮换策略（纯函数）
  setWdCompatLogSink, // [wd-compat] daemon 注入主日志
  getAccountOrder,
  setAccountOrder,
  applyImportedAccountOrder,
  setAccountNote,
  normalizeSyncPreferences,
  applyAccountNotes,
  AUTH_FILE,
  authDir,
  safeAuthFileName,
  normalizeAuthDomain,
  tokenIssuerOrigin,
  isAllowedAuthOrigin,
  isOtherRegionAuthOrigin,
  authRecordFromJson,
  parseAuthJson,
  parseAuthFile,
  authBackupHasUsableCredential,
  listAuthRecords,
  resolveCurrentAuth,
  resolveAuthRecords,
  authResolutionSummary,
  resolveLogoutAuth,
  currentAuthFile,
  resolveAuthTarget,
  ACTIVE_PROFILE,
  defaultDataDir,
  migrateLegacyDataDir,
  accountsDir,
  metaFile,
  checkinDisplayValue,
  logFile,
  backupPath,
  migrateAccountIdentities,
  knownAccountIdentities,
  backupAuthFile,
  retireLogoutMarker,
  ensureDirs,
  readAuthFile,
  updateMeta,
  canonicalWorkspace,
  buildSpaceIndex,
  emptySpaceIndex,
  resolveSessionSpace,
  spacePathKey,
  readAutoCopyConfig,
  invalidateAutoCopyConfigCache,
  getAutoCopyConfigStats,
  getAutoCopyRules,
  dedupeAutoCopySessionRows,
  readSharedSessionPool,
  writeSharedSessionPool,
  setAutoCopyRule,
  setAutoCopyAllSessions,
  setAutoCopySettings,
  setAutoCopyMode,
  setAutoCopyTargets,
  resolveAutoCopyTargets,
  autoCopyTargetAllows,
  isAutoCopySessionSelected,
  getAutoCopySession,
  getAutoCopySessionMembers,
  getAutoCopySessionMemberRecords,
  selectLatestAutoCopyMember,
  ensureAutoCopySessions,
  ensureAutoCopySession,
  normalizeAutoCopyLineages,
  mergeAutoCopyLineages,
  addAutoCopySessionMember,
  setAutoCopySessionMemberAndMapping,
  mutateAutoCopyConfig,
  removeAutoCopySessionMember,
  removeAutoCopyLineageMembers,
  pruneAutoCopyStaleEntries,
  adoptAutoCopySessions,
  moveAutoCopySession,
  removeAutoCopySession,
  removeAutoCopyAccount,
  collectLineageMembersForDelete,
  recordSessionDeletion,
  isAutoCopyTargetExcluded,
  clearAutoCopyDeletionExclusions,
  releaseSessionDeletionLineage,
  getAutoCopyMapping,
  getAutoCopyMappings,
  migrateAutoCopyTargetRevisions,
  setAutoCopyMapping,
  deleteAutoCopyMapping,
  backupCurrent,
  listAccounts,
  invalidateAccountsCache,
  switchTo,
  snapshotAuthFile,
  restoreAuthSnapshot,
  deleteAccount,
  recoverCorruptMetaFromBackup,
};
