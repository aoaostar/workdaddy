'use strict';

// Gitee 发行版同步守卫：国内更新源能否生效，取决于三个口径完全对齐：
//   1. 附件下载地址必须逐字等于 daemon 的 Gitee 下载根地址；
//   2. 必须上传 SHA256SUMS.txt，否则下载阶段拿不到可信摘要；
//   3. 单版本资产不能超过 Gitee 社区版 1GB 附件配额。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  DEFAULT_REPO,
  CHECKSUM_ASSET,
  MIRROR_NOTICE,
  assetMatchers,
  isManagedAssetName,
  parsePlatforms,
  parseRepo,
  giteeDownloadRoot,
  expectedAssetUrl,
  redact,
  describeError,
  uploadAttachment,
  checkSyncNeeded,
  expectedAssetsFromJson,
  selectAssets,
  assertBudget,
  assetNameOf,
  planPrune,
  appendMirrorNotice,
  runSync,
  verifyAnonymous,
  parseArgs,
} = require('../gitee-release-sync.js');
const { validateAssetUrl, releaseVersion, compareVersions } = require('../update-service.js');

const root = path.join(__dirname, '..', '..');
function readSource(...segments) {
  return fs.readFileSync(path.join(root, ...segments), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
}

const VERSION = '5.2.0.10';
const TAG = 'v' + VERSION;

// 与 GitHub Release 实际资产同名，用来验证筛选与配额口径。
const ALL_ASSETS = [
  'workdaddy-Setup-5.2.0.10.exe',
  'workdaddy-Portable-5.2.0.10.zip',
  'workdaddyai-Setup-5.2.0.10.exe',
  'workdaddyai-Portable-5.2.0.10.zip',
  'codedaddycn-Setup-5.2.0.10.exe',
  'codedaddycn-Portable-5.2.0.10.zip',
  'codedaddy-Setup-5.2.0.10.exe',
  'codedaddy-Portable-5.2.0.10.zip',
  'WorkDaddy-AI-Setup-5.2.0.10.exe',
  'WorkDaddy-AI-Portable-5.2.0.10.zip',
  'CodeDaddy-CN-Setup-5.2.0.10.exe',
  'CodeDaddy-CN-Portable-5.2.0.10.zip',
  'WorkDaddy_5.2.0.10_amd64.deb',
  'WorkDaddy_5.2.0.10_arm64.deb',
  'WorkDaddy-AI_5.2.0.10_amd64.deb',
  'WorkDaddy-AI_5.2.0.10_arm64.deb',
  'CodeDaddy_5.2.0.10_amd64.deb',
  'CodeDaddy_5.2.0.10_arm64.deb',
  'CodeDaddy-CN_5.2.0.10_amd64.deb',
  'CodeDaddy-CN_5.2.0.10_arm64.deb',
  'workdaddy-5.2.0.10.dmg',
  'workdaddyai-5.2.0.10.dmg',
  'codedaddycn-5.2.0.10.dmg',
  'codedaddy-5.2.0.10.dmg',
  CHECKSUM_ASSET,
];

test('Gitee 下载地址与 daemon 的更新口径逐字一致', () => {
  const daemon = readSource('scripts/daemon.js');
  const match = daemon.match(/const UPDATE_GITEE_REPO = process\.env\.WBSWITCH_GITEE_REPO \|\| '([^']+)'/);
  assert.ok(match, 'daemon 必须保留 WBSWITCH_GITEE_REPO 默认仓库');
  assert.equal(match[1], DEFAULT_REPO, '同步脚本与 daemon 的 Gitee 仓库名必须同一份');

  const downloadRoot = 'https://gitee.com/' + match[1] + '/releases/download';
  // daemon 的 downloadRoot 由 UPDATE_GITEE_REPO 拼接，不能把仓库名写死第二遍，
  // 否则换镜像仓库时脚本与 daemon 会分叉。
  assert.ok(
    daemon.includes('downloadRoot: `https://gitee.com/${UPDATE_GITEE_REPO}/releases/download`'),
    'daemon 必须用同一个 Gitee 仓库变量拼下载根地址'
  );
  assert.ok(
    daemon.includes('/releases/latest`'),
    'daemon 必须按 Gitee 的 latest 接口检查更新'
  );
  assert.equal(giteeDownloadRoot(match[1], TAG), downloadRoot + '/' + TAG);
  assert.equal(expectedAssetUrl(match[1], TAG, 'workdaddy-Setup-5.2.0.10.exe'),
    downloadRoot + '/v5.2.0.10/workdaddy-Setup-5.2.0.10.exe');
  // daemon 用 startsWith(downloadRoot + '/') 过滤资产，并用 validateAssetUrl 兜底；
  // 这里直接复用同一份校验，地址口径一旦漂移就红。
  assert.equal(validateAssetUrl(expectedAssetUrl(match[1], TAG, 'workdaddy-Portable-5.2.0.10.zip')), true);
});

test('Windows 资产筛选只取本版本的 Setup/Portable 与校验文件', () => {
  const selected = selectAssets(ALL_ASSETS, { version: VERSION, platforms: 'windows' });
  assert.equal(selected.uploads.length, 13, '12 个 Windows 资产加 SHA256SUMS.txt');
  const windows = selected.uploads.filter((name) => name !== CHECKSUM_ASSET);
  assert.equal(windows.length, 12);
  for (const name of windows) {
    assert.match(name, /-(?:Setup|Portable)-5\.2\.0\.10\.(?:exe|zip)$/i);
  }
  assert.ok(!selected.uploads.some((name) => name.endsWith('.deb') || name.endsWith('.dmg')));
  // 便携包是 zip，Gitee 自动追加的源码包也是 zip，不能靠扩展名区分，
  // 只能靠名字模式；这里确认没有被放进来。
  assert.ok(!selected.uploads.some((name) => /^aoaostar-/.test(name)));
});

test('Linux 与 macOS 平台可以单独开启', () => {
  const linux = selectAssets(ALL_ASSETS, { version: VERSION, platforms: 'linux' });
  assert.equal(linux.uploads.filter((name) => name.endsWith('.deb')).length, 8);
  const mac = selectAssets(ALL_ASSETS, { version: VERSION, platforms: 'macos' });
  assert.equal(mac.uploads.filter((name) => name.endsWith('.dmg')).length, 4);
  const all = selectAssets(ALL_ASSETS, { version: VERSION, platforms: 'windows,linux,macos' });
  assert.equal(all.uploads.length, 25);
});

test('其它版本与未知文件不会被误传', () => {
  const entries = ALL_ASSETS.concat([
    'workdaddy-Setup-5.2.0.9.exe',
    'workdaddy-Launcher-5.2.0.10.zip',
    'build-win.log',
    'aoaostar-workdaddy-v5.2.0.10.zip',
  ]);
  const selected = selectAssets(entries, { version: VERSION, platforms: 'windows' });
  assert.ok(!selected.uploads.includes('workdaddy-Setup-5.2.0.9.exe'));
  assert.ok(!selected.uploads.includes('build-win.log'));
  assert.ok(selected.ignored.includes('aoaostar-workdaddy-v5.2.0.10.zip'));
});

test('全量镜像必然超配额，必须在传之前失败', () => {
  // 按 GitHub 实际体积估算：Setup 29MB、Portable 41MB、deb 35MB、dmg 79MB。
  const files = ALL_ASSETS.map((name) => ({
    name,
    size: name.endsWith('.dmg') ? 79 * 1024 * 1024
      : name.endsWith('.deb') ? 35 * 1024 * 1024
        : name.includes('-Setup-') ? 29 * 1024 * 1024
          : name.includes('-Portable-') ? 41 * 1024 * 1024
            : 4096,
  }));
  assert.throws(() => assertBudget(files), (error) => error.quota === true && /附件预算/.test(error.message));

  const windows = files.filter((file) => isManagedAssetName(file.name, VERSION) &&
    (file.name === CHECKSUM_ASSET || !file.name.endsWith('.deb')) && !file.name.endsWith('.dmg'));
  assert.ok(assertBudget(windows) < 500 * 1024 * 1024, 'Windows 12 个资产必须落在 500MB 以内');

  // 现在的镜像范围：Windows 12 个加 macOS 4 个 dmg，必须还能通过预算校验。
  const mirrored = files.filter((file) => isManagedAssetName(file.name, VERSION) && !file.name.endsWith('.deb'));
  const mirroredBytes = assertBudget(mirrored);
  assert.ok(mirroredBytes > 600 * 1024 * 1024, 'Windows 加 macOS 合计应超过 600MB');
  assert.ok(mirroredBytes < 800 * 1024 * 1024, 'Windows 加 macOS 合计必须留在 1GB 配额的安全区');

  assert.throws(
    () => assertBudget([{ name: 'workdaddy-Portable-5.2.0.10.zip', size: 120 * 1024 * 1024 }]),
    (error) => error.quota === true && /100MB/.test(error.message)
  );
});

test('清理旧版本整条发行版，当前版本与源码包都不动', () => {
  const downloadRoot = giteeDownloadRoot(DEFAULT_REPO, TAG);
  const releases = [
    {
      id: 10,
      tag_name: 'v5.2.0.10',
      assets: [
        { id: 1, name: 'workdaddy-Setup-5.2.0.10.exe', browser_download_url: downloadRoot + '/workdaddy-Setup-5.2.0.10.exe' },
      ],
    },
    {
      id: 9,
      tag_name: 'v5.2.0.9',
      assets: [
        { id: 2, name: 'workdaddy-Setup-5.2.0.9.exe' },
        { id: 3, name: 'SHA256SUMS.txt' },
        { id: 4, name: 'aoaostar-workdaddy-v5.2.0.9.zip' },
      ],
    },
    {
      id: 8,
      tag_name: 'v5.2.0.8',
      assets: [{ id: 5, name: 'workdaddy-Portable-5.2.0.8.zip' }],
    },
  ];
  const deletions = planPrune(releases, {
    keep: 1,
    currentReleaseId: 10,
    versionOf: releaseVersion,
    compareVersions,
  });
  assert.deepEqual(deletions.map((item) => item.tag), ['v5.2.0.9', 'v5.2.0.8'], '旧版本整条删掉');
  assert.ok(!deletions.some((item) => item.releaseId === 10), '当前版本不能被清理');
  // 降级删附件时只认管理附件：Gitee 自动追加的源码 zip 不能进名单。
  assert.deepEqual(
    deletions[0].assets.map((asset) => asset.name),
    ['workdaddy-Setup-5.2.0.9.exe', 'SHA256SUMS.txt'],
    '源码 zip 必须保留'
  );

  const keepTwo = planPrune(releases, {
    keep: 2,
    currentReleaseId: 10,
    versionOf: releaseVersion,
    compareVersions,
  });
  assert.deepEqual(keepTwo.map((item) => item.tag), ['v5.2.0.8'], '保留 2 个版本时只清更旧的');
});

test('发布说明追加镜像范围说明且可重复执行', () => {
  const once = appendMirrorNotice('修复若干问题', ['windows']);
  assert.ok(once.startsWith('修复若干问题'));
  assert.ok(once.includes(MIRROR_NOTICE));
  assert.equal(appendMirrorNotice(once, ['windows']), once, '重复跑不能叠加说明');
  assert.equal(appendMirrorNotice('修复若干问题', ['windows', 'linux', 'macos']), '修复若干问题');
  assert.equal(appendMirrorNotice('', ['windows']), MIRROR_NOTICE);
});

test('令牌不会出现在日志与错误信息里', () => {
  const token = 'abcdef1234567890';
  assert.equal(redact('Authorization: ' + token, token), 'Authorization: ***');
  assert.equal(redact('no secret here', token), 'no secret here');
  assert.equal(redact('', token), '');
});

test('仓库与平台参数非法时立即失败', () => {
  assert.deepEqual(parseRepo('aoaostar/workdaddy'), {
    owner: 'aoaostar',
    repo: 'workdaddy',
    fullName: 'aoaostar/workdaddy',
  });
  assert.equal(parseRepo('https://gitee.com/aoaostar/workdaddy.git').fullName, 'aoaostar/workdaddy');
  assert.throws(() => parseRepo('aoaostar'), /owner\/repo/);
  assert.deepEqual(parsePlatforms('windows,linux'), ['windows', 'linux']);
  assert.throws(() => parsePlatforms('windows,ios'), /未知平台/);
  assert.throws(() => parseArgs(['--repo', 'x/y', '--unknown']), /未知参数/);
  assert.equal(parseArgs([]).repo, process.env.GITEE_REPO || DEFAULT_REPO);
  assert.equal(parseArgs([]).platforms, 'windows,macos', '默认镜像 Windows 与 macOS');
});

test('附件名单兼容没有 name 字段的响应', () => {
  assert.equal(assetNameOf({ name: 'a.zip' }), 'a.zip');
  assert.equal(
    assetNameOf({ browser_download_url: 'https://gitee.com/a/b/releases/download/v1/%E4%B8%AD.zip' }),
    '中.zip'
  );
  assert.equal(assetNameOf(null), '');
  assert.equal(assetNameOf({}), '');
});

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-gitee-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeAssets(dir, names, size) {
  return names.map((name) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, Buffer.alloc(size || 8));
    return { name, path: filePath, size: size || 8 };
  });
}

// 最小 Gitee API 替身：记录调用，并按真实接口的状态码与返回结构回包。
function fakeFetch(state) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = url instanceof URL ? url : new URL(String(url));
    const method = (init && init.method) || 'GET';
    const apiPath = parsed.pathname.replace('/api/v5/repos/' + state.repo, '');
    const entry = { method, path: apiPath, search: parsed.searchParams };
    calls.push(entry);
    const respond = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => (body === undefined ? '' : JSON.stringify(body)),
    });

    if (method === 'GET' && apiPath === '/releases/tags/' + encodeURIComponent(state.tag)) {
      return state.release ? respond(200, state.release) : respond(404, { message: 'Not Found' });
    }
    if (method === 'GET' && apiPath === '/releases') {
      return respond(200, state.releases || []);
    }
    if (method === 'POST' && apiPath === '/releases') {
      state.release = { id: 100, tag_name: state.tag, assets: [] };
      state.releases = [state.release].concat(state.releases || []);
      return respond(201, state.release);
    }
    if (method === 'PATCH' && apiPath === '/releases/100') {
      return respond(200, state.release);
    }
    if (method === 'GET' && apiPath === '/releases/100/attach_files') {
      return respond(200, (state.release.assets || []).slice());
    }
    if (method === 'POST' && apiPath === '/releases/100/attach_files') {
      if (state.uploadFails) return respond(500, { message: 'upload failed' });
      // 真实接口按 multipart 里的文件名落库，替身也必须用同一个名字，
      // 否则「上传后回读」的校验会误判成缺附件。
      const file = init && init.body && typeof init.body.get === 'function' ? init.body.get('file') : null;
      const name = file && file.name ? file.name : 'uploaded';
      const asset = {
        id: 200 + state.release.assets.length,
        name,
        browser_download_url: expectedAssetUrl(state.repo, state.tag, name),
      };
      state.release.assets.push(asset);
      return respond(201, asset);
    }
    if (method === 'DELETE' && /^\/releases\/\d+\/attach_files\/\d+$/.test(apiPath)) {
      const attachId = Number(apiPath.split('/').pop());
      state.deleted = (state.deleted || []).concat(attachId);
      return respond(204);
    }
    if (method === 'DELETE' && /^\/releases\/\d+$/.test(apiPath)) {
      if (state.deleteReleaseFails) return respond(405, { message: 'not allowed' });
      const releaseId = Number(apiPath.split('/').pop());
      state.deletedReleases = (state.deletedReleases || []).concat(releaseId);
      state.releases = (state.releases || []).filter((item) => item.id !== releaseId);
      return respond(204);
    }
    return respond(404, { message: 'unexpected ' + method + ' ' + apiPath });
  };
  return { fetchImpl, calls };
}

test('首次同步会创建发行版并补齐全部资产', async (t) => {
  const dir = temporaryDir(t);
  const names = [
    'workdaddy-Setup-5.2.0.10.exe',
    'workdaddy-Portable-5.2.0.10.zip',
    CHECKSUM_ASSET,
  ];
  const files = writeAssets(dir, names);
  const state = { repo: DEFAULT_REPO, tag: TAG, release: null, releases: [] };
  const { fetchImpl, calls } = fakeFetch(state);

  const summary = await runSync({
    repo: DEFAULT_REPO,
    tag: TAG,
    version: VERSION,
    token: 'test-token',
    files,
    platforms: 'windows',
    keep: 1,
    body: '发布说明',
    target: 'abc1234',
    fetchImpl: fetchImpl,
    log: () => {},
  });

  assert.equal(summary.created, true);
  assert.equal(summary.uploaded.length, 3);
  assert.equal(summary.skipped.length, 0);
  assert.equal(summary.releaseId, 100);
  assert.ok(calls.some((call) => call.method === 'POST' && call.path === '/releases'), '必须先建发行版');
  assert.ok(!calls.some((call) => call.method === 'PATCH'), '首次创建不需要 PATCH');

  // 再跑一次：同名资产已存在应当跳过，不能重复上传。
  const second = await runSync({
    repo: DEFAULT_REPO,
    tag: TAG,
    version: VERSION,
    token: 'test-token',
    files,
    platforms: 'windows',
    keep: 1,
    body: '发布说明',
    target: 'abc1234',
    fetchImpl,
    log: () => {},
  });
  assert.equal(second.created, false);
  assert.equal(second.uploaded.length, 0, '已有同名附件必须跳过');
  assert.equal(second.skipped.length, 3);
});

test('同步会把旧版本附件清理掉，且不删除当前版本', async (t) => {
  const dir = temporaryDir(t);
  const files = writeAssets(dir, ['workdaddy-Setup-5.2.0.10.exe', CHECKSUM_ASSET]);
  const current = {
    id: 100,
    tag_name: TAG,
    assets: [{ id: 1, name: 'workdaddy-Setup-5.2.0.10.exe' }],
  };
  const state = {
    repo: DEFAULT_REPO,
    tag: TAG,
    release: current,
    releases: [
      current,
      { id: 99, tag_name: 'v5.2.0.9', assets: [{ id: 77, name: 'workdaddy-Setup-5.2.0.9.exe' }] },
      { id: 98, tag_name: 'v5.2.0.8', assets: [{ id: 5, name: 'workdaddy-Portable-5.2.0.8.zip' }] },
    ],
  };
  const { fetchImpl } = fakeFetch(state);
  const summary = await runSync({
    repo: DEFAULT_REPO,
    tag: TAG,
    version: VERSION,
    token: 'test-token',
    files,
    platforms: 'windows',
    keep: 1,
    body: '说明',
    target: 'abc1234',
    fetchImpl,
    log: () => {},
  });
  assert.deepEqual(state.deletedReleases, [99, 98], '旧版本整条发行版必须删掉');
  assert.deepEqual(summary.pruned, ['v5.2.0.9', 'v5.2.0.8']);
  assert.equal(state.deleted, undefined, '能整条删时不再逐个删附件');
  assert.equal(summary.skipped.length, 1);
  assert.ok(!state.deletedReleases.includes(100), '当前版本永不被清理');

  // 删除发行版接口不可用（405/403）时降级为逐个删附件，配额照样要释放。
  const fallback = {
    repo: DEFAULT_REPO,
    tag: TAG,
    release: { id: 100, tag_name: TAG, assets: [{ id: 1, name: 'workdaddy-Setup-5.2.0.10.exe' }] },
    releases: [],
    deleteReleaseFails: true,
  };
  fallback.releases = [
    fallback.release,
    { id: 99, tag_name: 'v5.2.0.9', assets: [{ id: 77, name: 'workdaddy-Setup-5.2.0.9.exe' }] },
    { id: 98, tag_name: 'v5.2.0.8', assets: [{ id: 5, name: 'workdaddy-Portable-5.2.0.8.zip' }] },
  ];
  const fallbackFetch = fakeFetch(fallback);
  const second = await runSync({
    repo: DEFAULT_REPO,
    tag: TAG,
    version: VERSION,
    token: 'test-token',
    files: writeAssets(dir, ['workdaddy-Setup-5.2.0.10.exe', CHECKSUM_ASSET]),
    platforms: 'windows',
    keep: 1,
    body: '说明',
    target: 'abc1234',
    fetchImpl: fallbackFetch.fetchImpl,
    log: () => {},
  });
  assert.deepEqual(fallback.deleted, [77, 5], '降级时按附件逐个删');
  assert.deepEqual(second.pruned, [
    'v5.2.0.9/workdaddy-Setup-5.2.0.9.exe',
    'v5.2.0.8/workdaddy-Portable-5.2.0.8.zip',
  ]);
});

test('同名附件体积变了必须删了重传，不能留着旧包', async (t) => {
  const dir = temporaryDir(t);
  const files = writeAssets(dir, ['workdaddy-Setup-5.2.0.10.exe', CHECKSUM_ASSET], 16);
  // 站点上同名附件体积与本地不一致：通常是同版本 force_release 重建，
  // 或者有人手工换过包。跳过会留下旧包和旧 SHA256SUMS，装完校验必失败。
  const current = {
    id: 100,
    tag_name: TAG,
    assets: [
      { id: 11, name: 'workdaddy-Setup-5.2.0.10.exe', size: 8 },
      { id: 12, name: CHECKSUM_ASSET, size: 16 },
    ],
  };
  const state = { repo: DEFAULT_REPO, tag: TAG, release: current, releases: [current] };
  const { fetchImpl, calls } = fakeFetch(state);
  const summary = await runSync({
    repo: DEFAULT_REPO,
    tag: TAG,
    version: VERSION,
    token: 'test-token',
    files,
    platforms: 'windows',
    keep: 1,
    body: '说明',
    target: 'abc1234',
    fetchImpl,
    log: () => {},
  });
  assert.deepEqual(summary.replaced, ['workdaddy-Setup-5.2.0.10.exe'], '体积不一致的必须替换');
  assert.deepEqual(summary.uploaded, ['workdaddy-Setup-5.2.0.10.exe']);
  assert.deepEqual(summary.skipped, [CHECKSUM_ASSET], '体积一致的仍然跳过');
  assert.deepEqual(state.deleted, [11], '先删旧附件再上传');
  assert.ok(calls.some((call) => call.method === 'DELETE' && call.path === '/releases/100/attach_files/11'));

  // 新增的 macOS 平台在已存在的发行版里属于缺失附件，必须补传而不是整版重来。
  const dmg = writeAssets(dir, ['workdaddy-5.2.0.10.dmg'], 24);
  const addOn = await runSync({
    repo: DEFAULT_REPO,
    tag: TAG,
    version: VERSION,
    token: 'test-token',
    files: dmg.concat(writeAssets(dir, [CHECKSUM_ASSET], 16)),
    platforms: 'windows,macos',
    keep: 1,
    body: '说明',
    target: 'abc1234',
    fetchImpl,
    log: () => {},
  });
  assert.deepEqual(addOn.uploaded, ['workdaddy-5.2.0.10.dmg'], '缺的 dmg 必须补传');
});

test('缺少校验文件时拒绝同步', async (t) => {
  const dir = temporaryDir(t);
  const files = writeAssets(dir, ['workdaddy-Setup-5.2.0.10.exe']);
  await assert.rejects(
    runSync({
      repo: DEFAULT_REPO,
      tag: TAG,
      version: VERSION,
      token: 'test-token',
      files,
      platforms: 'windows',
      fetchImpl: fakeFetch({ repo: DEFAULT_REPO, tag: TAG, release: null, releases: [] }).fetchImpl,
      log: () => {},
    }),
    /SHA256SUMS\.txt/
  );
});

test('匿名校验要求资产公开可读且下载地址逐字一致', async () => {
  const good = {
    tag_name: TAG,
    assets: [
      { name: 'workdaddy-Setup-5.2.0.10.exe', browser_download_url: expectedAssetUrl(DEFAULT_REPO, TAG, 'workdaddy-Setup-5.2.0.10.exe') },
      { name: 'aoaostar-workdaddy-v5.2.0.10.zip', browser_download_url: 'https://gitee.com/aoaostar/workdaddy/archive/refs/tags/v5.2.0.10.zip' },
    ],
  };
  const run = (release) => verifyAnonymous({
    repo: DEFAULT_REPO,
    tag: TAG,
    expected: ['workdaddy-Setup-5.2.0.10.exe'],
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(release) }),
  });
  const verified = await run(good);
  assert.equal(verified.root, giteeDownloadRoot(DEFAULT_REPO, TAG));

  await assert.rejects(run({ tag_name: TAG, assets: [] }), /匿名读取缺少/);
  await assert.rejects(
    run({
      tag_name: TAG,
      assets: [{ name: 'workdaddy-Setup-5.2.0.10.exe', browser_download_url: 'https://example.com/x.exe' }],
    }),
    /下载地址与更新口径不一致/
  );
});

test('CI 发布链不再同步 Gitee，改由本地脚本上传', () => {
  const workflow = readSource('.github/workflows/release-windows.yml');
  for (const job of ['gitee-gate', 'mirror-gitee-refs', 'publish-gitee']) {
    assert.doesNotMatch(workflow, new RegExp('^ {2}' + job + ':$', 'm'), 'CI 不能继续运行 ' + job);
  }
  assert.doesNotMatch(workflow, /secrets\.GITEE_TOKEN/, 'CI 不能再读取 Gitee 令牌');
  assert.doesNotMatch(workflow, /scripts\/gitee-release-sync\.js/, 'CI 不能再调用 Gitee 上传脚本');
  assert.doesNotMatch(workflow, /gitee_backfill/, 'Gitee 补发入口已移出 CI');
  // workflow_dispatch 必须挂在 on: 下面。掉到顶层时 GitHub 不报错，
  // 只是界面里既没有 Run workflow 按钮也没有输入项，手动入口静默消失。
  assert.match(workflow, /^ {2}workflow_dispatch:$/m, 'workflow_dispatch 必须缩进挂在 on 下');
  assert.doesNotMatch(workflow, /^workflow_dispatch:$/m, 'workflow_dispatch 掉到顶层会让手动入口消失');
  assert.match(workflow, /^ {6}force_release:$/m, 'force_release 输入必须位于 workflow_dispatch.inputs 下');

  const local = readSource('scripts/gitee-publish-local.js');
  assert.match(local, /require\('\.\/gitee-release-sync\.js'\)/, '本地发布脚本必须复用同步脚本');
  assert.match(local, /DEFAULT_PLATFORMS/, '默认平台必须沿用 Windows 加 macOS 的配额取舍');
  assert.match(local, /--replace-existing/, '同版本重建必须覆盖 Gitee 附件');
  assert.match(local, /'gitee-token\.txt'/, '令牌必须支持放在已忽略的 release 缓存目录');
  assert.match(readSource('Publish-Gitee.cmd'), /scripts\\gitee-publish-local\.js/, '本地发布入口必须调用发布脚本');
});

test('脚本默认值说明配额取舍', () => {
  const source = readSource('scripts/gitee-release-sync.js');
  assert.match(source, /单仓库附件总量 1GB/, '必须写明 Gitee 配额事实');
  assert.match(source, /1\.02GB/, '必须写明三平台全量超配额');
  assert.match(source, /GITEE_TOKEN/, '令牌来源必须写明');
});

test('真实上传走流式 multipart，不受内置 fetch 5 分钟超时限制', async (t) => {
  const dir = temporaryDir(t);
  const name = 'workdaddy-Portable-5.2.0.10.zip';
  const filePath = path.join(dir, name);
  const payload = Buffer.alloc(128 * 1024, 7);
  fs.writeFileSync(filePath, payload);
  let received = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received = { headers: req.headers, body: Buffer.concat(chunks) };
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name, browser_download_url: expectedAssetUrl(DEFAULT_REPO, TAG, name) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const result = await uploadAttachment({
    api: 'http://127.0.0.1:' + port + '/api/v5',
    repo: DEFAULT_REPO,
    releaseId: 100,
    token: 'test-token',
    name,
    filePath,
  });
  assert.equal(result.browser_download_url, expectedAssetUrl(DEFAULT_REPO, TAG, name));
  assert.ok(received, '必须收到 multipart 请求');
  assert.match(received.headers['content-type'], /^multipart\/form-data; boundary=/);
  assert.equal(Number(received.headers['content-length']), received.body.length, 'Content-Length 必须与 multipart 实际长度一致');
  const text = received.body.toString('latin1');
  assert.match(text, /name="access_token"\r\n\r\ntest-token/);
  assert.match(text, /name="file"; filename="workdaddy-Portable-5\.2\.0\.10\.zip"/);
  assert.ok(received.body.includes(payload), '文件内容必须完整流式写入');
});

test('describeError 展开 fetch failed 的底层原因', () => {
  const error = new TypeError('fetch failed');
  error.cause = Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' });
  const text = describeError(error);
  assert.match(text, /fetch failed/);
  assert.match(text, /UND_ERR_HEADERS_TIMEOUT/);
  assert.match(text, /Headers Timeout Error/);
});

function expectedFile(t, assets) {
  const dir = temporaryDir(t);
  const file = path.join(dir, 'github-release.json');
  fs.writeFileSync(file, JSON.stringify({ assets }));
  return file;
}

test('只读判定：GitHub 已发布但 Gitee 缺附件时要求同步', async (t) => {
  const file = expectedFile(t, [
    { name: 'workdaddy-Setup-5.2.0.10.exe', size: 100 },
    { name: 'workdaddy-Portable-5.2.0.10.zip', size: 50 },
    { name: 'WorkDaddy_5.2.0.10_amd64.deb', size: 999 },
    { name: CHECKSUM_ASSET, size: 10 },
  ]);
  const state = {
    repo: DEFAULT_REPO,
    tag: TAG,
    release: { id: 1, tag_name: TAG, assets: [{ name: CHECKSUM_ASSET, size: 10 }] },
  };
  const { fetchImpl } = fakeFetch(state);
  const result = await checkSyncNeeded({
    expectedFile: file, repo: DEFAULT_REPO, tag: TAG, version: VERSION,
    platforms: 'windows', fetchImpl,
  });
  assert.equal(result.needed, true);
  assert.deepEqual(result.missing.sort(), [
    'workdaddy-Portable-5.2.0.10.zip',
    'workdaddy-Setup-5.2.0.10.exe',
  ]);
  assert.equal(result.expected, 3, 'Linux deb 不能进 Gitee 同步判定');
});

test('只读判定：资产齐全跳过，Gitee 无发行版或强制模式仍同步', async (t) => {
  const assets = [
    { name: 'workdaddy-Setup-5.2.0.10.exe', size: 100 },
    { name: CHECKSUM_ASSET, size: 10 },
  ];
  const file = expectedFile(t, assets);
  const complete = fakeFetch({
    repo: DEFAULT_REPO, tag: TAG,
    release: { id: 2, tag_name: TAG, assets: assets.map((a) => ({ ...a })) },
  });
  const ok = await checkSyncNeeded({
    expectedFile: file, repo: DEFAULT_REPO, tag: TAG, version: VERSION,
    platforms: 'windows', fetchImpl: complete.fetchImpl,
  });
  assert.equal(ok.needed, false);
  assert.equal(ok.reason, 'complete');

  const missing = fakeFetch({ repo: DEFAULT_REPO, tag: TAG, release: null });
  const absent = await checkSyncNeeded({
    expectedFile: file, repo: DEFAULT_REPO, tag: TAG, version: VERSION,
    platforms: 'windows', fetchImpl: missing.fetchImpl,
  });
  assert.equal(absent.needed, true);
  assert.equal(absent.reason, 'gitee-release-missing');

  const forced = await checkSyncNeeded({
    expectedFile: file, repo: DEFAULT_REPO, tag: TAG, version: VERSION,
    platforms: 'windows', replaceExisting: true,
    fetchImpl: async () => { throw new Error('强制模式不应再请求 Gitee'); },
  });
  assert.equal(forced.needed, true);
  assert.equal(forced.reason, 'force');
});

test('只读判定：同名资产体积变化视为旧包，必须重传', async (t) => {
  const file = expectedFile(t, [{ name: 'workdaddy-Setup-5.2.0.10.exe', size: 100 }]);
  const state = {
    repo: DEFAULT_REPO, tag: TAG,
    release: { id: 3, tag_name: TAG, assets: [{ name: 'workdaddy-Setup-5.2.0.10.exe', size: 90 }] },
  };
  const { fetchImpl } = fakeFetch(state);
  const result = await checkSyncNeeded({
    expectedFile: file, repo: DEFAULT_REPO, tag: TAG, version: VERSION,
    platforms: 'windows', fetchImpl,
  });
  assert.equal(result.needed, true);
  assert.equal(result.reason, 'assets-missing-or-stale');
});
