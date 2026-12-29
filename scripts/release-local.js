#!/usr/bin/env node
'use strict';

// 本地 Windows 全量构建入口：调用 scripts/build-win-release.ps1 构建四个 Windows 产品。
// findGitBash 同时供 build-win-release.ps1 定位非 WSL 的 Git Bash。
// 发布只通过 GitHub Release，不执行任何 Gitee 同步。

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

const USAGE = [
  '用法: node scripts/release-local.js [选项]',
  '',
  '  --version <版本>     默认取 scripts/daemon.js 的 DAEMON_VERSION',
  '  --no-build           只校验版本与 Git Bash 参数，不执行构建',
  '  --git-bash <路径>    显式指定 Git Bash（默认读 GIT_BASH_PATH 或自动探测）',
  '  --help               显示本帮助',
].join('\n');

function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const options = {
    version: '',
    skipBuild: false,
    gitBashPath: env.GIT_BASH_PATH || '',
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(flag + ' 缺少取值');
      index += 1;
      return argv[index];
    };
    if (flag === '--version') options.version = next();
    else if (flag === '--skip-build' || flag === '--no-build') options.skipBuild = true;
    else if (flag === '--git-bash') options.gitBashPath = next();
    else if (flag === '--help' || flag === '-h') options.help = true;
    else throw new Error('未知参数: ' + flag);
  }
  return options;
}

function readDaemonVersion(root = ROOT) {
  const source = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8');
  const match = source.match(/const DAEMON_VERSION = '([^']+)'/);
  return match ? match[1] : '';
}

function isWslBash(candidate) {
  return /[\\/]windows[\\/](system32|sysnative|syswow64)[\\/]/i.test(candidate);
}

function listGitExecutables(env = process.env) {
  try {
    const out = execFileSync('where', ['git'], {
      encoding: 'utf8',
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return String(out || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch (_) {
    return [];
  }
}

// 定位 Git for Windows 自带的 Git Bash。不能直接用 `bash`：
// 装了 WSL 的机器上 PATH 里的 bash 会先命中 System32\bash.exe，构建脚本在 WSL 里会失败。
function findGitBash({
  env = process.env,
  exists = fs.existsSync,
  whereGit = () => listGitExecutables(env),
} = {}) {
  const seen = new Set();
  const check = (candidate) => {
    if (!candidate) return '';
    const resolved = path.resolve(String(candidate));
    const key = resolved.toLowerCase();
    if (seen.has(key)) return '';
    seen.add(key);
    if (isWslBash(resolved)) return '';
    return exists(resolved) ? resolved : '';
  };
  const direct = check(env.GIT_BASH_PATH);
  if (direct) return direct;

  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432]
    .filter(Boolean);
  for (const base of roots) {
    for (const rel of ['Git\\bin\\bash.exe', 'Git\\usr\\bin\\bash.exe']) {
      const hit = check(path.join(base, rel));
      if (hit) return hit;
    }
  }

  // where.exe 在中文安装目录下输出 GBK，Node 以 UTF-8 解码后路径变成乱码，
  // 逐级回推必然找不到 bash.exe。PATH 来自环境变量（Windows 内部是 UTF-16），
  // 中文路径不会失真，因此优先从 PATH 找 git.exe，找不到才退回 where.exe。
  const pathValue = env.PATH || env.Path || '';
  let gitPaths = [];
  for (const rawDir of String(pathValue).split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    // 只把 git 安装目录当起点：System32 这类 PATH 目录不该被当成 Git 根。
    if (!dir || !/git/i.test(dir)) continue;
    const gitExe = path.join(dir, 'git.exe');
    if (exists(path.resolve(gitExe))) gitPaths.push(gitExe);
  }
  if (!gitPaths.length) {
    try { gitPaths = whereGit() || []; } catch (_) { gitPaths = []; }
  }
  for (const gitPath of gitPaths) {
    if (!gitPath || !/git\.exe$/i.test(gitPath)) continue;
    let dir = path.dirname(gitPath);
    for (let depth = 0; depth < 4; depth += 1) {
      for (const rel of ['bin\\bash.exe', 'usr\\bin\\bash.exe']) {
        const hit = check(path.join(dir, rel));
        if (hit) return hit;
      }
      const parent = path.dirname(dir);
      if (!parent || parent === dir) break;
      dir = parent;
    }
  }

  for (const rawDir of String(pathValue).split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const rel of ['bash.exe', 'usr\\bin\\bash.exe']) {
      const hit = check(path.join(dir, rel));
      if (hit) return hit;
    }
  }
  return '';
}

function buildWindowsCommand({ root = ROOT, version, bashPath = '', env = process.env, powershell = '' }) {
  const command = powershell || env.WORKDADDY_POWERSHELL || 'powershell.exe';
  const args = [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', path.join(root, 'scripts', 'build-win-release.ps1'),
    '-Version', version,
  ];
  if (bashPath) args.push('-GitBashPath', bashPath);
  return { command, args };
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log || ((line) => console.log(line));
  const errorLog = deps.errorLog || ((line) => console.error(line));
  const env = deps.env || process.env;
  const root = deps.root || ROOT;
  const spawn = deps.spawnSync || spawnSync;
  try {
    const options = parseArgs(argv, env);
    if (options.help) {
      log(USAGE);
      return 0;
    }
    const version = String(options.version || readDaemonVersion(root) || '').trim();
    if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(version)) {
      throw new Error('版本号必须是 x.y.z 或 x.y.z.w 格式，实际为: ' + (version || '(空)'));
    }

    const locateBash = deps.findGitBash || ((opts) => findGitBash(opts));
    const bashPath = options.gitBashPath || locateBash({ env });
    if (bashPath) log('[release] Git Bash: ' + bashPath);
    if (options.skipBuild) {
      log('[release] 跳过 Windows 构建：--no-build 仅校验参数');
      return 0;
    }
    const build = buildWindowsCommand({ root, version, bashPath, env });
    log('[release] 构建 Windows 四个产品（版本 ' + version + '）...');
    const built = spawn(build.command, build.args, { stdio: 'inherit', cwd: root, env });
    if (built.error) throw built.error;
    if (built.status !== 0) {
      errorLog('[release] Windows 构建失败，退出码 ' +
        (built.status === null ? String(built.signal || '未知') : built.status));
      return built.status === null ? 1 : built.status;
    }
    return 0;
  } catch (error) {
    errorLog('[release] ' + (error && error.message ? error.message : String(error)));
    return 2;
  }
}

module.exports = {
  USAGE,
  parseArgs,
  readDaemonVersion,
  isWslBash,
  listGitExecutables,
  findGitBash,
  buildWindowsCommand,
  main,
};

if (require.main === module) {
  main().then((code) => process.exit(code || 0));
}
