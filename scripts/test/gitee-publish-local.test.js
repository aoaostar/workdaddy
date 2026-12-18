'use strict';

// 本地 Gitee 发布脚本守卫：CI 不再同步 Gitee 后，版本发布靠本机脚本完成。
// 这里锁住几条关键约束：资产必须与 GitHub Release 对齐（或显式本地重建时重新生成校验），
// SHA256SUMS.txt 最后上传，标签冲突必须失败不能强推，预演模式不要求令牌。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  parseArgs,
  resolveToken,
  fetchGithubRelease,
  planGiteeAssets,
  assetDigest,
  buildLocalIndex,
  sha256File,
  formatChecksumFile,
  buildChecksumLines,
  resolvePublishAssets,
  parseRemoteTagMap,
  buildMirrorRefspecs,
  fetchGiteeLogin,
  main,
} = require('../gitee-publish-local.js');
const { CHECKSUM_ASSET } = require('../gitee-release-sync.js');

const VERSION = '5.2.0.10';
const TAG = 'v' + VERSION;
const ASSETS = [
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

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-gitee-local-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeRelease(overrides = {}) {
  return {
    draft: false,
    prerelease: false,
    body: '# v5.2.0.10\n\n## 更新\n\n- 测试',
    assets: ASSETS.map((name) => ({
      name,
      size: 100,
      digest: 'sha256:' + '0'.repeat(64),
      browser_download_url: 'https://example.test/' + name,
    })),
    ...overrides,
  };
}

test('参数解析与令牌来源', () => {
  const defaults = parseArgs([], {});
  assert.equal(defaults.version, '');
  assert.equal(defaults.repo, 'aoaostar/workdaddy');
  assert.equal(defaults.keep, '1');
  assert.equal(defaults.verify, true);
  assert.equal(defaults.dryRun, false);

  const parsed = parseArgs([
    '--version', VERSION, '--replace-existing', '--from-github',
    '--asset-dir', 'release/windows', '--asset-dir', 'release/macos',
    '--skip-refs', '--no-verify', '--dry-run',
  ], { GITEE_TOKEN: 'env-token' });
  assert.equal(parsed.version, VERSION);
  assert.equal(parsed.replaceExisting, true);
  assert.equal(parsed.fromGithub, true);
  assert.deepEqual(parsed.assetDirs, ['release/windows', 'release/macos']);
  assert.equal(parsed.skipRefs, true);
  assert.equal(parsed.verify, false);
  assert.equal(parsed.dryRun, true);
  assert.equal(resolveToken(parsed), 'env-token');
  assert.throws(() => parseArgs(['--unknown'], {}), /未知参数/);
  assert.throws(() => parseArgs(['--version'], {}), /缺少取值/);
  assert.equal(resolveToken({ token: '  ', assetDirs: [] }, {}), '');
});

test('GitHub Release 资产按构建矩阵核对齐全才允许发布', () => {
  const ok = planGiteeAssets({ release: fakeRelease(), version: VERSION, platforms: 'windows,macos' });
  assert.equal(ok.names.length, 16);
  assert.ok(ok.names.includes('WorkDaddy-AI-Setup-5.2.0.10.exe'), '旧名别名包必须纳入');
  assert.ok(ok.names.includes('workdaddy-5.2.0.10.dmg'), 'macOS dmg 必须纳入');
  assert.ok(!ok.names.some((name) => name.endsWith('.deb')), 'Linux deb 不能进 Gitee');
  assert.ok(!ok.names.includes(CHECKSUM_ASSET), '校验文件由本地按实际文件重新生成');

  assert.throws(
    () => planGiteeAssets({ release: fakeRelease({ draft: true }), version: VERSION, platforms: 'windows,macos' }),
    /仍是草稿/
  );
  const missing = fakeRelease();
  missing.assets = missing.assets.filter((asset) => asset.name !== 'workdaddy-5.2.0.10.dmg');
  assert.throws(
    () => planGiteeAssets({ release: missing, version: VERSION, platforms: 'windows,macos' }),
    /资产不完整.*workdaddy-5\.2\.0\.10\.dmg/
  );
});

test('本地资产与官方摘要一致才复用，不一致时回退 GitHub 下载并重新生成校验', async (t) => {
  const dir = tempDir(t);
  const localDir = path.join(dir, 'local');
  const cacheDir = path.join(dir, 'cache');
  fs.mkdirSync(localDir);
  const names = ['workdaddy-Setup-5.2.0.10.exe', 'workdaddy-Portable-5.2.0.10.zip', 'WorkDaddy-AI-Setup-5.2.0.10.exe'];
  const remotePayload = {
    [names[0]]: Buffer.from('official-setup'),
    [names[1]]: Buffer.from('official-portable'),
    [names[2]]: Buffer.from('official-alias'),
  };
  // 第一个本地文件与官方摘要一致 -> 复用；第二个本地文件是旧的重建包 -> 忽略并下载官方包；
  // 第三个本地缺失 -> 下载。
  fs.writeFileSync(path.join(localDir, names[0]), remotePayload[names[0]]);
  fs.writeFileSync(path.join(localDir, names[1]), Buffer.from('stale-local-build'));
  const assetsByName = new Map();
  for (const name of names) {
    const payload = remotePayload[name];
    const hash = require('node:crypto').createHash('sha256').update(payload).digest('hex');
    assetsByName.set(name, {
      name,
      size: payload.length,
      digest: 'sha256:' + hash,
      browser_download_url: 'https://example.test/' + name,
    });
  }
  const downloads = [];
  const fetchImpl = async (url) => {
    downloads.push(url);
    const name = url.split('/').pop();
    return new Response(remotePayload[name], { status: 200 });
  };
  const logs = [];
  const options = { assetDirs: [], fromGithub: false, dryRun: false };
  const result = await resolvePublishAssets({
    options,
    plan: { names, assetsByName },
    tag: TAG,
    assetDirs: [localDir],
    cacheDir,
    log: (line) => logs.push(line),
    fetchImpl,
  });
  assert.deepEqual(result.localUsed, [names[0]]);
  assert.deepEqual(result.downloaded.sort(), [names[1], names[2]].sort());
  assert.equal(downloads.length, 2, '只下载缺失或摘要不一致的资产');
  assert.ok(logs.some((line) => line.includes('摘要不一致，改用官方资产')));
  assert.equal(result.files.length, 4, '3 个安装包 + SHA256SUMS.txt');
  assert.equal(result.files[result.files.length - 1].name, CHECKSUM_ASSET, 'SHA256SUMS.txt 必须最后上传');
  assert.deepEqual(result.entries.map((entry) => entry.name), names.slice().sort(), '包按名称排序');

  const checksumText = fs.readFileSync(result.checksumPath, 'utf8');
  const lines = checksumText.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  for (const name of names) {
    const expected = require('node:crypto').createHash('sha256').update(remotePayload[name]).digest('hex');
    assert.ok(lines.includes(expected + '  ' + name), '校验行必须按实际上传内容计算: ' + name);
  }
  assert.ok(checksumText.endsWith('\n'), 'SHA256SUMS.txt 以换行结尾');
});

test('显式 --asset-dir 允许上传本地重建包并提示摘要差异', async (t) => {
  const dir = tempDir(t);
  const localDir = path.join(dir, 'local');
  const cacheDir = path.join(dir, 'cache');
  fs.mkdirSync(localDir);
  const name = 'workdaddy-Setup-5.2.0.10.exe';
  fs.writeFileSync(path.join(localDir, name), 'local-rebuild-bytes');
  const assetsByName = new Map([[
    name,
    { name, size: 5, digest: 'sha256:' + 'f'.repeat(64), browser_download_url: 'https://example.test/' + name },
  ]]);
  const logs = [];
  const result = await resolvePublishAssets({
    options: { assetDirs: [localDir], fromGithub: false, dryRun: false },
    plan: { names: [name], assetsByName },
    tag: TAG,
    assetDirs: [localDir],
    cacheDir,
    log: (line) => logs.push(line),
    fetchImpl: async () => { throw new Error('显式本地目录不应下载'); },
  });
  assert.deepEqual(result.localUsed, [name]);
  assert.ok(logs.some((line) => line.includes('按本地文件上传并重新生成 SHA256SUMS.txt')));
  const checksum = fs.readFileSync(result.checksumPath, 'utf8');
  assert.match(checksum, new RegExp('^[a-f0-9]{64}  ' + name.replace(/\./g, '\\.') + '\\n$'));
});

test('预演模式不下载也不写校验文件', async (t) => {
  const dir = tempDir(t);
  const cacheDir = path.join(dir, 'cache');
  const names = ['workdaddy-Setup-5.2.0.10.exe'];
  const assetsByName = new Map([[
    names[0],
    { name: names[0], size: 10, digest: '', browser_download_url: 'https://example.test/' + names[0] },
  ]]);
  const result = await resolvePublishAssets({
    options: { assetDirs: [], fromGithub: true, dryRun: true },
    plan: { names, assetsByName },
    tag: TAG,
    assetDirs: [],
    cacheDir,
    log: () => {},
    fetchImpl: async () => { throw new Error('预演不应下载'); },
    dryRun: true,
  });
  assert.equal(result.pendingDownloads.length, 1);
  assert.equal(result.files.length, 0);
  assert.equal(fs.existsSync(cacheDir), false, '预演不应创建缓存目录');
});

test('校验文件格式为 sha256sum 兼容行', async () => {
  const a = { name: 'b.zip', path: 'x' };
  const b = { name: 'a.exe', path: 'y' };
  const lines = await buildChecksumLines([a, b], async (p) => (p === 'x' ? '1'.repeat(64) : '2'.repeat(64)));
  assert.deepEqual(lines, ['2'.repeat(64) + '  a.exe', '1'.repeat(64) + '  b.zip']);
  assert.equal(formatChecksumFile(lines), lines.join('\n') + '\n');
  assert.equal(assetDigest({ digest: 'sha256:' + 'A'.repeat(64) }), 'a'.repeat(64));
  assert.equal(assetDigest({}), '');
});

test('标签与分支同步：同提交跳过、缺失推送、不同提交拒绝覆盖', () => {
  const remote = parseRemoteTagMap([
    '1111111111111111111111111111111111111111\trefs/tags/v1',
    '2222222222222222222222222222222222222222\trefs/tags/v1^{}',
    '3333333333333333333333333333333333333333\trefs/tags/v2',
  ].join('\n'));
  assert.equal(remote.get('refs/tags/v1'), '2'.repeat(40), '必须按解引用后的提交比对');
  assert.equal(remote.get('refs/tags/v2'), '3'.repeat(40));
  const localPeel = (tag) => ({ v1: '2'.repeat(40), v2: '4'.repeat(40), v3: '5'.repeat(40) }[tag]);
  const { refspecs, skippedTags } = buildMirrorRefspecs({
    remoteTags: remote,
    branchRefs: ['refs/remotes/origin/master', 'refs/remotes/origin/HEAD'],
    tagNames: ['v1', 'v3'],
    localPeel,
  });
  assert.deepEqual(skippedTags, ['v1']);
  assert.deepEqual(refspecs, [
    'refs/remotes/origin/master:refs/heads/master',
    'refs/tags/v3:refs/tags/v3',
  ]);
  assert.ok(!refspecs.some((item) => /--force|refs\/remotes\/origin\/HEAD/.test(item)));

  assert.throws(
    () => buildMirrorRefspecs({
      remoteTags: remote,
      branchRefs: [],
      tagNames: ['v2'],
      localPeel,
    }),
    /拒绝覆盖/
  );
});

test('Gitee 令牌校验返回属主并拒绝无效令牌', async () => {
  const login = await fetchGiteeLogin({
    api: 'https://gitee.test/api/v5',
    token: 'tok',
    fetchImpl: async (url) => {
      assert.match(url, /\/user\?access_token=tok$/);
      return new Response(JSON.stringify({ login: 'aoaostar' }), { status: 200 });
    },
  });
  assert.equal(login, 'aoaostar');
  await assert.rejects(
    fetchGiteeLogin({
      api: 'https://gitee.test/api/v5',
      token: 'bad',
      fetchImpl: async () => new Response(JSON.stringify({ message: 'invalid token' }), { status: 401 }),
    }),
    /Gitee 令牌校验失败，HTTP 401/
  );
});

test('GitHub Release 草稿或接口错误会直接失败', async () => {
  await assert.rejects(
    fetchGithubRelease({
      tag: TAG,
      env: {},
      fetchImpl: async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 }),
    }),
    /读取 GitHub Release v5\.2\.0\.10 失败，HTTP 404: Not Found/
  );
});

test('预演入口不要求令牌且不触发 Gitee 请求', async () => {
  const logs = [];
  const errors = [];
  const code = await main(['--version', VERSION, '--dry-run'], {
    log: (line) => logs.push(line),
    errorLog: (line) => errors.push(line),
    env: {},
    fetchImpl: async (url) => {
      assert.match(url, /api\.github\.com\/repos\/aoaostar\/workdaddy\/releases\/tags\/v5\.2\.0\.10$/);
      return new Response(JSON.stringify(fakeRelease()), { status: 200 });
    },
  });
  assert.equal(code, 0, errors.join('\n'));
  assert.ok(logs.some((line) => line.includes('预演 tag=' + TAG)));
  assert.ok(logs.some((line) => line.includes('需从 GitHub 下载 16 个')));
  assert.equal(errors.length, 0);
});

test('缺少令牌时给出配置路径且不发起 Gitee 上传', async () => {
  const errors = [];
  const code = await main(['--version', VERSION], {
    log: () => {},
    errorLog: (line) => errors.push(line),
    env: {},
    fetchImpl: async () => new Response(JSON.stringify(fakeRelease()), { status: 200 }),
  });
  assert.equal(code, 2);
  assert.match(errors.join('\n'), /缺少 Gitee 令牌/);
  assert.match(errors.join('\n'), /release.*gitee-token\.txt/);
});
