#!/usr/bin/env node
'use strict';

// 把 GitHub Release 的安装包同步成 Gitee 发行版。
//
// 为什么需要这一步：Gitee 的仓库镜像只同步分支、标签与提交，不镜像发行版；
// 而 daemon 的更新链路把 Gitee 当作 GitHub 不可达时的国内备源，读的是
// `https://gitee.com/<owner>/<repo>/releases/latest` 与
// `https://gitee.com/<owner>/<repo>/releases/download/<tag>/<file>`。
// 源上只有代码没有发行版时接口返回 404，daemon 会静默冷却该源，用户在国内
// 永远拿不到更新提示。
//
// CI 不再同步 Gitee：GitHub 托管 runner 跨境直传实测只有约 50KB/s，604MB
// 资产要一个多小时并会撞上作业超时。版本在 GitHub 发布完成后，由本地脚本
// `node scripts/gitee-publish-local.js --version <版本>` 调用本文件上传。
//
// 配额事实（Gitee 社区版，2026-12 官方帮助中心）：
//   - 单附件上限 100MB
//   - 单仓库附件总量 1GB，发行版附件计入这部分
//   - 一个版本的三平台 24 个资产合计约 0.9GB，余量太小，不适合全量镜像
// 因此默认镜像 Windows 12 个加 macOS 4 个 dmg 再加说明文件（约 610MB），
// Linux 的 8 个 deb 默认只在 GitHub 发布；并默认只保留最新一个发行版，
// 旧版本整条删除，配额与下载入口都不留垃圾。
//
// 用法（本地发布请用 scripts/gitee-publish-local.js，它会准备资产与令牌）：
//   GITEE_TOKEN=xxx node scripts/gitee-release-sync.js \
//     --repo aoaostar/workdaddy --tag v5.2.0.10 --version 5.2.0.10 \
//     --asset-dir release --platforms windows,macos --keep 1
//
// 退出码：0 成功；2 参数、校验或接口失败；3 超出 Gitee 附件配额。

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const crypto = require('node:crypto');

const { MANIFEST_ASSET } = require('./update-manifest.js');

const DEFAULT_API = 'https://gitee.com/api/v5';
const DEFAULT_REPO = 'aoaostar/workdaddy';
// Windows 12 个加 macOS 4 个 dmg 合计约 610MB，落在 900MB 默认预算与 1GB 配额内；
// 再叠加 Linux 的 8 个 deb 约 0.9GB，余量太小，所以默认不含 Linux。
const DEFAULT_PLATFORMS = 'windows,macos';
// Gitee 社区版单仓库附件总量 1GB；留出 100MB 余量给说明文件与统计误差。
const DEFAULT_MAX_BYTES = 900 * 1024 * 1024;
const HARD_ATTACH_LIMIT_BYTES = 1024 * 1024 * 1024;
const SINGLE_ASSET_LIMIT_BYTES = 100 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30000;
// 上传走独立的流式 HTTP 请求：Node 内置 fetch（undici）默认 headersTimeout/bodyTimeout
// 只有 5 分钟，40MB 以上的包上传时会在 300 秒整被掐断，表现为反复的
// 「fetch failed: 第 1/2 次上传失败」。这里改成直接写 multipart 流，
// 用「总时长 + 连接无进展」两个超时控制，既不误杀慢速上传，也能在真正卡死时退出。
const UPLOAD_TIMEOUT_MS = 20 * 60 * 1000;
const UPLOAD_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const PAGE_SIZE = 100;
const CHECKSUM_ASSET = 'SHA256SUMS.txt';
const MIRROR_NOTICE = 'Gitee 镜像提供 Windows 与 macOS 安装包、SHA256SUMS.txt 与 update-manifest.json。Linux 安装包请在 GitHub Releases 下载。';

const SUPPORTED_PLATFORMS = ['windows', 'linux', 'macos'];

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 资产名与发布矩阵一一对应：Windows 是 `*-Setup-<ver>.exe` / `*-Portable-<ver>.zip` /
// `*-Runtime-<ver>.zip`，Linux 是 `*_<ver>_<arch>.deb`，macOS 是 `*-<ver>.dmg`。
function assetMatchers(version) {
  const escaped = escapeRegExp(version);
  return {
    windows: new RegExp('-(?:Setup|Portable|Runtime)-' + escaped + '\\.(?:exe|zip)$', 'i'),
    linux: new RegExp('_' + escaped + '_(?:amd64|arm64)\\.deb$', 'i'),
    macos: new RegExp('-' + escaped + '\\.dmg$', 'i'),
  };
}

// 判定一个附件是否属于本项目的安装包。Gitee 会为每个发行版自动追加源码 zip
// 与 tar.gz，它们的名字是 `<owner>-<repo>-<tag>.zip`，不能被当成发行资产，
// 也不能在清理旧版本时被删掉。
function isManagedAssetName(name, version) {
  if (!name) return false;
  if (name === CHECKSUM_ASSET || name === MANIFEST_ASSET) return true;
  if (!version) return false;
  const matchers = assetMatchers(version);
  return SUPPORTED_PLATFORMS.some((platform) => matchers[platform].test(name));
}

function parsePlatforms(value) {
  const list = String(value == null ? DEFAULT_PLATFORMS : value)
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (!list.length) throw new Error('--platforms 不能为空');
  const unknown = list.filter((item) => !SUPPORTED_PLATFORMS.includes(item));
  if (unknown.length) throw new Error('未知平台: ' + unknown.join(', ') + '（可选 windows linux macos）');
  return Array.from(new Set(list));
}

function parseRepo(value) {
  const text = String(value == null ? '' : value).trim().replace(/^https?:\/\/gitee\.com\//i, '').replace(/\.git$/i, '');
  const match = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!match) throw new Error('--repo 必须是 owner/repo 形式: ' + (text || '(空)'));
  return { owner: match[1], repo: match[2], fullName: match[1] + '/' + match[2] };
}

// daemon 的 Gitee 下载根地址与这里必须逐字一致，否则资产会被判定为
// 「不来自可信源」而直接过滤掉，发行版建好了也不会提示更新。
function giteeDownloadRoot(fullName, tag) {
  return 'https://gitee.com/' + fullName + '/releases/download/' + tag;
}

function expectedAssetUrl(fullName, tag, name) {
  return giteeDownloadRoot(fullName, tag) + '/' + name;
}

// 本机装有系统级根证书时（公司代理、杀软 HTTPS 扫描、加速器），Node 默认只信任
// 内置 Mozilla 证书，访问 GitHub/Gitee 会报 UNABLE_TO_VERIFY_LEAF_SIGNATURE。
// Node 24+ 提供 tls.getCACertificates / setDefaultCACertificates，把系统证书并入
// 默认信任列表，内置 fetch 与 https 流式上传都会同时信任系统根证书。
function enableSystemCertificates(tlsImpl = tls) {
  if (typeof tlsImpl.getCACertificates !== 'function' || typeof tlsImpl.setDefaultCACertificates !== 'function') {
    return false;
  }
  try {
    const merged = tlsImpl.getCACertificates('default').concat(tlsImpl.getCACertificates('system') || []);
    tlsImpl.setDefaultCACertificates(Array.from(new Set(merged)));
    return true;
  } catch (_) {
    return false;
  }
}

function redact(text, token) {
  const value = String(text == null ? '' : text);
  if (!token) return value;
  return value.split(token).join('***');
}

// fetch 的 TypeError 只带一句 "fetch failed"，真正的原因（ECONNRESET、
// HeadersTimeoutError 等）藏在 error.cause 里；只打 message 会让失败无法定位。
function describeError(error) {
  if (!error) return '未知错误';
  const parts = [];
  let current = error;
  let depth = 0;
  while (current && depth < 4) {
    const message = current.message ? String(current.message) : String(current);
    const code = current.code && !message.includes(String(current.code)) ? String(current.code) + ' ' : '';
    const piece = code + message;
    if (piece && !parts.includes(piece)) parts.push(piece);
    current = current.cause;
    depth++;
  }
  return parts.join(' <- ') || String(error);
}

// 从 `--asset-dir` 里挑出要上传的文件。目录里同时存在构建中间产物，
// 必须按版本号与平台过滤，不能整目录上传。
function selectAssets(dirEntries, options) {
  const version = String(options.version || '').trim();
  if (!version) throw new Error('缺少 --version');
  const platforms = parsePlatforms(options.platforms);
  const matchers = assetMatchers(version);
  const uploads = [];
  const ignored = [];
  for (const entry of dirEntries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (!name) continue;
    if (name === CHECKSUM_ASSET || name === MANIFEST_ASSET) {
      uploads.push(name);
      continue;
    }
    const hit = platforms.some((platform) => matchers[platform].test(name));
    if (hit) uploads.push(name);
    else ignored.push(name);
  }
  uploads.sort();
  ignored.sort();
  return { uploads, ignored, platforms };
}

function totalBytes(files) {
  return files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
}

// 上传前先把「本版本要传的字节数」与配额对齐。超了直接失败并给出选择，
// 而不是传到一半被 Gitee 拒绝、留下半个发行版。
function assertBudget(files, maxBytes) {
  const limit = Math.min(Number(maxBytes) || DEFAULT_MAX_BYTES, HARD_ATTACH_LIMIT_BYTES);
  const bytes = totalBytes(files);
  if (bytes > limit) {
    const error = new Error(
      '待上传合计约 ' + Math.round(bytes / 1024 / 1024) + 'MB，超过单仓库附件预算 ' +
      Math.round(limit / 1024 / 1024) + 'MB。' +
      'Gitee 社区版单仓库附件总量 1GB，请减少 --platforms 或清理旧版本附件'
    );
    error.quota = true;
    throw error;
  }
  for (const file of files) {
    if ((Number(file.size) || 0) > SINGLE_ASSET_LIMIT_BYTES) {
      const error = new Error('单个附件超过 Gitee 100MB 上限: ' + file.name);
      error.quota = true;
      throw error;
    }
  }
  return bytes;
}

function assetNameOf(asset) {
  if (!asset) return '';
  if (typeof asset.name === 'string' && asset.name.trim()) return asset.name.trim();
  const url = typeof asset.browser_download_url === 'string' ? asset.browser_download_url : '';
  if (!url) return '';
  try {
    const decoded = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    return decoded.trim();
  } catch (_) {
    return '';
  }
}

// 只保留最新 keep 个版本的发行版，其余整条删除；当前版本永不参与清理。
// 返回按版本倒序的待删列表，元素带上该发行版的管理附件，删除接口不支持时
// 降级成逐个删附件，至少把配额释放出来。
function planPrune(releases, options) {
  const keep = Math.max(1, Number(options.keep) || 1);
  const currentId = options.currentReleaseId;
  const updateService = require('./update-service.js');
  const versionOf = options.versionOf || updateService.releaseVersion;
  const compareVersions = options.compareVersions || updateService.compareVersions;
  const snapshot = (Array.isArray(releases) ? releases : [])
    .filter((release) => release && release.id != null)
    .map((release) => ({
      id: release.id,
      tag: String(release.tag_name || ''),
      version: versionOf(release),
      assets: Array.isArray(release.assets) ? release.assets : [],
    }))
    .filter((release) => release.version)
    .sort((a, b) => compareVersions(b.version, a.version));
  const keepIds = new Set(snapshot.slice(0, keep).map((release) => release.id));
  if (currentId != null) keepIds.add(currentId);
  const deletions = [];
  for (const release of snapshot) {
    if (keepIds.has(release.id)) continue;
    const assets = release.assets
      .map((asset) => ({ attachId: asset.id, name: assetNameOf(asset) }))
      .filter((asset) => asset.name && asset.attachId != null && isManagedAssetName(asset.name, release.version));
    deletions.push({ releaseId: release.id, tag: release.tag, assets });
  }
  return deletions;
}

function appendMirrorNotice(body, platforms) {
  const text = String(body == null ? '' : body).trim();
  const full = Array.isArray(platforms) && SUPPORTED_PLATFORMS.every((item) => platforms.includes(item));
  if (full) return text;
  if (text.includes(MIRROR_NOTICE)) return text;
  return text ? text + '\n\n' + MIRROR_NOTICE : MIRROR_NOTICE;
}

async function readJsonResponse(response, context) {
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_) {
    json = null;
  }
  if (response.ok) return json;
  const message = json && (json.message || json.error) ? (json.message || json.error) : text;
  const error = new Error(context + ' 失败 ' + response.status + ': ' + String(message || '').slice(0, 300));
  error.status = response.status;
  throw error;
}

async function giteeRequest(options) {
  const fetchImpl = options.fetchImpl || fetch;
  const api = String(options.api || DEFAULT_API).replace(/\/+$/, '');
  const url = new URL(api + options.path);
  for (const [key, value] of Object.entries(options.query || {})) {
    if (value != null) url.searchParams.set(key, String(value));
  }
  const init = { method: options.method || 'GET', headers: {} };
  if (options.form) {
    const params = new URLSearchParams();
    if (options.token) params.set('access_token', options.token);
    for (const [key, value] of Object.entries(options.form)) {
      if (value != null) params.set(key, String(value));
    }
    init.body = params;
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
  } else if (options.token) {
    url.searchParams.set('access_token', options.token);
  }
  init.signal = AbortSignal.timeout(options.timeoutMs || REQUEST_TIMEOUT_MS);
  const response = await fetchImpl(url, init);
  return readJsonResponse(response, options.context || (init.method + ' ' + options.path));
}

async function withRetry(task, context, log) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await task(attempt);
    } catch (error) {
      lastError = error;
      const retriable = !error.status || error.status === 429 || error.status >= 500;
      if (!retriable || attempt === MAX_ATTEMPTS) break;
      log('第 ' + attempt + ' 次' + context + '失败，2 秒后重试: ' + describeError(error));
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
  throw lastError;
}

async function findRelease(options) {
  try {
    return await giteeRequest({
      api: options.api,
      fetchImpl: options.fetchImpl,
      token: options.token,
      path: '/repos/' + options.repo + '/releases/tags/' + encodeURIComponent(options.tag),
      context: '读取 Gitee 发行版',
    });
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function createRelease(options) {
  return giteeRequest({
    api: options.api,
    fetchImpl: options.fetchImpl,
    token: options.token,
    method: 'POST',
    path: '/repos/' + options.repo + '/releases',
    form: {
      tag_name: options.tag,
      name: options.name,
      body: options.body,
      target_commitish: options.target,
      prerelease: options.prerelease ? 'true' : 'false',
    },
    context: '创建 Gitee 发行版',
  });
}

// PATCH 是整体更新：tag_name、name、target_commitish 缺一个就 400，
// 所以每次都把三项一起带上，避免出现只有说明被改掉、标签丢了的半更新。
async function updateRelease(options) {
  return giteeRequest({
    api: options.api,
    fetchImpl: options.fetchImpl,
    token: options.token,
    method: 'PATCH',
    path: '/repos/' + options.repo + '/releases/' + options.releaseId,
    form: {
      tag_name: options.tag,
      name: options.name,
      body: options.body,
      target_commitish: options.target,
      prerelease: options.prerelease ? 'true' : 'false',
    },
    context: '更新 Gitee 发行版',
  });
}

async function listAttachments(options) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const items = await giteeRequest({
      api: options.api,
      fetchImpl: options.fetchImpl,
      token: options.token,
      path: '/repos/' + options.repo + '/releases/' + options.releaseId + '/attach_files',
      query: { page, per_page: PAGE_SIZE },
      context: '读取发行版附件',
    });
    const list = Array.isArray(items) ? items : [];
    all.push(...list);
    if (list.length < PAGE_SIZE) break;
  }
  return all;
}

async function listReleases(options) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const items = await giteeRequest({
      api: options.api,
      fetchImpl: options.fetchImpl,
      token: options.token,
      path: '/repos/' + options.repo + '/releases',
      query: { page, per_page: PAGE_SIZE },
      context: '读取发行版列表',
    });
    const list = Array.isArray(items) ? items : [];
    all.push(...list);
    if (list.length < PAGE_SIZE) break;
  }
  return all;
}

// 真机上传走流式 multipart：既避开内置 fetch 的 5 分钟 headersTimeout，
// 也避免把 100MB 以内的附件整块读进内存。fetchImpl 仅保留给注入式单测。
function postMultipartFile(options) {
  const url = options.url instanceof URL ? options.url : new URL(String(options.url));
  const transport = url.protocol === 'http:' ? http : https;
  const stat = fs.statSync(options.filePath);
  if (stat.size > SINGLE_ASSET_LIMIT_BYTES) {
    throw new Error('单个附件超过 Gitee 100MB 上限: ' + options.name);
  }
  const boundary = '----WorkDaddyRelease' + crypto.randomBytes(12).toString('hex');
  const safeName = String(options.name || 'file').replace(/[\r\n"]/g, '_');
  const preamble = Buffer.from(
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="access_token"\r\n\r\n' +
    String(options.token || '') + '\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="file"; filename="' + safeName + '"\r\n' +
    'Content-Type: application/octet-stream\r\n\r\n',
    'utf8'
  );
  const ending = Buffer.from('\r\n--' + boundary + '--\r\n', 'utf8');
  const total = preamble.length + stat.size + ending.length;
  return new Promise((resolve, reject) => {
    let settled = false;
    let totalTimer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (totalTimer) clearTimeout(totalTimer);
      if (error) reject(error);
      else resolve(value);
    };
    const req = transport.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': String(total),
        'User-Agent': 'workdaddy-release-sync',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => { chunks.push(chunk); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
        const status = Number(res.statusCode) || 0;
        if (status >= 200 && status < 300) {
          finish(null, json);
          return;
        }
        const message = json && (json.message || json.error) ? (json.message || json.error) : text;
        const error = new Error('上传附件 ' + options.name + ' 失败 ' + status + ': ' + String(message || '').slice(0, 300));
        error.status = status;
        finish(error);
      });
      res.on('error', (error) => finish(new Error('上传附件 ' + options.name + ' 失败: ' + describeError(error))));
      res.on('aborted', () => finish(new Error('上传附件 ' + options.name + ' 失败: 响应被中断')));
    });
    totalTimer = setTimeout(() => {
      req.destroy(new Error('超过 ' + Math.round(UPLOAD_TIMEOUT_MS / 60000) + ' 分钟未完成'));
    }, UPLOAD_TIMEOUT_MS);
    req.setTimeout(UPLOAD_IDLE_TIMEOUT_MS, () => {
      req.destroy(new Error('连接 ' + Math.round(UPLOAD_IDLE_TIMEOUT_MS / 1000) + ' 秒无进展'));
    });
    req.on('error', (error) => finish(new Error('上传附件 ' + options.name + ' 失败: ' + describeError(error))));
    req.write(preamble);
    const stream = fs.createReadStream(options.filePath);
    stream.on('error', (error) => { req.destroy(new Error('读取本地文件失败: ' + describeError(error))); });
    stream.on('end', () => { req.end(ending); });
    stream.pipe(req, { end: false });
  });
}

async function uploadAttachment(options) {
  const api = String(options.api || DEFAULT_API).replace(/\/+$/, '');
  const url = new URL(api + '/repos/' + options.repo + '/releases/' + options.releaseId + '/attach_files');
  let json = null;
  if (!options.fetchImpl) {
    json = await postMultipartFile({ url, token: options.token, name: options.name, filePath: options.filePath });
  } else {
    const data = fs.readFileSync(options.filePath);
    if (data.length > SINGLE_ASSET_LIMIT_BYTES) {
      throw new Error('单个附件超过 Gitee 100MB 上限: ' + options.name);
    }
    const form = new FormData();
    form.append('access_token', options.token);
    form.append('file', new Blob([data], { type: 'application/octet-stream' }), options.name);
    const response = await options.fetchImpl(url, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    json = await readJsonResponse(response, '上传附件 ' + options.name);
  }
  if (!json || !json.browser_download_url) {
    throw new Error('上传附件 ' + options.name + ' 未返回下载地址');
  }
  return json;
}

async function deleteAttachment(options) {
  try {
    await giteeRequest({
      api: options.api,
      fetchImpl: options.fetchImpl,
      token: options.token,
      method: 'DELETE',
      path: '/repos/' + options.repo + '/releases/' + options.releaseId + '/attach_files/' + options.attachId,
      context: '删除旧附件 ' + options.name,
    });
    return true;
  } catch (error) {
    if (error.status === 404) return true;
    throw error;
  }
}

// 整条删掉旧发行版：Gitee 的删除发行版接口会连附件一起回收，配额一次释放干净。
// 旧版本已经没有附件，留着只是一堆 404 的下载入口，不如直接删掉。
async function deleteRelease(options) {
  try {
    await giteeRequest({
      api: options.api,
      fetchImpl: options.fetchImpl,
      token: options.token,
      method: 'DELETE',
      path: '/repos/' + options.repo + '/releases/' + options.releaseId,
      context: '删除旧发行版 ' + options.tag,
    });
    return true;
  } catch (error) {
    // 404 表示已经不在了，按成功处理；405/403 交给调用方降级成删附件。
    if (error.status === 404) return true;
    throw error;
  }
}

// 主流程：建/改发行版 → 清旧版本附件 → 补传缺失附件 → 回读校验。
// 登录态与匿名态各读一次发行版：只有匿名也能读到、且下载地址逐字等于
// daemon 使用的根地址，才说明用户真的能从 Gitee 更新。
async function runSync(options) {
  const log = options.log || ((line) => console.log(line));
  const repo = parseRepo(options.repo || DEFAULT_REPO);
  const tag = String(options.tag || '').trim();
  const version = String(options.version || '').trim();
  if (!tag) throw new Error('缺少 --tag');
  if (!version) throw new Error('缺少 --version');
  if (!options.dryRun && !options.token) throw new Error('缺少 Gitee 令牌（环境变量 GITEE_TOKEN）');

  const platformList = parsePlatforms(options.platforms);
  const files = (Array.isArray(options.files) ? options.files : []).map((file) => ({
    name: file.name,
    path: file.path,
    size: Number(file.size) || 0,
  }));
  if (!files.length) throw new Error('没有可上传的资产，检查 --asset-dir 与 --platforms');
  // 校验文件是 Gitee 源可用的前提：Gitee 的附件没有 digest 字段，daemon 只能
  // 从 SHA256SUMS.txt 取摘要，缺了它就会在下载阶段拒绝安装包。
  if (!files.some((file) => file.name === CHECKSUM_ASSET)) {
    throw new Error('缺少 ' + CHECKSUM_ASSET + '，Gitee 源无法提供下载校验值');
  }
  const bytes = assertBudget(files, options.maxBytes);

  const base = {
    api: options.api || DEFAULT_API,
    fetchImpl: options.fetchImpl,
    token: options.token,
    repo: repo.fullName,
  };

  const existing = await findRelease({ ...base, tag });
  let releaseId = existing && existing.id != null ? existing.id : null;
  let created = false;
  const body = appendMirrorNotice(options.body, platformList);
  const name = options.name || 'WorkDaddy ' + version;

  if (options.dryRun) {
    log('[gitee] 预演 tag=' + tag + ' 发行版=' + (releaseId == null ? '不存在，将创建' : '已存在 id=' + releaseId));
    log('[gitee] 预演上传 ' + files.length + ' 个文件 合计 ' + Math.round(bytes / 1024 / 1024) + 'MB');
    for (const file of files) log('[gitee]   ' + file.name);
    return { tag, version, repo: repo.fullName, created: false, uploaded: [], replaced: [], skipped: files.map((f) => f.name), pruned: [], bytes, dryRun: true };
  }

  if (releaseId == null) {
    const createdRelease = await withRetry(
      () => createRelease({ ...base, tag, name, body, target: options.target, prerelease: !!options.prerelease }),
      '创建发行版',
      log
    );
    if (!createdRelease || createdRelease.id == null) throw new Error('Gitee 创建发行版未返回 id');
    releaseId = createdRelease.id;
    created = true;
    log('[gitee] 已创建发行版 ' + tag + ' id=' + releaseId);
  } else {
    await withRetry(
      () => updateRelease({ ...base, tag, name, body, target: options.target, prerelease: !!options.prerelease, releaseId }),
      '更新发行版',
      log
    );
    log('[gitee] 已更新发行版 ' + tag + ' id=' + releaseId);
  }

  const pruned = [];
  if (options.prune !== false) {
    const releases = await listReleases(base);
    const deletions = planPrune(releases, {
      keep: options.keep,
      currentReleaseId: releaseId,
      versionOf: options.versionOf,
      compareVersions: options.compareVersions,
    });
    for (const item of deletions) {
      // 优先整条删发行版：一次回收它名下全部附件，站点上也只剩最新一个版本。
      let deletedWhole = false;
      try {
        deletedWhole = await deleteRelease({ ...base, releaseId: item.releaseId, tag: item.tag });
      } catch (error) {
        // 接口不可用（405/403）时降级成逐个删附件，不能因为清理失败就卡住发布。
        log('[gitee] 删除旧发行版失败，改为逐个删附件 ' + item.tag + '：' + (error && error.message));
      }
      if (deletedWhole) {
        pruned.push(item.tag);
        log('[gitee] 已删除旧发行版 ' + item.tag);
        continue;
      }
      for (const asset of item.assets) {
        await deleteAttachment({ ...base, releaseId: item.releaseId, attachId: asset.attachId, name: asset.name });
        pruned.push(item.tag + '/' + asset.name);
        log('[gitee] 已清理旧附件 ' + item.tag + ' ' + asset.name);
      }
    }
  }

  const attachments = await listAttachments({ ...base, releaseId });
  const remoteByName = new Map();
  for (const asset of attachments) {
    const name = assetNameOf(asset);
    if (name) remoteByName.set(name, asset);
  }
  const replaceAll = !!options.replaceExisting;
  const uploaded = [];
  const replaced = [];
  const skipped = [];
  for (const file of files) {
    const remote = remoteByName.get(file.name);
    // 同名附件默认跳过，保证重复跑不会白传 604MB。但两种情况必须删了重传：
    // 显式 --replace-existing（force_release 重建），或者 Gitee 报的体积与本地
    // 不一致——那说明站点上留着旧包和旧 SHA256SUMS，下载后校验必然对不上。
    const remoteSize = remote && Number.isFinite(Number(remote.size)) ? Number(remote.size) : 0;
    const localSize = Number(file.size) || 0;
    const stale = remoteSize > 0 && localSize > 0 && remoteSize !== localSize;
    if (remote && !replaceAll && !stale) {
      skipped.push(file.name);
      continue;
    }
    if (remote && remote.id != null) {
      await deleteAttachment({ ...base, releaseId, attachId: remote.id, name: file.name });
      replaced.push(file.name);
      log('[gitee] 已删除旧附件 ' + file.name + '（' + (stale ? '体积不一致' : '强制覆盖') + '）');
    }
    await withRetry(
      () => uploadAttachment({ ...base, releaseId, filePath: file.path, name: file.name }),
      '上传 ' + file.name,
      log
    );
    uploaded.push(file.name);
    log('[gitee] 已上传 ' + file.name);
  }

  const after = await listAttachments({ ...base, releaseId });
  const afterNames = new Set(after.map((asset) => assetNameOf(asset)).filter(Boolean));
  const missing = files.map((file) => file.name).filter((item) => !afterNames.has(item));
  if (missing.length) throw new Error('发行版缺少附件: ' + missing.join(', '));

  return { tag, version, repo: repo.fullName, releaseId, created, uploaded, replaced, skipped, pruned, bytes };
}

// 匿名回读：不携带令牌再查一次，确认公开可见、地址与 daemon 口径一致。
async function verifyAnonymous(options) {
  const repo = parseRepo(options.repo || DEFAULT_REPO);
  const release = await giteeRequest({
    api: options.api || DEFAULT_API,
    fetchImpl: options.fetchImpl,
    path: '/repos/' + repo.fullName + '/releases/tags/' + encodeURIComponent(options.tag),
    context: '匿名读取 Gitee 发行版',
  });
  if (!release) throw new Error('匿名读取 Gitee 发行版为空');
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const names = assets.map((asset) => assetNameOf(asset)).filter(Boolean);
  const expected = Array.isArray(options.expected) ? options.expected : [];
  const missing = expected.filter((name) => !names.includes(name));
  if (missing.length) throw new Error('Gitee 发行版匿名读取缺少: ' + missing.join(', '));
  const root = giteeDownloadRoot(repo.fullName, options.tag);
  const mismatched = assets
    .filter((asset) => expected.includes(assetNameOf(asset)))
    .filter((asset) => String(asset.browser_download_url || '') !== root + '/' + assetNameOf(asset));
  if (mismatched.length) {
    throw new Error('Gitee 附件下载地址与更新口径不一致: ' + mismatched.map((asset) => assetNameOf(asset)).join(', '));
  }
  return { names, root };
}

// 发布前判定 Gitee 是否真的需要同步：GitHub Release 已完整、但 Gitee 附件缺失
// 时也必须补发，否则国内用户没有加速源。这里只读 Gitee API，不依赖令牌。
function expectedAssetsFromJson(json, version, platforms) {
  const assets = Array.isArray(json) ? json : (json && Array.isArray(json.assets) ? json.assets : []);
  const names = selectAssets(assets.map((asset) => ({
    name: asset && asset.name,
    size: Number(asset && asset.size) || 0,
  })), { version, platforms });
  const sizes = new Map(assets.map((asset) => [asset && asset.name, Number(asset && asset.size) || 0]));
  return names.uploads.map((name) => ({ name, size: sizes.get(name) || 0 }));
}

async function checkSyncNeeded(options) {
  const repo = parseRepo(options.repo || DEFAULT_REPO);
  const tag = String(options.tag || '').trim();
  const version = String(options.version || '').trim();
  if (!tag) throw new Error('缺少 --tag');
  if (!version) throw new Error('缺少 --version');
  if (!options.expectedFile) throw new Error('缺少 --expected-file');
  const json = JSON.parse(fs.readFileSync(options.expectedFile, 'utf8'));
  const expected = expectedAssetsFromJson(json, version, options.platforms);
  if (!expected.length) throw new Error('GitHub Release 没有匹配的 windows/macos 资产，拒绝判定 Gitee 已同步');
  if (options.replaceExisting) {
    return { needed: true, reason: 'force', expected: expected.length, missing: expected.map((item) => item.name) };
  }

  let release = null;
  try {
    release = await giteeRequest({
      api: options.api,
      fetchImpl: options.fetchImpl,
      path: '/repos/' + repo.fullName + '/releases/tags/' + encodeURIComponent(tag),
      context: '读取 Gitee 发行版',
    });
  } catch (error) {
    // 404 表示 Gitee 还没有这个发行版；其它错误也宁可走一次同步，让同步脚本
    // 打明确错误，不能因为 API 抖动就静默跳过导致加速源长期为空。
    const reason = error && error.status === 404 ? 'gitee-release-missing' : 'gitee-api-unavailable';
    return { needed: true, reason, expected: expected.length, missing: expected.map((item) => item.name) };
  }

  const remote = new Map();
  for (const asset of (release && release.assets) || []) {
    const name = assetNameOf(asset);
    if (name) remote.set(name, Number(asset.size) || 0);
  }
  const missing = expected.filter((item) => {
    const size = remote.get(item.name);
    if (size === undefined) return true;
    // 与 runSync 的 stale 判定保持一致：两边体积都不知道时按已同步处理，
    // 体积都明确却不一致时视为旧包，必须删了重传。
    return size > 0 && item.size > 0 && size !== item.size;
  }).map((item) => item.name);
  return {
    needed: missing.length > 0,
    reason: missing.length ? 'assets-missing-or-stale' : 'complete',
    expected: expected.length,
    missing,
  };
}

function parseArgs(argv) {
  const options = {
    repo: process.env.GITEE_REPO || DEFAULT_REPO,
    tag: '',
    version: '',
    assetDir: '',
    platforms: DEFAULT_PLATFORMS,
    keep: '1',
    maxBytes: String(DEFAULT_MAX_BYTES),
    notesFile: '',
    name: '',
    target: 'master',
    dryRun: false,
    check: false,
    expectedFile: '',
    replaceExisting: false,
    verifyAnonymous: true,
    token: process.env.GITEE_TOKEN || '',
    api: DEFAULT_API,
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const value = argv[index + 1];
    const take = () => {
      if (value === undefined) throw new Error(flag + ' 缺少取值');
      index++;
      return value;
    };
    if (flag === '--repo') options.repo = take();
    else if (flag === '--tag') options.tag = take();
    else if (flag === '--version') options.version = take();
    else if (flag === '--asset-dir') options.assetDir = take();
    else if (flag === '--platforms') options.platforms = take();
    else if (flag === '--keep') options.keep = take();
    else if (flag === '--max-bytes') options.maxBytes = take();
    else if (flag === '--notes-file') options.notesFile = take();
    else if (flag === '--name') options.name = take();
    else if (flag === '--target') options.target = take();
    else if (flag === '--api') options.api = take();
    else if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--check') options.check = true;
    else if (flag === '--expected-file') options.expectedFile = take();
    else if (flag === '--replace-existing') options.replaceExisting = true;
    else if (flag === '--no-verify') options.verifyAnonymous = false;
    else if (flag === '--help' || flag === '-h') options.help = true;
    else throw new Error('未知参数: ' + flag);
  }
  return options;
}

function listAssetFiles(assetDir, version, platforms) {
  const entries = fs.readdirSync(assetDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const selected = selectAssets(entries, { version, platforms });
  return selected.uploads.map((name) => {
    const filePath = path.join(assetDir, name);
    const stat = fs.statSync(filePath);
    return { name, path: filePath, size: stat.size };
  });
}

async function main(argv = process.argv.slice(2)) {
  enableSystemCertificates();
  const options = parseArgs(argv);
  if (options.help) {
    console.log('用法: node scripts/gitee-release-sync.js --tag v1.0.0 --version 1.0.0 --asset-dir <目录> [--platforms windows,macos] [--keep 1] [--dry-run]');
    console.log('判定: node scripts/gitee-release-sync.js --check --expected-file <GitHub Release assets.json> --tag v1.0.0 --version 1.0.0');
    return 0;
  }
  if (options.check) {
    const result = await checkSyncNeeded(options);
    console.log(result.needed ? 'true' : 'false');
    console.error('[gitee] 同步判定: ' + result.reason +
      '；期望资产 ' + result.expected + ' 个；缺失 ' + (result.missing.join(', ') || '无'));
    return 0;
  }
  if (!options.assetDir) throw new Error('缺少 --asset-dir');
  const { releaseVersion, compareVersions } = require('./update-service.js');

  const files = listAssetFiles(options.assetDir, options.version, options.platforms);
  const notes = options.notesFile && fs.existsSync(options.notesFile)
    ? fs.readFileSync(options.notesFile, 'utf8').replace(/^\uFEFF/, '')
    : '';
  const summary = await runSync({
    ...options,
    files,
    body: notes,
    versionOf: releaseVersion,
    compareVersions,
  });
  if (!options.dryRun && options.verifyAnonymous) {
    const verified = await verifyAnonymous({
      repo: options.repo,
      tag: options.tag,
      api: options.api,
      expected: files.map((file) => file.name),
    });
    console.log('[gitee] 匿名校验通过，共 ' + verified.names.length + ' 个附件，下载根地址 ' + verified.root);
  }
  console.log(
    'GITEE_SYNC=ok tag=' + summary.tag +
    ' created=' + summary.created +
    ' uploaded=' + summary.uploaded.length +
    ' replaced=' + summary.replaced.length +
    ' skipped=' + summary.skipped.length +
    ' pruned=' + summary.pruned.length +
    ' bytes=' + summary.bytes
  );
  return 0;
}

module.exports = {
  DEFAULT_API,
  DEFAULT_REPO,
  DEFAULT_PLATFORMS,
  DEFAULT_MAX_BYTES,
  HARD_ATTACH_LIMIT_BYTES,
  SINGLE_ASSET_LIMIT_BYTES,
  CHECKSUM_ASSET,
  MANIFEST_ASSET,
  MIRROR_NOTICE,
  assetMatchers,
  isManagedAssetName,
  parsePlatforms,
  parseRepo,
  giteeDownloadRoot,
  expectedAssetUrl,
  enableSystemCertificates,
  redact,
  describeError,
  selectAssets,
  totalBytes,
  assertBudget,
  assetNameOf,
  planPrune,
  appendMirrorNotice,
  giteeRequest,
  checkSyncNeeded,
  expectedAssetsFromJson,
  uploadAttachment,
  postMultipartFile,
  runSync,
  verifyAnonymous,
  parseArgs,
  listAssetFiles,
  main,
};

if (require.main === module) {
  main().then((code) => process.exit(code || 0)).catch((error) => {
    console.error('GITEE_SYNC=failed ' + redact(describeError(error), process.env.GITEE_TOKEN));
    process.exit(error && error.quota ? 3 : 2);
  });
}
