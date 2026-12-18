'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { replaceFileWithRetry } = require('./atomic-file-write');
const { previewPackage } = require('./automation-packages');
const { SCHEMA_VERSION } = require('./automation');
const { stableVersion } = require('./automation-compatibility');

const DISCOVERY_MARKER = 'WorkDaddyAutomationRepository';
const CACHE_VERSION = 4;
const CACHE_TTL_MS = 10 * 60 * 1000;
const PAGE_SIZE = 100;
const MAX_REPOSITORIES = 1000;
const MAX_TASKS_PER_REPOSITORY = 200;
const MAX_TASK_BYTES = 1024 * 1024;
const MAX_JSON_BYTES = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const REPOSITORY_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function documentIdentity(content) {
  const document = JSON.parse(String(content).replace(/^\uFEFF/, ''));
  const canonical = canonicalJson(document);
  return { document, key: crypto.createHash('sha256').update(canonical).digest('hex') };
}

function comparePackageVersions(left, right) {
  const a = stableVersion(String(left));
  const b = stableVersion(String(right));
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function emptyCache() {
  return { version: CACHE_VERSION, checkedAt: 0, refreshedAt: 0, providers: { github: [] }, repositories: {}, errors: [] };
}

function readCache(file) {
  try {
    const stat = fs.statSync(file);
    if (stat.size > 32 * 1024 * 1024) return emptyCache();
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || !value.providers || !value.repositories) return emptyCache();
    // 历史缓存可能包含 Gitee 源（CACHE_VERSION 1–3）；更新源收敛为仅 GitHub 后，
    // 统一过滤掉非 GitHub 的仓库与 provider，避免旧缓存里的任务一直挂在列表上。
    const stale = value.version !== CACHE_VERSION;
    const github = Array.isArray(value.providers.github) ? value.providers.github : [];
    const repositories = {};
    for (const [key, repository] of Object.entries(value.repositories)) {
      if (repository && repository.platform === 'github') repositories[key] = repository;
    }
    return {
      ...value,
      version: CACHE_VERSION,
      checkedAt: stale ? 0 : Number(value.checkedAt) || 0,
      refreshedAt: stale ? 0 : Number(value.refreshedAt) || 0,
      providers: { github },
      repositories,
    };
  } catch (_) {
    return emptyCache();
  }
}

function writeCache(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceFileWithRetry(file, JSON.stringify(value) + '\n', 0o600);
}

async function readBounded(response, limit) {
  const declared = Number(response.headers && response.headers.get && response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw new Error('远程响应超过大小限制');
  if (!response.body || typeof response.body.getReader !== 'function') {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > limit) throw new Error('远程响应超过大小限制');
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('远程响应超过大小限制');
      chunks.push(Buffer.from(value));
    }
  } finally {
    if (size > limit) await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}

async function request(fetchImpl, url, options = {}) {
  const allowedHosts = options.allowedHosts || [];
  let target = new URL(url);
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (!allowedHosts.includes(target.hostname) || options.validateUrl && !options.validateUrl(target)) throw new Error('不受信任的远程地址');
    const response = await fetchImpl(target.toString(), {
      headers: { Accept: options.accept || 'application/json', 'User-Agent': 'WorkDaddy-Automation-Discovery' },
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs || REQUEST_TIMEOUT_MS),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (redirects === 3) throw new Error('远程请求跳转次数过多');
      const location = response.headers && response.headers.get && response.headers.get('location');
      if (!location) throw new Error('远程请求跳转地址无效');
      target = new URL(location, target);
      continue;
    }
    if (!response.ok) throw new Error('远程请求失败 (' + response.status + ')');
    if (response.url) {
      const finalUrl = new URL(response.url);
      if (!allowedHosts.includes(finalUrl.hostname) || options.validateUrl && !options.validateUrl(finalUrl)) throw new Error('远程请求跳转到不受信任的地址');
    }
    return readBounded(response, options.limit || MAX_JSON_BYTES);
  }
  throw new Error('远程请求跳转次数过多');
}

async function requestJson(fetchImpl, url, allowedHosts, options = {}) {
  const bytes = await request(fetchImpl, url, { allowedHosts, limit: MAX_JSON_BYTES, ...options });
  return JSON.parse(bytes.toString('utf8'));
}

function githubRepository(item, marker) {
  if (!String(item && item.description || '').includes(marker)) return null;
  const fullName = String(item.full_name || '');
  if (!REPOSITORY_NAME.test(fullName) || item.html_url !== 'https://github.com/' + fullName) return null;
  return {
    key: 'github:' + fullName.toLowerCase(), platform: 'github', fullName,
    repositoryUrl: item.html_url,
    stars: Math.max(0, Number(item.stargazers_count) || 0),
    pushedAt: String(item.pushed_at || ''), defaultBranch: String(item.default_branch || 'main'),
  };
}

async function searchGitHub(fetchImpl, marker, pageSize) {
  const repositories = [];
  for (let page = 1; repositories.length < MAX_REPOSITORIES; page++) {
    const url = new URL('https://api.github.com/search/repositories');
    url.searchParams.set('q', marker + ' in:description');
    url.searchParams.set('per_page', String(Math.min(100, pageSize)));
    url.searchParams.set('page', String(page));
    const result = await requestJson(fetchImpl, url, ['api.github.com'], { timeoutMs: 25000 });
    if (!result || !Array.isArray(result.items)) throw new Error('GitHub 搜索结果无效');
    result.items.forEach(item => { const repo = githubRepository(item, marker); if (repo) repositories.push(repo); });
    if (result.items.length < Math.min(100, pageSize) || page * Math.min(100, pageSize) >= Math.min(MAX_REPOSITORIES, Number(result.total_count) || 0)) break;
  }
  return repositories.slice(0, MAX_REPOSITORIES);
}

function encodeRepository(fullName) {
  return fullName.split('/').map(encodeURIComponent).join('/');
}

function encodeRemotePath(value) {
  return String(value).split('/').map(encodeURIComponent).join('/');
}

function safeGithubDownloadUrl(repository, entry) {
  const fallback = 'https://raw.githubusercontent.com/' + encodeRepository(repository.fullName) + '/' + encodeURIComponent(repository.defaultBranch || 'main') + '/' + encodeRemotePath(entry.path);
  const candidate = new URL(String(entry.download_url || fallback));
  const prefix = '/' + repository.fullName + '/';
  const suffix = '/' + encodeRemotePath(entry.path);
  if (candidate.protocol !== 'https:' || candidate.hostname !== 'raw.githubusercontent.com' ||
      candidate.search || candidate.hash || !candidate.pathname.startsWith(prefix) ||
      !candidate.pathname.endsWith(suffix) || candidate.pathname.length <= prefix.length + suffix.length) {
    throw new Error('任务下载地址不受信任');
  }
  return candidate.toString();
}

async function scanRepository(fetchImpl, repository) {
  const listing = await requestJson(fetchImpl,
    'https://api.github.com/repos/' + encodeRepository(repository.fullName) + '/contents/tasks?ref=' + encodeURIComponent(repository.defaultBranch || 'main'),
    ['api.github.com'], { timeoutMs: 25000 });
  if (!Array.isArray(listing)) throw new Error('仓库 tasks 目录无效');
  const entries = listing.filter(entry => entry && entry.type === 'file' && /\.json$/i.test(entry.name || '') &&
    !/[\\/]/.test(entry.name) && entry.path === 'tasks/' + entry.name).slice(0, MAX_TASKS_PER_REPOSITORY);
  const tasks = [];
  for (const entry of entries) {
    const downloadUrl = safeGithubDownloadUrl(repository, entry);
    const content = (await request(fetchImpl, downloadUrl, {
      allowedHosts: ['raw.githubusercontent.com'],
      validateUrl: url => url.protocol === 'https:' && url.hostname === 'raw.githubusercontent.com' && url.pathname === new URL(downloadUrl).pathname,
      accept: 'application/json,text/plain', limit: MAX_TASK_BYTES, timeoutMs: 25000,
    })).toString('utf8');
    tasks.push({ path: String(entry.path || 'tasks/' + entry.name), downloadUrl, content });
  }
  return tasks;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return results;
}

function catalogFromState(state, runtime) {
  const merged = new Map();
  for (const repository of Object.values(state.repositories || {})) {
    for (const file of repository.tasks || []) {
      try {
        const identity = documentIdentity(file.content);
        const preview = previewPackage(file.content, { runtime });
        if (!preview.task) continue;
        const document = identity.document;
        const definition = document.kind ? document.task : document.task || document;
        const packageId = preview.package && String(preview.package.id || '') || '';
        const packageVersion = preview.package && String(preview.package.version || '') || '';
        const mergeKey = packageId ? 'package:' + packageId : 'document:' + identity.key;
        const existing = merged.get(mergeKey);
        if (existing && packageId && comparePackageVersions(packageVersion, existing.packageVersion) < 0) continue;
        if (existing && packageId && comparePackageVersions(packageVersion, existing.packageVersion) > 0) merged.delete(mergeKey);
        const item = merged.get(mergeKey) || {
          key: identity.key,
          name: String(document.name || preview.task.name || file.path).slice(0, 120),
          description: String(document.description || preview.task.description || '').slice(0, 1000),
          compatible: preview.compatible,
          issues: preview.issues || [],
          schemaVersion: definition.schemaVersion == null ? 1 : definition.schemaVersion,
          ...(packageId ? { packageId, packageVersion } : {}),
          stars: 0,
          sources: [],
        };
        if (!item.sources.some(source => source.platform === repository.platform && source.repository === repository.fullName)) {
          item.sources.push({
            platform: repository.platform,
            repository: repository.fullName,
            repositoryUrl: repository.repositoryUrl,
            fileUrl: file.downloadUrl,
            path: file.path,
            stars: repository.stars,
          });
          item.stars += repository.stars;
        }
        merged.set(mergeKey, item);
      } catch (_) {}
    }
  }
  return [...merged.values()].sort((a, b) => b.stars - a.stars || a.name.localeCompare(b.name, 'zh-CN'));
}

function createAutomationDiscovery(options) {
  const dataDir = options.dataDir;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const now = options.now || Date.now;
  const marker = options.marker || DISCOVERY_MARKER;
  const pageSize = options.pageSize || PAGE_SIZE;
  const runtime = options.runtime || {};
  const cacheFile = path.join(dataDir, 'automation-discovery-cache.json');
  let state = readCache(cacheFile);
  let inFlight = null;

  function publicCatalog() {
    return {
      marker,
      schemaVersion: SCHEMA_VERSION,
      loading: false,
      stale: !!(state.errors && state.errors.length),
      checkedAt: Number(state.checkedAt) || 0,
      refreshedAt: Number(state.refreshedAt) || 0,
      errors: Array.isArray(state.errors) ? state.errors : [],
      tasks: catalogFromState(state, runtime),
    };
  }

  function adoptSharedCache() {
    const latest = readCache(cacheFile);
    if (Number(latest.checkedAt) >= Number(state.checkedAt)) state = latest;
  }

  async function refresh() {
    adoptSharedCache();
    const errors = [];
    const search = await Promise.allSettled([searchGitHub(fetchImpl, marker, pageSize)]);
    const providers = { github: state.providers.github || [] };
    if (search[0].status === 'fulfilled') providers.github = search[0].value;
    else errors.push({ platform: 'github', message: String(search[0].reason && search[0].reason.message || search[0].reason) });
    const repositories = {};
    await mapLimit(providers.github, 4, async repository => {
      const cached = state.repositories && state.repositories[repository.key];
      let tasks = cached && cached.pushedAt === repository.pushedAt && Array.isArray(cached.tasks) ? cached.tasks : null;
      if (!tasks) {
        try { tasks = await scanRepository(fetchImpl, repository); }
        catch (error) {
          errors.push({ platform: repository.platform, repository: repository.fullName, message: String(error.message || error) });
          tasks = cached && Array.isArray(cached.tasks) ? cached.tasks : [];
        }
      }
      repositories[repository.key] = { ...repository, tasks };
    });
    const searchSucceeded = search.some(result => result.status === 'fulfilled');
    state = {
      version: CACHE_VERSION,
      checkedAt: now(),
      refreshedAt: searchSucceeded ? now() : Number(state.refreshedAt) || 0,
      providers,
      repositories,
      errors,
    };
    writeCache(cacheFile, state);
    return publicCatalog();
  }

  async function getCatalog(options = {}) {
    if (!inFlight) adoptSharedCache();
    if (!options.force && now() - Number(state.checkedAt || 0) < CACHE_TTL_MS) return publicCatalog();
    if (!inFlight) inFlight = refresh().finally(() => { inFlight = null; });
    return inFlight;
  }

  function getTaskContent(key) {
    const wanted = String(key || '');
    for (const repository of Object.values(state.repositories || {})) {
      for (const file of repository.tasks || []) {
        try { if (documentIdentity(file.content).key === wanted) return file.content; } catch (_) {}
      }
    }
    throw new Error('公开任务不存在或缓存已更新');
  }

  return { getCatalog, getTaskContent };
}

module.exports = {
  DISCOVERY_MARKER,
  CACHE_TTL_MS,
  comparePackageVersions,
  createAutomationDiscovery,
  documentIdentity,
};
