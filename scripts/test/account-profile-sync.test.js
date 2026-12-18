'use strict';

// 官方账号昵称同步的守卫：
//   1. 响应解析只认 uid / nickname，空昵称与串号必须失败，不把手机号等字段带出来；
//   2. 多域名候选逐个尝试（token 签发域优先），401 归类为登录身份过期；
//   3. 读取端：备份昵称缺失时回落 meta，占位串「(已加密)」不当昵称写回；
//   4. 前端账号工具栏有刷新同步按钮，调用手动同步接口并刷新账号列表。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const lib = require('../lib.js');
const profileSync = require('../account-profile-sync.js');

const scriptsDir = path.join(__dirname, '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

const UID = 'user-1234';

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

test('解析账号资料：信封与顶层平铺两种形态都只取 uid 与昵称', () => {
  const envelope = profileSync.parseProfilePayload({
    code: 0,
    msg: 'OK',
    data: { uid: UID, nickname: '新昵称', phoneNumber: '13800000000', email: 'a@b.c' },
  }, UID);
  assert.deepEqual(envelope, { ok: true, uid: UID, nickname: '新昵称' });
  assert.equal('phoneNumber' in envelope, false, '敏感字段不能进入解析结果');

  const flat = profileSync.parseProfilePayload(JSON.stringify({ uid: UID, nickname: '平铺昵称' }), UID);
  assert.deepEqual(flat, { ok: true, uid: UID, nickname: '平铺昵称' });

  // data 没给昵称但顶层平铺字段存在时按顶层解析。
  const fallback = profileSync.parseProfilePayload({ code: 0, data: {}, uid: UID, nickname: '顶层昵称' }, UID);
  assert.equal(fallback.ok, true);
  assert.equal(fallback.nickname, '顶层昵称');
});

test('解析账号资料：空昵称、串号、业务错误码都按失败返回', () => {
  assert.deepEqual(profileSync.parseProfilePayload({ uid: UID, nickname: '   ' }, UID), { ok: false, error: 'empty-nickname' });
  assert.deepEqual(profileSync.parseProfilePayload({ uid: 'other-user', nickname: '别人的' }, UID), { ok: false, error: 'uid-mismatch' });
  assert.deepEqual(profileSync.parseProfilePayload({ code: 500, msg: 'x', data: { uid: UID, nickname: 'n' } }, UID),
    { ok: false, error: 'profile-code' });
  assert.deepEqual(profileSync.parseProfilePayload({ code: 401, msg: 'expired' }, UID),
    { ok: false, error: 'auth-expired', expired: true });
  assert.deepEqual(profileSync.parseProfilePayload('<html>login</html>', UID), { ok: false, error: 'invalid-response' });
});

test('资料接口候选域名按 token 签发域优先并去重', () => {
  const head = Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ iss: 'https://www.codebuddy.cn' })).toString('base64url');
  const token = `${head}.${body}.sig`;
  const hosts = profileSync.profileHosts(token, { apiHost: 'https://www.workbuddy.cn', region: 'cn' });
  assert.equal(hosts[0], 'https://www.codebuddy.cn', '签发域必须最先尝试');
  assert.equal(new Set(hosts).size, hosts.length, '候选域名不能重复');
  assert.ok(hosts.includes('https://www.workbuddy.cn'));

  const noIssuer = profileSync.profileHosts('not-a-jwt', { apiHost: 'https://www.workbuddy.ai', region: 'intl' });
  assert.deepEqual(noIssuer.slice(0, 1), ['https://www.workbuddy.ai']);
  assert.ok(noIssuer.includes('https://www.codebuddy.ai'));
});

test('抓取资料：先 404 的主机失败后换下一个，并带官方 Web 请求头', async () => {
  const calls = [];
  const hosts = ['https://www.codebuddy.cn', 'https://www.workbuddy.cn'];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (url.startsWith('https://www.codebuddy.cn')) return response(404, 'not found');
    return response(200, { code: 0, msg: 'OK', data: { uid: UID, nickname: '来自官网' } });
  };
  const result = await profileSync.fetchAccountProfile({
    accessToken: 'token-abc', uid: UID, hosts, fetchImpl, timeoutMs: 1000,
  });
  assert.deepEqual(result, { ok: true, uid: UID, nickname: '来自官网' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://www.codebuddy.cn/console/account');
  assert.equal(calls[1].headers.authorization, 'Bearer token-abc');
  assert.equal(calls[1].headers['x-client-platform'], 'web');
  assert.equal(calls[1].headers.origin, 'https://www.workbuddy.cn');
  assert.equal(calls[1].headers.referer, 'https://www.workbuddy.cn/profile/account-settings');
  assert.equal(calls[1].headers.accept, 'application/json, text/plain, */*');
});

test('抓取资料：401 统一归类为登录身份过期，串号立即停止换域名', async () => {
  const expired = await profileSync.fetchAccountProfile({
    accessToken: 'token-abc', uid: UID,
    hosts: ['https://www.workbuddy.cn', 'https://www.codebuddy.cn'],
    fetchImpl: async () => response(401, '<html>login</html>'),
    timeoutMs: 1000,
  });
  assert.deepEqual(expired, { ok: false, error: 'auth-expired', expired: true });

  let count = 0;
  const mismatch = await profileSync.fetchAccountProfile({
    accessToken: 'token-abc', uid: UID,
    hosts: ['https://www.workbuddy.cn', 'https://www.codebuddy.cn'],
    fetchImpl: async () => {
      count += 1;
      return response(200, { uid: 'someone-else', nickname: '串号' });
    },
    timeoutMs: 1000,
  });
  assert.deepEqual(mismatch, { ok: false, error: 'uid-mismatch' });
  assert.equal(count, 1, '串号与域名无关，不应继续尝试其他主机');
});

test('读取端：备份缺昵称时回落 meta，占位串不覆盖真实昵称', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-profile-read-'));
  try {
    fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      accounts: { [UID]: { uid: UID, nickname: '元数据昵称', note: '' } },
    }));
    fs.writeFileSync(path.join(dir, 'accounts', `${UID}.info`), JSON.stringify({
      account: { uid: UID, nickname: '', phoneNumber: '' },
      auth: { accessToken: 'token', expiresAt: Date.now() + 86400000 },
    }));
    const list = lib.listAccounts(dir);
    assert.equal(list.length, 1);
    assert.equal(list[0].nickname, '元数据昵称', '备份没有昵称时必须回落到 meta 记录');

    // 备份里有真实昵称时优先于 meta。
    fs.writeFileSync(path.join(dir, 'accounts', `${UID}.info`), JSON.stringify({
      account: { uid: UID, nickname: '备份昵称' },
      auth: { accessToken: 'token', expiresAt: Date.now() + 86400000 },
    }));
    lib.invalidateAccountsCache();
    assert.equal(lib.listAccounts(dir)[0].nickname, '备份昵称');

    // 占位串「(已加密)」不是昵称：updateMeta 不能拿它覆盖真实昵称。
    assert.equal(lib.wdCompatNickname('(已加密)'), '');
    lib.updateMeta(dir, { uid: UID, nickname: '(已加密)' });
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    assert.equal(meta.accounts[UID].nickname, '元数据昵称');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('daemon 与面板接线：手动同步接口、回写加密备份并刷新列表', () => {
  const route = daemonSource.indexOf("p === '/api/accounts/sync-info'");
  assert.ok(route > 0, 'daemon 必须提供 /api/accounts/sync-info');
  const routeBlock = daemonSource.slice(route, route + 700);
  assert.match(routeBlock, /syncAllAccountProfiles\(\)/);
  assert.match(routeBlock, /notifyAccountsUpdated\(\)/);
  assert.match(daemonSource, /require\('\.\/account-profile-sync\.js'\)/);
  assert.match(daemonSource, /accountProfileSync\.fetchAccountProfile\(\{/);
  const persistStart = daemonSource.indexOf('function persistSyncedAccountNickname');
  assert.ok(persistStart > 0);
  const persistBlock = daemonSource.slice(persistStart, persistStart + 2600);
  assert.match(persistBlock, /wdCompatEncryptAuthJson\(root, credential\.stored\)/, '回写必须沿用原信封加密');
  assert.match(persistBlock, /account-changed/, '写入前必须核对凭据文件未被并发改写');
  assert.match(persistBlock, /invalidateAccountsCache\(\)/, '回写后必须失效账号列表缓存');
  const logLine = (daemonSource.match(/\[sync-info\][^\n]*/) || [])[0] || '';
  assert.doesNotMatch(logLine, /nickname|nick/i, '同步日志不能记录昵称');

  assert.match(injectSource, /data-act="sync-info"/, '账号工具栏必须有刷新同步按钮');
  assert.match(injectSource, /title="刷新同步账号信息"/);
  assert.match(injectSource, /api\('\/api\/accounts\/sync-info'/, '按钮必须调用同步接口');
  const buttonStart = injectSource.indexOf("querySelector('[data-act=\"sync-info\"]')");
  assert.ok(buttonStart > 0);
  const binding = injectSource.slice(buttonStart, buttonStart + 1400);
  assert.match(binding, /syncInfoButton\.disabled = true/);
  assert.match(binding, /refresh\(\)/, '同步成功后必须刷新账号列表');
  assert.match(binding, /\.finally\(function \(\)/, '请求结束后恢复按钮可用');
  assert.match(injectSource, /'刷新同步账号信息': 'Refresh account info'/);
});
