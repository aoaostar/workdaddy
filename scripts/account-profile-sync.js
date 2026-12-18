'use strict';

// 官方账号资料（昵称）同步：WorkBuddy 的 OAuth 登录只写入一次昵称快照，之后
// token 刷新与本地登录文件续期都不会重新拉取，账号在官方端改名后本地仍是旧名
// （新版本登录文件还可能只留下脱敏值）。这里用备份里已解密的 accessToken 直连
// 官方 Web 控制台接口 /console/account 取最新昵称。
//
// 隐私边界（重要）：该接口响应包含手机号等个人敏感字段。本模块只解析 uid 与
// nickname（uid 仅用于和本地凭证核对、防止串号），其余字段不解析、不落日志、
// 不返回给调用方；网络/解析错误只返回固定错误码，不携带响应正文。

const { tokenIssuerOrigin, ISSUER_HOST_MAP } = require('./checkin-result.js');

const ACCOUNT_PROFILE_PATH = '/console/account';
const ACCOUNT_PROFILE_TIMEOUT_MS = 8000;
const ACCOUNT_PROFILE_MAX_NICKNAME = 200;
const PROFILE_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

function normalizeOrigin(value) {
  try {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (url.protocol !== 'https:') return '';
    return url.origin;
  } catch (_) {
    return '';
  }
}

/**
 * 官方资料接口候选主机：优先 token 签发域，其次当前产品 API host，
 * 最后按区域补官网主机。接口路径在个别域名上可能不存在，调用方逐个尝试。
 */
function profileHosts(accessToken, profile = {}) {
  const issuer = tokenIssuerOrigin(accessToken);
  const issuerHost = issuer && ISSUER_HOST_MAP.get(issuer) ? ISSUER_HOST_MAP.get(issuer) : '';
  const apiHost = normalizeOrigin(profile.apiHost);
  const region = profile.region === 'intl' ? 'intl' : profile.region === 'cn' ? 'cn' : '';
  const fallback = region === 'cn'
    ? ['https://www.workbuddy.cn', 'https://www.codebuddy.cn']
    : region === 'intl' ? ['https://www.workbuddy.ai', 'https://www.codebuddy.ai'] : [];
  const hosts = [];
  for (const host of [issuerHost, apiHost, ...fallback]) {
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

function textField(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/**
 * 解析 /console/account 响应。已验证的两种形态：
 *   1) 信封 { code: 0, msg, data: { uid, nickname } }
 *   2) 顶层平铺 { uid, nickname }
 * 只取 uid 与 nickname 两个字段；空昵称按失败返回（调用方无法据此更新）。
 */
function parseProfilePayload(raw, expectedUid) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch (_) { return { ok: false, error: 'invalid-response' }; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'invalid-response' };
  if (obj.code !== undefined && obj.code !== null && obj.code !== '') {
    const code = Number(obj.code);
    if (!Number.isFinite(code)) return { ok: false, error: 'invalid-response' };
    if (code !== 0 && code !== 200) {
      return code === 401 ? { ok: false, error: 'auth-expired', expired: true } : { ok: false, error: 'profile-code' };
    }
  }
  let data = obj;
  if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    data = obj.data;
  } else if (typeof obj.data === 'string' && obj.data.trim()) {
    try {
      const parsed = JSON.parse(obj.data);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
    } catch (_) { /* 回落顶层字段 */ }
  }
  // 信封 data 没给出昵称但顶层平铺了字段时按顶层解析（实测两种形态都出现过）。
  if (data !== obj && !('nickname' in data) && ('nickname' in obj || 'uid' in obj)) data = obj;
  if (data === obj && !('uid' in obj) && !('nickname' in obj)) return { ok: false, error: 'invalid-response' };
  const responseUid = textField(data.uid);
  const expected = textField(expectedUid);
  if (expected && responseUid && responseUid !== expected) return { ok: false, error: 'uid-mismatch' };
  const nickname = textField(data.nickname).slice(0, ACCOUNT_PROFILE_MAX_NICKNAME);
  if (!nickname) return { ok: false, error: 'empty-nickname' };
  return { ok: true, uid: responseUid || expected, nickname };
}

/**
 * 拉取单个账号的最新昵称。只读请求，不写盘；调用方确认结果后再回写备份。
 * 返回 { ok: true, uid, nickname } 或 { ok: false, error, expired? }。
 */
async function fetchAccountProfile(options = {}) {
  const accessToken = typeof options.accessToken === 'string' ? options.accessToken.trim() : '';
  if (!accessToken) return { ok: false, error: 'no-token' };
  const expectedUid = textField(options.uid);
  const profile = options.profile && typeof options.profile === 'object' ? options.profile : {};
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch-unavailable' };
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : ACCOUNT_PROFILE_TIMEOUT_MS;
  const hosts = Array.isArray(options.hosts) ? options.hosts : profileHosts(accessToken, profile);
  const normalizedHosts = hosts.map(normalizeOrigin).filter(Boolean);
  if (!normalizedHosts.length) return { ok: false, error: 'no-host' };

  let lastFailure = null;
  let authExpired = false;
  for (const origin of normalizedHosts) {
    let response;
    try {
      response = await fetchImpl(origin + ACCOUNT_PROFILE_PATH, {
        method: 'GET',
        headers: {
          accept: 'application/json, text/plain, */*',
          authorization: 'Bearer ' + accessToken,
          'x-client-platform': 'web',
          origin,
          referer: origin + '/profile/account-settings',
          'user-agent': PROFILE_USER_AGENT,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (_) {
      lastFailure = { ok: false, error: 'request-failed' };
      continue;
    }
    if (!response || typeof response !== 'object') {
      lastFailure = { ok: false, error: 'request-failed' };
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      authExpired = true;
      continue;
    }
    if (!response.ok) {
      lastFailure = { ok: false, error: 'request-failed' };
      continue;
    }
    let text = '';
    try { text = await response.text(); } catch (_) {
      lastFailure = { ok: false, error: 'request-failed' };
      continue;
    }
    const parsed = parseProfilePayload(text, expectedUid);
    if (parsed.ok) return parsed;
    if (parsed.error === 'uid-mismatch') return parsed;
    if (parsed.error === 'auth-expired') {
      authExpired = true;
      continue;
    }
    lastFailure = parsed;
  }
  const definitive = lastFailure && ['uid-mismatch', 'empty-nickname', 'profile-code'].includes(lastFailure.error);
  if (definitive) return lastFailure;
  if (authExpired) return { ok: false, error: 'auth-expired', expired: true };
  if (lastFailure) return lastFailure;
  return { ok: false, error: 'request-failed' };
}

module.exports = {
  ACCOUNT_PROFILE_PATH,
  PROFILE_USER_AGENT,
  profileHosts,
  parseProfilePayload,
  fetchAccountProfile,
};
