#!/usr/bin/env node
'use strict';

// 本机发布 Gitee 发行版（CI 不再同步 Gitee）。
//
// 背景：GitHub 托管 runner 跨境直传 Gitee 实测只有约 50KB/s，741MB 资产
// 需要一个多小时且会撞上作业超时，所以 `.github/workflows/release-windows.yml`
// 只负责构建并发布 GitHub Release；版本在 GitHub 发布完成后，在本机执行：
//
//   node scripts/gitee-publish-local.js --version 5.2.0.13
//
// 脚本依次完成：
//   1. 读取 GitHub Release 元数据，核对 16 个 Windows/macOS 资产齐全（Linux deb 不上 Gitee）；
//   2. 优先复用本机 release/windows、release/macos 下与 GitHub 资产摘要一致的文件，
//      缺失或摘要不一致时从 GitHub Release 下载到 release/.cache/gitee-publish/<tag>/；
//   3. 按实际上传文件重新生成 SHA256SUMS.txt（Gitee 附件没有 digest，必须随包上传）；
//   4. 把分支与标签推到 Gitee（标签指向不同提交时直接失败，绝不强制覆盖）；
//   5. 调用 gitee-release-sync.js 建发行版、上传附件并做匿名回读校验。
//
// 令牌：优先读环境变量 GITEE_TOKEN；未设置时读 release/.cache/gitee-token.txt
// （该文件不进 Git）。令牌属主通过 Gitee API 查询，不写死用户名。
//
// 退出码：0 成功；2 参数、校验或接口失败。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const {
  DEFAULT_API,
  DEFAULT_REPO,
  DEFAULT_PLATFORMS,
  DEFAULT_MAX_BYTES,
  CHECKSUM_ASSET,
  selectAssets,
  parsePlatforms,
  parseRepo,
  runSync,
  verifyAnonymous,
  describeError,
  redact,
} = require('./gitee-release-sync.js');
const { releaseVersion, compareVersions } = require('./update-service.js');
const { checkBuildMatrix } = require('./check-build-matrix.js');

const ROOT = path.join(__dirname, '..');
const GITHUB_REPO = 'aoaostar/workdaddy';
const CACHE_ROOT = path.join(ROOT, 'release', '.cache', 'gitee-publish');
const TOKEN_FILES = [
  path.join(ROOT, 'release', '.cache', 'gitee-token.txt'),
];
const USAGE = [
  '用法: node scripts/gitee-publish-local.js [选项]',
  '',
  '  --version <版本>       默认取 scripts/daemon.js 的 DAEMON_VERSION',
  '  --tag <tag>            默认 v<版本>',
  '  --dry-run              只打印本地复用与待下载清单，不校验令牌也不上传',
  '  --from-github          不读本地 release 目录，全部从 GitHub Release 下载',
  '  --asset-dir <目录>     指定本地产物目录（可重复）；与 GitHub 摘要不一致时仍按本地文件上传',
  '  --replace-existing     同名附件删掉重传（同版本重建后使用）',
  '  --skip-refs            不推送分支与标签到 Gitee',
  '  --no-verify            跳过匿名回读校验',
  '  --keep <n>             保留最近 n 个发行版，默认 1',
  '  --repo <owner/repo>    默认 aoaostar/workdaddy',
  '  --github-repo <repo>   默认 ' + GITHUB_REPO,
  '  --notes-file <文件>    覆盖发行版说明正文',
  '  --target <commit>      覆盖 Gitee 发行版 target_commitish（默认取标签指向的提交）',
].join('\n');

function parseArgs(argv, env = process.env) {
  const options = {
    version: '',
    tag: '',
    platforms: DEFAULT_PLATFORMS,
    assetDirs: [],
    fromGithub: false,
    githubRepo: env.GITHUB_REPO || GITHUB_REPO,
    repo: env.GITEE_REPO || DEFAULT_REPO,
    keep: '1',
    maxBytes: String(DEFAULT_MAX_BYTES),
    notesFile: '',
    target: '',
    token: env.GITEE_TOKEN || '',
    api: DEFAULT_API,
    replaceExisting: false,
    skipRefs: false,
    verify: true,
    dryRun: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(flag + ' 缺少取值');
      index++;
      return argv[index];
    };
    if (flag === '--version') options.version = next();
    else if (flag === '--tag') options.tag = next();
    else if (flag === '--platforms') options.platforms = next();
    else if (flag === '--asset-dir') options.assetDirs.push(next());
    else if (flag === '--from-github') options.fromGithub = true;
    else if (flag === '--github-repo') options.githubRepo = next();
    else if (flag === '--repo') options.repo = next();
    else if (flag === '--keep') options.keep = next();
    else if (flag === '--max-bytes') options.maxBytes = next();
    else if (flag === '--notes-file') options.notesFile = next();
    else if (flag === '--target') options.target = next();
    else if (flag === '--api') options.api = next();
    else if (flag === '--replace-existing' || flag === '--force') options.replaceExisting = true;
    else if (flag === '--skip-refs') options.skipRefs = true;
    else if (flag === '--no-verify') options.verify = false;
    else if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--help' || flag === '-h') options.help = true;
    else throw new Error('未知参数: ' + flag);
  }
  return options;
}

function readDaemonVersion(rootDir = ROOT) {
  const source = fs.readFileSync(path.join(rootDir, 'scripts', 'daemon.js'), 'utf8');
  const match = source.match(/const DAEMON_VERSION = '([^']+)'/);
  if (!match) throw new Error('scripts/daemon.js 中找不到 DAEMON_VERSION');
  return match[1];
}

function resolveToken(options, env = process.env) {
  const direct = String(options.token || env.GITEE_TOKEN || '').trim();
  if (direct) return direct;
  for (const file of TOKEN_FILES) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (text) return text;
    } catch (_) {}
  }
  return '';
}

function githubHeaders(env = process.env) {
  const headers = {
    'User-Agent': 'workdaddy-gitee-publish',
    Accept: 'application/vnd.github+json',
  };
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (token) headers.Authorization = 'Bearer ' + token;
  return headers;
}

async function fetchGithubRelease({ repo = GITHUB_REPO, tag, fetchImpl = fetch, env = process.env }) {
  const url = 'https://api.github.com/repos/' + repo + '/releases/tags/' + encodeURIComponent(tag);
  const response = await fetchImpl(url, {
    headers: githubHeaders(env),
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
  if (!response.ok || !json) {
    const message = json && json.message ? ': ' + json.message : '';
    throw new Error('读取 GitHub Release ' + tag + ' 失败，HTTP ' + response.status + message);
  }
  return json;
}

// 以构建矩阵为准列出该版本应上 Gitee 的安装包，再核对 GitHub Release 是否齐全。
// 不能只从 Release 现有资产反推期望列表：少传了一个包时反推集合也会跟着缩小。
function planGiteeAssets({ release, version, platforms, tag = 'v' + version }) {
  if (!release || typeof release !== 'object') throw new Error('GitHub Release 数据为空');
  if (release.draft) {
    throw new Error('GitHub Release ' + tag + ' 仍是草稿，等 CI 发布完成后再上传 Gitee');
  }
  const matrix = checkBuildMatrix({ version });
  if (!matrix.ok) {
    throw new Error('版本 ' + version + ' 未通过构建矩阵校验: ' + (matrix.errors || []).join('；'));
  }
  const selected = selectAssets(matrix.allAssets, { version, platforms });
  const names = selected.uploads.filter((name) => name !== CHECKSUM_ASSET).sort();
  if (!names.length) throw new Error('构建矩阵没有匹配的平台资产: ' + platforms);
  const assets = Array.isArray(release.assets) ? release.assets.filter((asset) => asset && asset.name) : [];
  const assetsByName = new Map(assets.map((asset) => [asset.name, asset]));
  const expected = names.concat(CHECKSUM_ASSET);
  const missing = expected.filter((name) => !assetsByName.has(name));
  if (missing.length) {
    throw new Error('GitHub Release ' + tag + ' 资产不完整，缺少: ' + missing.slice(0, 8).join(', ') +
      (missing.length > 8 ? ' 等 ' + missing.length + ' 个' : ''));
  }
  return {
    names,
    assetsByName,
    body: String(release.body || ''),
    prerelease: !!release.prerelease,
  };
}

function assetDigest(asset) {
  const text = String(asset && asset.digest ? asset.digest : '');
  const match = text.match(/^sha256:([a-f0-9]{64})$/i);
  return match ? match[1].toLowerCase() : '';
}

function buildLocalIndex(dirs, names) {
  const wanted = new Set(names);
  const index = new Map();
  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !wanted.has(entry.name) || index.has(entry.name)) continue;
      index.set(entry.name, path.join(dir, entry.name));
    }
  }
  return index;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function formatChecksumFile(lines) {
  return lines.join('\n') + '\n';
}

async function buildChecksumLines(entries, hashFile = sha256File) {
  const sorted = entries.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const lines = [];
  for (const entry of sorted) {
    lines.push((await hashFile(entry.path, entry.name)) + '  ' + entry.name);
  }
  return lines;
}

async function downloadToFile(url, dest, fetchImpl = fetch) {
  const temp = dest + '.part';
  const response = await fetchImpl(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'workdaddy-gitee-publish' },
    signal: AbortSignal.timeout(60 * 60 * 1000),
  });
  if (!response.ok || !response.body) {
    throw new Error('下载 GitHub 资产失败，HTTP ' + response.status + ': ' + url);
  }
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temp));
  fs.renameSync(temp, dest);
}

async function resolvePublishAssets({ options, plan, tag, assetDirs, cacheDir, log, fetchImpl = fetch, dryRun = false, hashFile = sha256File }) {
  if (!dryRun) fs.mkdirSync(cacheDir, { recursive: true });
  const explicitLocal = options.assetDirs.length > 0;
  const localIndex = options.fromGithub ? new Map() : buildLocalIndex(assetDirs, plan.names);
  const entries = [];
  const localUsed = [];
  const cachedUsed = [];
  const downloaded = [];
  const pendingDownloads = [];

  for (const name of plan.names) {
    const asset = plan.assetsByName.get(name);
    const digest = assetDigest(asset);
    const expectedSize = Number(asset && asset.size) || 0;
    const localPath = localIndex.get(name);
    let localOk = false;

    if (localPath) {
      const stat = fs.statSync(localPath);
      if (explicitLocal) {
        localOk = true;
        if (digest && (await hashFile(localPath)) !== digest) {
          log('[gitee] 注意: 本地 ' + name + ' 与 GitHub Release 摘要不一致，将按本地文件上传并重新生成 SHA256SUMS.txt');
        }
      } else if (!digest || (await hashFile(localPath)) === digest) {
        if (!digest && expectedSize && stat.size !== expectedSize) {
          log('[gitee] 本地 ' + name + ' 体积与 GitHub Release 不一致，改用官方资产');
        } else {
          localOk = true;
        }
      } else {
        log('[gitee] 本地 ' + name + ' 与 GitHub Release 摘要不一致，改用官方资产');
      }
    }

    if (localOk) {
      const stat = fs.statSync(localPath);
      entries.push({ name, path: localPath, size: stat.size });
      localUsed.push(name);
      continue;
    }

    const cachePath = path.join(cacheDir, name);
    if (fs.existsSync(cachePath)) {
      const stat = fs.statSync(cachePath);
      const sizeOk = !expectedSize || stat.size === expectedSize;
      const digestOk = !digest || (await hashFile(cachePath)) === digest;
      if (sizeOk && digestOk) {
        entries.push({ name, path: cachePath, size: stat.size });
        cachedUsed.push(name);
        continue;
      }
      fs.rmSync(cachePath, { force: true });
    }

    if (dryRun) {
      pendingDownloads.push({ name, size: expectedSize });
      continue;
    }

    log('[gitee] 下载 GitHub 资产 ' + name + '（' + Math.round(expectedSize / 1048576) + 'MB）');
    await downloadToFile(asset.browser_download_url, cachePath, fetchImpl);
    const stat = fs.statSync(cachePath);
    if (expectedSize && stat.size !== expectedSize) {
      fs.rmSync(cachePath, { force: true });
      throw new Error('下载 ' + name + ' 体积不符：期望 ' + expectedSize + '，实际 ' + stat.size);
    }
    if (digest && (await hashFile(cachePath)) !== digest) {
      fs.rmSync(cachePath, { force: true });
      throw new Error('下载 ' + name + ' 摘要与 GitHub Release 不一致');
    }
    entries.push({ name, path: cachePath, size: stat.size });
    downloaded.push(name);
  }

  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (dryRun) {
    return { files: [], entries, localUsed, cachedUsed, downloaded, pendingDownloads, checksumPath: '' };
  }
  const checksumLines = await buildChecksumLines(entries, hashFile);
  const checksumPath = path.join(cacheDir, CHECKSUM_ASSET);
  fs.writeFileSync(checksumPath, formatChecksumFile(checksumLines), 'utf8');
  // SHA256SUMS.txt 放在最后上传：附件列表出现校验文件时，所有安装包都已就位。
  const files = entries.concat([{
    name: CHECKSUM_ASSET,
    path: checksumPath,
    size: fs.statSync(checksumPath).size,
  }]);
  return { files, entries, localUsed, cachedUsed, downloaded, pendingDownloads, checksumPath };
}

function runGit(args, { cwd = ROOT, env = process.env } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  } catch (error) {
    const stderr = error && error.stderr ? String(error.stderr).trim() : '';
    const shown = args.filter((arg) => !/Authorization: Basic/i.test(arg)).slice(0, 4).join(' ');
    throw new Error('git ' + shown + ' 失败: ' + (stderr || describeError(error)));
  }
}

function parseRemoteTagMap(text) {
  const map = new Map();
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const oid = parts[0];
    const ref = parts[1];
    if (ref.endsWith('^{}')) map.set(ref.slice(0, -3), oid);
    else if (!map.has(ref)) map.set(ref, oid);
  }
  return map;
}

// 生成推送 refspecs 并保持 CI 原有的两条硬约束：
//   1. tag 在 Gitee 与本地指向同一提交（按解引用后的提交比对）就跳过；
//   2. 指向不同提交直接失败，绝不覆盖。
function buildMirrorRefspecs({ remoteTags, branchRefs, tagNames, localPeel, log }) {
  const refspecs = [];
  const skippedTags = [];
  for (const ref of branchRefs) {
    const remoteBranch = ref.match(/^refs\/remotes\/origin\/(.+)$/);
    if (remoteBranch) {
      if (remoteBranch[1] === 'HEAD') continue;
      refspecs.push(ref + ':refs/heads/' + remoteBranch[1]);
    } else if (ref.startsWith('refs/heads/')) {
      refspecs.push(ref + ':' + ref);
    }
  }
  for (const tag of tagNames) {
    const local = localPeel(tag);
    const remote = remoteTags.get('refs/tags/' + tag);
    if (!remote) {
      refspecs.push('refs/tags/' + tag + ':refs/tags/' + tag);
    } else if (remote === local) {
      skippedTags.push(tag);
      if (log) log('[gitee] tag ' + tag + ' 已在 Gitee 且指向同一提交，跳过');
    } else {
      throw new Error('tag ' + tag + ' 在 Gitee 指向 ' + remote + '，本地是 ' + local + '，拒绝覆盖');
    }
  }
  return { refspecs, skippedTags };
}

function mirrorRefsToGitee({ repoUrl, login, token, cwd = ROOT, log = console.log, env = process.env }) {
  const auth = Buffer.from(login + ':' + token, 'utf8').toString('base64');
  const gitAuth = ['-c', 'http.extraheader=Authorization: Basic ' + auth];
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };

  let branchRefs = runGit(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'], { cwd, env: gitEnv })
    .split('\n')
    .map((line) => line.trim())
    .filter((ref) => ref && ref !== 'refs/remotes/origin/HEAD');
  if (!branchRefs.length) {
    let current = '';
    try { current = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, env: gitEnv }); } catch (_) {}
    if (current && current !== 'HEAD') branchRefs = ['refs/heads/' + current];
  }
  const tagNames = runGit(['for-each-ref', '--format=%(refname:short)', 'refs/tags'], { cwd, env: gitEnv })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const remoteOutput = runGit(gitAuth.concat(['ls-remote', '--tags', repoUrl]), { cwd, env: gitEnv });
  const remoteTags = parseRemoteTagMap(remoteOutput);
  const peek = (tag) => runGit(['rev-parse', tag + '^{}'], { cwd, env: gitEnv });
  const { refspecs, skippedTags } = buildMirrorRefspecs({
    remoteTags,
    branchRefs,
    tagNames,
    localPeel: peek,
    log,
  });
  if (refspecs.length) {
    runGit(gitAuth.concat(['push', repoUrl], refspecs), { cwd, env: gitEnv });
  }
  return { pushed: refspecs.length, skippedTags };
}

function resolveTargetCommit(tag, { cwd = ROOT, log = console.log } = {}) {
  const ref = 'refs/tags/' + tag + '^{commit}';
  try {
    return runGit(['rev-parse', '--verify', ref], { cwd });
  } catch (_) {}
  log('[gitee] 本地缺少 tag ' + tag + '，尝试从 origin 拉取');
  try {
    runGit(['fetch', 'origin', 'tag', tag], { cwd });
  } catch (error) {
    throw new Error('本地没有 tag ' + tag + '，且从 origin 拉取失败: ' + error.message);
  }
  return runGit(['rev-parse', '--verify', ref], { cwd });
}

async function fetchGiteeLogin({ api = DEFAULT_API, token, fetchImpl = fetch }) {
  const url = String(api).replace(/\/+$/, '') + '/user?access_token=' + encodeURIComponent(token);
  const response = await fetchImpl(url, {
    headers: { 'User-Agent': 'workdaddy-gitee-publish' },
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
  if (!response.ok || !json || !json.login) {
    const message = json && (json.message || json.error) ? ': ' + (json.message || json.error) : '';
    throw new Error('Gitee 令牌校验失败，HTTP ' + response.status + message);
  }
  return json.login;
}

function readLocalReleaseNotes(version, rootDir = ROOT) {
  const file = path.join(rootDir, 'docs', 'releases', 'v' + version + '.md');
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (_) {
    return '';
  }
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log || ((line) => console.log(line));
  const errorLog = deps.errorLog || ((line) => console.error(line));
  const fetchImpl = deps.fetchImpl || fetch;
  let token = '';
  try {
    const options = parseArgs(argv);
    if (options.help) {
      log(USAGE);
      return 0;
    }
    const version = String(options.version || readDaemonVersion()).trim();
    const tag = String(options.tag || ('v' + version)).trim();
    const platforms = parsePlatforms(options.platforms).join(',');
    const repo = parseRepo(options.repo);
    const notesOverride = options.notesFile
      ? fs.readFileSync(path.resolve(options.notesFile), 'utf8').replace(/^\uFEFF/, '')
      : '';

    token = options.dryRun ? '' : resolveToken(options);
    if (!options.dryRun && !token) {
      throw new Error('缺少 Gitee 令牌：设置环境变量 GITEE_TOKEN，或写入 ' +
        path.relative(ROOT, TOKEN_FILES[0]) + '（该目录已被 .gitignore 忽略）');
    }

    const release = await fetchGithubRelease({
      repo: options.githubRepo,
      tag,
      fetchImpl,
      env: deps.env || process.env,
    });
    const plan = planGiteeAssets({ release, version, platforms, tag });
    const assetDirs = options.assetDirs.length
      ? options.assetDirs.map((dir) => path.resolve(dir))
      : [path.join(ROOT, 'release', 'windows'), path.join(ROOT, 'release', 'macos')];
    const cacheDir = path.join(CACHE_ROOT, tag);

    let target = options.target;
    if (!options.dryRun) {
      const login = await fetchGiteeLogin({ api: options.api, token, fetchImpl });
      log('[gitee] 令牌校验通过，仓库 ' + repo.fullName + '，属主 ' + login);
      if (!target) target = resolveTargetCommit(tag, { log });
      if (!options.skipRefs) {
        const synced = mirrorRefsToGitee({
          repoUrl: 'https://gitee.com/' + repo.fullName + '.git',
          login,
          token,
          log,
        });
        log('[gitee] 引用同步完成：推送 ' + synced.pushed + ' 个引用，跳过 ' + synced.skippedTags.length + ' 个已有 tag');
      } else {
        log('[gitee] 已跳过分支与标签同步（--skip-refs）');
      }
    }

    const resolved = await resolvePublishAssets({
      options,
      plan,
      tag,
      assetDirs,
      cacheDir,
      log,
      fetchImpl,
      dryRun: options.dryRun,
    });

    if (options.dryRun) {
      const pendingBytes = resolved.pendingDownloads.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
      log('[gitee] 预演 tag=' + tag + ' 平台=' + platforms + ' 安装包=' + plan.names.length + ' 个');
      log('[gitee] 本地复用 ' + resolved.localUsed.length + ' 个，缓存复用 ' +
        resolved.cachedUsed.length + ' 个，需从 GitHub 下载 ' + resolved.pendingDownloads.length +
        ' 个（' + Math.round(pendingBytes / 1048576) + 'MB）');
      for (const item of resolved.pendingDownloads) {
        log('[gitee]   待下载 ' + item.name + '（' + Math.round((Number(item.size) || 0) / 1048576) + 'MB）');
      }
      return 0;
    }

    const notes = notesOverride || plan.body || readLocalReleaseNotes(version);
    const summary = await runSync({
      api: options.api,
      token,
      repo: repo.fullName,
      tag,
      version,
      target,
      body: notes,
      prerelease: plan.prerelease,
      files: resolved.files,
      keep: options.keep,
      maxBytes: options.maxBytes,
      replaceExisting: options.replaceExisting,
      versionOf: releaseVersion,
      compareVersions,
      log,
    });
    if (options.verify) {
      const verified = await verifyAnonymous({
        repo: repo.fullName,
        tag,
        api: options.api,
        expected: resolved.files.map((file) => file.name),
        fetchImpl,
      });
      log('[gitee] 匿名回读通过，共 ' + verified.names.length + ' 个附件，下载根地址 ' + verified.root);
    }
    log('GITEE_PUBLISH=ok tag=' + tag +
      ' local=' + resolved.localUsed.length +
      ' cached=' + resolved.cachedUsed.length +
      ' downloaded=' + resolved.downloaded.length +
      ' uploaded=' + summary.uploaded.length +
      ' replaced=' + summary.replaced.length +
      ' skipped=' + summary.skipped.length +
      ' pruned=' + summary.pruned.length +
      ' bytes=' + summary.bytes);
    log('Gitee 发行版: https://gitee.com/' + repo.fullName + '/releases/tag/' + tag);
    return 0;
  } catch (error) {
    errorLog('[gitee] 发布失败 ' + redact(describeError(error), token || process.env.GITEE_TOKEN || ''));
    return 2;
  }
}

module.exports = {
  DEFAULT_API,
  CACHE_ROOT,
  TOKEN_FILES,
  parseArgs,
  readDaemonVersion,
  resolveToken,
  fetchGithubRelease,
  planGiteeAssets,
  assetDigest,
  buildLocalIndex,
  sha256File,
  formatChecksumFile,
  buildChecksumLines,
  resolvePublishAssets,
  runGit,
  parseRemoteTagMap,
  buildMirrorRefspecs,
  mirrorRefsToGitee,
  resolveTargetCommit,
  fetchGiteeLogin,
  readLocalReleaseNotes,
  main,
};

if (require.main === module) {
  main().then((code) => process.exit(code || 0));
}
