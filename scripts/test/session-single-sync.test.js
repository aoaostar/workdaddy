'use strict';

// ISSUE #42：会话列表里选中单个账号下的单条任务后，同步按钮点不动。
// 根因是共享会话池开启时前端把单条同步入口整个隐藏（行内图标不渲染、
// 批量「同步」按钮不显示），用户看到的是按钮消失或点不动。这里锁定新契约：
//   1. 共享池开启时仍渲染行内同步按钮与批量同步按钮；
//   2. 点击后先说明原因，确认关闭共享池再继续同步；
//   3. 共享池关闭时保持原有的单条复制流程。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectPath = path.join(__dirname, '..', 'inject.js');
const injectSource = fs.readFileSync(injectPath, 'utf8').replace(/\r\n/g, '\n');

function sliceSource(from, to, label) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, `${label} 源码切片失败`);
  return injectSource.slice(start, end);
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ===== 1. 渲染层：共享池开启也保留单条同步入口 =====
function renderSessionsInSandbox(sessions, stateExtra) {
  const code = sliceSource(
    '    function isTaskSessionRecordUI(s) {',
    '    function updateAutoCopyAllButton() {',
    'renderSessions'
  );
  const listEl = { innerHTML: '', querySelector: function () { return null; } };
  const countEl = { innerHTML: '' };
  const state = Object.assign({
    uid: 'uid-a', list: sessions, spaces: [], selected: {}, wsExpanded: {}, minBytes: 0,
    batchMode: false, autoCopy: null, autoCopyAll: false, totalBytes: 0,
    sharedPool: { enabled: false }, accounts: [],
  }, stateExtra || {});
  const sandbox = {
    sessionsState: state,
    esc: escapeHtml,
    escAttr: escapeHtml,
    sessTr: function (value) { return value; },
    fmtHumanTime: function () { return '刚刚'; },
    sessionCopySizeText: function () { return '1 KB'; },
    EXPORT_ICON: '<svg class="wbs-sess-export-icon" aria-hidden="true"></svg>',
    sessionCopyCountText: function (n) { return String(n); },
    shortWs: function (w) { const parts = String(w || '').split(/[\\/]/); return parts[parts.length - 1] || ''; },
    updateAutoCopyAllButton: function () {},
    updateAutomationSyncButton: function () {},
    updateSharedPoolButton: function () {},
    updateSessionSummary: function () {},
    bindSessEvents: function () {},
    sessionsPane: {
      querySelector: function (selector) {
        if (selector === '#wbs-sess-list') return listEl;
        if (selector === '#wbs-sess-count') return countEl;
        return null;
      },
    },
    root: {},
    toast: function () {},
    // 与真实实现同序：会话名单 > 工作区名单 > default，null 表示不限账号。
    canonicalWorkspaceUI: function (value) { return String(value || ''); },
    syncTargetUidsFor: function (kind, key, uid, cwd) {
      const settings = state.syncSettings || {};
      const targets = settings.targets || {};
      let uids = null;
      if (kind === 'session') {
        const map = settings.sessionLineages && settings.sessionLineages[String(uid || '')];
        const lineageId = map && map[String(key)];
        const explicit = lineageId && settings.sessionTargets ? settings.sessionTargets[lineageId] : null;
        if (Array.isArray(explicit)) uids = explicit.map(String);
      }
      if (uids === null) {
        const wsList = targets.workspaces && targets.workspaces[String(cwd || key)];
        if (Array.isArray(wsList)) uids = wsList.map(String);
      }
      if (uids === null && Array.isArray(targets.default)) uids = targets.default.map(String);
      return uids;
    },
    syncTargetAccounts: function (uids) {
      const settings = state.syncSettings;
      if (!settings || !Array.isArray(settings.accounts)) return [];
      if (!uids) return settings.accounts.slice();
      const byUid = {};
      uids.forEach(function (one) { byUid[String(one)] = true; });
      return settings.accounts.filter(function (account) { return byUid[String(account.uid)]; });
    },
    syncChipLabel: function (account) { return String((account && account.nickname) || 'A').slice(0, 1); },
    resolveAccountLabel: function (account, fallback) {
      return String((account && (account.nickname || account.uid)) || fallback || '');
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nrenderSessions();', sandbox, { filename: 'inject-renderSessions.js' });
  return { html: listEl.innerHTML, state };
}

const normalSession = {
  id: 'sess-1', user_id: 'uid-a', title: '普通会话', cwd: 'E:\\WorkDaddy',
  spaceId: 'space-1', spaceName: 'WorkDaddy', spaceOrder: 1, totalBytes: 10, last_activity_at: 1,
};
const taskSession = {
  id: 'task-1', user_id: 'uid-a', title: '单一任务', cwd: '', is_playground: 1,
  totalBytes: 0, last_activity_at: 1,
};

test('共享会话池开启时逐条连接胶囊收起，删除与导出仍在', () => {
  const { html, state } = renderSessionsInSandbox(
    [normalSession, taskSession],
    { sharedPool: { enabled: true } }
  );
  assert.equal(state.sharedPool.enabled, true);
  // 池开着时所有账号共用一份会话，逐条连接没有可写的后端（接口直接 409），
  // 按钮必须消失，而不是留在那里点了报错。
  const links = html.match(/<button class="wbs-sess-link[^"]*"[^>]*>/g) || [];
  assert.equal(links.length, 0, '池开启时不能渲染连接胶囊');
  // 行尾删除与导出同样常驻：省略号菜单已移除，删除不再需要先展开菜单。
  assert.equal((html.match(/data-sess-part="row-delete"/g) || []).length, 2, '两行都要有删除按钮');
  assert.equal((html.match(/data-sess-part="row-export"/g) || []).length, 2, '两行都要有导出按钮');
});

// ===== 1b. 设置未到达时不能凭空画出「已连接但 0 个账号」 =====
test('同步设置还没读到时按未连接渲染，读到后按账号名单重画', () => {
  const { html } = renderSessionsInSandbox(
    [Object.assign({}, normalSession, { autoCopySession: true })],
    { sharedPool: { enabled: false }, syncSettings: null }
  );
  assert.doesNotMatch(firstSyncTag(html), /is-on/, '读不到设置时不能画成已连接');
  assert.doesNotMatch(html, /wbs-sess-link-none/, '不能画「0 个账号」这种假断连');

  const { html: linked } = renderSessionsInSandbox(
    [Object.assign({}, normalSession, { autoCopySession: true })],
    {
      sharedPool: { enabled: false },
      syncSettings: {
        mode: 'session',
        accounts: [{ uid: 'uid-b', nickname: '贝塔' }],
        targets: { default: null, workspaces: {}, sessions: {} },
      },
    }
  );
  assert.match(firstSyncTag(linked), /is-on/, '读到设置后按真实连接画');
  // default 为 null 就是「不限账号」，行上只留一枚「全」标签，不堆头像。
  assert.match(linked, /class="wbs-sess-link-av wbs-sess-link-all"/, '全部账号画范围标签');
  assert.equal((linked.match(/class="wbs-sess-link-av"/g) || []).length, 0, '全量档不画头像');

  const { html: named } = renderSessionsInSandbox(
    [Object.assign({}, normalSession, { autoCopySession: true })],
    {
      sharedPool: { enabled: false },
      syncSettings: {
        mode: 'session',
        accounts: [{ uid: 'uid-b', nickname: '贝塔' }, { uid: 'uid-c', nickname: '西塔' }],
        targets: { default: ['uid-b'], workspaces: {}, sessions: {} },
      },
    }
  );
  // 组头那颗胶囊按整组会话的落点算，也会画出同一批账号；这里只数会话行那一颗。
  assert.equal((syncTagMarkup(named, 'session').match(/class="wbs-sess-link-av"/g) || []).length, 1, '按名单画头像');
  assert.match(named, /已同步到 贝塔/, '标题列出落点账号名');
});

// 取某一类行内连接胶囊的完整标记（含里面的头像堆叠）。
function syncTagMarkup(html, kind) {
  const at = html.indexOf('data-link-kind="' + kind + '"');
  if (at < 0) return '';
  const start = html.lastIndexOf('<button', at);
  const end = html.indexOf('</button>', at);
  return end < 0 ? '' : html.slice(start, end);
}

// 组头也有一个 workspace 连接胶囊，这里只取会话行上的那一个。
function firstSyncTag(html) {
  return (html.match(/<button class="wbs-sess-link[^"]*"[^>]*data-link-kind="session"[^>]*>/) || [''])[0];
}

// ===== 2. 批量同步按钮：已选 1 条即可见 =====
function makeEl(extra) {
  const el = {
    style: {}, textContent: '', innerHTML: '', disabled: false, onclick: null,
    classList: {
      _set: new Set(),
      add: function (c) { this._set.add(c); },
      remove: function (c) { this._set.delete(c); },
      contains: function (c) { return this._set.has(c); },
      toggle: function () {},
    },
    querySelector: function () { return null; },
  };
  return Object.assign(el, extra || {});
}

function updateSessCountInSandbox(options) {
  const code = sliceSource('    function updateSessCount() {', '    // 全选按钮', 'updateSessCount');
  const state = {
    uid: 'uid-a',
    list: options.list,
    selected: options.selected,
    totalBytes: 0,
    batchMode: true,
    minBytes: 0,
    autoCopyAll: false,
    sharedPool: options.sharedPool,
  };
  const els = {
    '#wbs-sess-count': makeEl(),
    '#wbs-sess-batch-count': makeEl(),
    '#wbs-sess-copy': makeEl(),
    '#wbs-sess-export': makeEl(),
    '#wbs-sess-delete': makeEl(),
    '#wbs-sess-batch': makeEl(),
  };
  const sandbox = {
    sessionsState: state,
    filteredSessions: function () {
      return state.list.filter(function (s) { return Number(s.totalBytes) >= state.minBytes; });
    },
    isSharedPoolEnabledUI: function () { return !!state.sharedPool && !!state.sharedPool.enabled; },
    updateSessionSummary: function () {},
    syncCheckAllBtn: function () {},
    sessionsPane: { querySelector: function (sel) { return els[sel] || null; } },
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nupdateSessCount();', sandbox, { filename: 'inject-updateSessCount.js' });
  return els;
}

test('共享会话池开启时选中单条任务仍可点批量同步按钮', () => {
  const withSelection = updateSessCountInSandbox({
    list: [normalSession, taskSession],
    selected: { 'task-1': true },
    sharedPool: { enabled: true },
  });
  assert.equal(withSelection['#wbs-sess-copy'].disabled, false, '已选 1 条时同步按钮必须可点');
  assert.equal(withSelection['#wbs-sess-batch-count'].textContent, '已选 1');
  assert.equal(withSelection['#wbs-sess-delete'].disabled, false, '删除按钮与同步按钮同一套显隐');

  // 按钮常驻左对齐，只置灰：显隐切换会让「全选」和「删除」的落点来回跳。
  const withoutSelection = updateSessCountInSandbox({
    list: [normalSession, taskSession],
    selected: {},
    sharedPool: { enabled: true },
  });
  assert.equal(withoutSelection['#wbs-sess-copy'].disabled, true, '未选中时置灰而不是隐藏');
  assert.equal(withoutSelection['#wbs-sess-delete'].disabled, true, '未选中时删除也置灰');
  assert.equal(withoutSelection['#wbs-sess-copy'].style.display, undefined, '不得靠 display 切换显隐');
});

// ===== 3/4. 弹窗流程：共享池先说明再继续，池关闭时直接同步 =====
function makeModalSandbox(options) {
  const code = sliceSource('    function openPoolSyncGate(ids) {', '    function openPurgeDeletedModal() {', 'openCopyModal');
  const titleEl = makeEl();
  const bodyEl = makeEl();
  const okBtn = makeEl();
  const targetSelect = { value: '' };
  Object.defineProperty(bodyEl, 'innerHTML', {
    get: function () { return this._html || ''; },
    set: function (value) {
      this._html = value;
      this._hasTarget = /id="wbs-sess-target"/.test(String(value));
    },
  });
  bodyEl.querySelector = function (sel) {
    if (sel === '#wbs-sess-target' && bodyEl._hasTarget) return targetSelect;
    return null;
  };
  const pane = {
    __wbsCopyReqSerial: 0,
    querySelector: function (sel) {
      if (sel === '#wbs-sess-modal-title') return titleEl;
      if (sel === '#wbs-sess-modal-body') return bodyEl;
      if (sel === '#wbs-sess-modal-ok') return okBtn;
      return null;
    },
  };
  const state = {
    list: [normalSession, taskSession],
    selected: { 'task-1': true },
    sharedPool: { enabled: !!options.sharedPoolEnabled },
    accounts: [],
    uid: 'uid-a',
  };
  const record = { api: [], toast: [], modal: [], render: 0, count: 0, poolBtn: 0, load: 0 };
  const sandbox = {
    sessionsState: state,
    sessionsPane: pane,
    root: {},
    document: { title: '' },
    WBS_LANGUAGE: 'zh-CN',
    wbsTranslateString: function (value) { return value; },
    tr: function (s) { return s; },
    esc: escapeHtml,
    escAttr: escapeHtml,
    sessTr: function (value) { return value; },
    isSharedPoolEnabledUI: function () { return !!state.sharedPool && !!state.sharedPool.enabled; },
    showSessModal: function (show) {
      record.modal.push(!!show);
      if (!show) pane.__wbsCopyReqSerial += 1;
    },
    toast: function (msg, danger) { record.toast.push({ msg: String(msg), danger: !!danger }); },
    api: function (url, opts) {
      record.api.push({ url: url, opts: opts || null });
      if (url === '/api/sessions/shared-pool') {
        return Promise.resolve({ ok: true, sharedPool: { enabled: false } });
      }
      if (url === '/api/accounts') {
        return Promise.resolve({
          ok: true,
          accounts: [
            { uid: 'uid-a', nickname: '账号 A' },
            { uid: 'uid-b', nickname: '账号 B' },
          ],
          current: { uid: 'uid-a' },
        });
      }
      if (url === '/api/sessions/copy') {
        return Promise.resolve({ ok: true, copied: 1, skipped: 0, conflicts: 0 });
      }
      return Promise.reject(new Error('unexpected ' + url));
    },
    updateSharedPoolButton: function () { record.poolBtn += 1; },
    renderSessions: function () { record.render += 1; },
    updateSessCount: function () { record.count += 1; },
    loadSessions: function () { record.load += 1; },
    sessionCopySummaryText: function () { return '同步完成'; },
    resolveAccountLabel: function (account, fallback) {
      return String((account && (account.nickname || account.uid)) || fallback || '');
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'inject-openCopyModal.js' });
  return { sandbox, state, els: { titleEl, bodyEl, okBtn, targetSelect }, record };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('共享池开启时点击同步先说明原因并给出关闭后继续入口', async () => {
  const { sandbox, state, els, record } = makeModalSandbox({ sharedPoolEnabled: true });
  vm.runInContext("openCopyModal(['task-1']);", sandbox);

  assert.equal(els.titleEl.textContent, '同步前需要关闭共享会话池');
  assert.match(els.bodyEl.innerHTML, /共享会话池开启时所有账号共用同一份会话/);
  assert.equal(els.okBtn.textContent, '关闭并继续');
  assert.equal(els.okBtn.disabled, false, '继续按钮必须可点击');
  assert.equal(record.api.length, 0, '打开说明前不能请求账号列表');
  assert.equal(record.toast.length, 0, '不能再只弹一句无需复制');
  assert.deepEqual(record.modal, [true]);

  assert.equal(typeof els.okBtn.onclick, 'function');
  els.okBtn.onclick();
  await flush();
  await flush();

  const poolCall = record.api.find(function (item) { return item.url === '/api/sessions/shared-pool'; });
  assert.ok(poolCall, '必须请求关闭共享会话池');
  assert.equal(poolCall.opts.method, 'POST');
  assert.deepEqual(JSON.parse(poolCall.opts.body), { enabled: false });
  assert.equal(state.sharedPool.enabled, false, '关闭成功后要同步本地状态');
  assert.equal(record.poolBtn, 1, '共享池按钮状态要刷新');
  assert.ok(record.render >= 1, '列表要按新状态重绘');
  assert.ok(record.count >= 1);
  assert.ok(record.toast.some(function (t) { return /共享会话池已关闭 可以继续同步/.test(t.msg); }));

  const accountsCall = record.api.find(function (item) { return item.url === '/api/accounts'; });
  assert.ok(accountsCall, '关闭共享池后要继续进入目标账号弹窗');
  assert.match(els.bodyEl.innerHTML, /id="wbs-sess-target"/);
  assert.equal(els.okBtn.disabled, false, '目标账号加载完成后确定按钮可点击');
});

test('共享池关闭时单条同步直接进入目标账号弹窗并提交复制', async () => {
  const { sandbox, els, record } = makeModalSandbox({ sharedPoolEnabled: false });
  vm.runInContext("openCopyModal(['task-1']);", sandbox);

  assert.equal(els.okBtn.disabled, true, '账号列表加载完成前确定按钮保持禁用');
  assert.equal(record.api.length, 1);
  await flush();
  await flush();

  assert.match(els.bodyEl.innerHTML, /id="wbs-sess-target"/);
  assert.equal(els.okBtn.disabled, false);
  els.targetSelect.value = 'uid-b';
  els.okBtn.onclick();
  await flush();
  await flush();

  const copyCall = record.api.find(function (item) { return item.url === '/api/sessions/copy'; });
  assert.ok(copyCall, '必须提交单条复制请求');
  assert.deepEqual(JSON.parse(copyCall.opts.body), { ids: ['task-1'], targetUid: 'uid-b' });
  assert.ok(record.toast.some(function (t) { return /同步完成/.test(t.msg); }));
});

// ===== 5. 新增界面文案必须有英文译文 =====
test('共享池同步说明文案具备英文译文', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start);
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  const en = (value) => sandbox.wbsTranslateString(value, 'en');
  const keys = [
    '同步前需要关闭共享会话池',
    '共享会话池开启时所有账号共用同一份会话 切换账号只转移归属 单条同步无法指定目标账号 关闭共享会话池不会删除或改动会话数据 各账号将恢复独立的会话列表',
    '关闭并继续',
    '共享会话池已关闭 可以继续同步',
  ];
  for (const key of keys) {
    const translated = en(key);
    assert.notEqual(translated, key, `${key} 缺少英文译文`);
    assert.doesNotMatch(translated, /[\u4e00-\u9fff]/, `${key} 的英文译文不能残留中文`);
  }
});

test('概要不再统计已连接数，只报会话条数与总大小', () => {
  const start = injectSource.indexOf('    function updateSessionSummary(countEl) {');
  const end = injectSource.indexOf('    function isSharedPoolEnabledUI(', start);
  assert.ok(start > 0 && end > start, '找不到 updateSessionSummary');
  const body = injectSource.slice(start, end);
  // 连接状态在行内胶囊和会话连接图上看：概要再算一遍只会和行上的状态打架。
  assert.doesNotMatch(body, /已连接/, '概要不再出现已连接');
  assert.doesNotMatch(body, /autoCopySession/, '不再按行标记统计连接数');
  assert.match(body, /共 <strong>' \+ sessionCopyCountText/, '要报会话数');
  assert.match(body, /总大小 <strong>' \+ sessionCopySizeText/, '要报总大小');
  // 死代码一并清掉，避免又有人拿会话总数顶替。
  assert.equal(injectSource.indexOf('function activeAutoCopyCount()'), -1, '不得留下已连接计数死代码');
});


// ===== 组头：整组已经被同步设置带过去时，不再摆一个看着像没连上的同步按钮 =====
test('同步会话把整组都带到同一批账号时，组头按已连接画', () => {
  const settings = {
    mode: 'session',
    accounts: [{ uid: 'uid-b', nickname: '贝塔' }],
    targets: { default: null, workspaces: {}, sessions: {} },
  };
  const twoSynced = [
    Object.assign({}, normalSession, { autoCopySession: true }),
    Object.assign({}, normalSession, { id: 'sess-2', autoCopySession: true }),
  ];
  const { html } = renderSessionsInSandbox(twoSynced, { sharedPool: { enabled: false }, syncSettings: settings });
  const head = syncTagMarkup(html, 'workspace');
  assert.match(head, /is-on/, '整组都已同步，组头画成已连接');
  assert.match(head, /wbs-sess-link-all/, '落点是全部账号，组头画「全」');
  // 自己没写工作区规则：点开仍然是「连接」，不会有「断开连接」这种落不了地的入口。
  assert.match(head, /data-link-linked="0"/, '继承来的状态不当作显式工作区规则');
  assert.match(head, /已随同步设置同步到全部账号/, '标题说明这是跟着同步设置来的');

  const partly = renderSessionsInSandbox(
    [twoSynced[0], Object.assign({}, normalSession, { id: 'sess-2' })],
    { sharedPool: { enabled: false }, syncSettings: settings }
  );
  assert.doesNotMatch(syncTagMarkup(partly.html, 'workspace'), /is-on/, '还有没同步的会话时组头保留同步按钮');
});

// ===== 连接浮层：账号名与账号卡片同一口径，脱敏只跟账号页那个开关 =====
function renderPopAccounts(options) {
  const code = [
    sliceSource('    function looksOfficiallyMasked(value) {', '    // 卡片标题：备注优先，其次官方昵称', 'looksOfficiallyMasked'),
    sliceSource('    function accountDisplayName(account, masked) {', '    // 账号设置弹窗里的账号标识', 'accountDisplayName'),
    sliceSource('    function maskAccountName(name) {', '    function maskAccountId(v) {', 'maskAccountName'),
    sliceSource('    function maskAccountId(v) {', '    // 脱敏开关是账号页那一个', 'maskAccountId'),
    sliceSource('    function accountMaskOn() {', '    // 手机号走账号规则', 'accountMaskOn'),
    sliceSource('    function maskAccountLabel(label) {', '    // 眼睛按钮 + 卡片文本联动', 'maskAccountLabel'),
    sliceSource('    function localAccountByUid(uid) {', '    function refresh() {', 'accountLabelHelpers'),
    sliceSource('    function syncSettingsAccounts() {', '    function syncTargetAccounts(uids) {', 'syncSettingsAccounts'),
    sliceSource('    function sessPopAccountLabel(account) {', '    function sessPopAccountsHtml(selected) {', 'sessPopAccountLabel'),
    sliceSource('    function sessPopAccountsHtml(selected) {', '    function sessPopCheckedUids() {', 'sessPopAccountsHtml'),
  ].join('\n');
  const sandbox = {
    WBS_ACCOUNT_MASK_KEY: 'workdaddy.account.mask.workbuddy-cn',
    localStorage: { getItem: function (key) { return options.mask ? '1' : null; } },
    sessionsState: {
      accounts: options.local || [],
      syncSettings: { accounts: options.accounts || [] },
    },
    esc: escapeHtml,
    escAttr: escapeHtml,
    sessTr: function (value) { return value; },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'inject-sessPopAccounts.js' });
  return vm.runInContext('sessPopAccountsHtml(null)', sandbox);
}

test('浮层账号名跟随账号页脱敏开关，未脱敏时显示全称', () => {
  const accounts = [{ uid: 'uid-a', nickname: '178****2089', current: true }];
  const local = [{ uid: 'uid-a', nickname: '178****2089', phone: '17812342089', note: '' }];
  // 账号页没点眼睛：官方那条脱敏昵称不再顶到名称上，显示完整手机号。
  const plain = renderPopAccounts({ accounts: accounts, local: local, mask: false });
  assert.match(plain, /17812342089/, '未脱敏时显示完整手机号');
  assert.doesNotMatch(plain, /178\*\*\*\*2089/, '不再显示官方脱敏昵称');
  // 账号页点了眼睛：按账号规则脱敏。
  const masked = renderPopAccounts({ accounts: accounts, local: local, mask: true });
  assert.match(masked, /178\*\*\*\*2089/, '脱敏时按账号规则打码');
  assert.doesNotMatch(masked, /17812342089/, '脱敏后不再出现完整手机号');
  // 备注优先，且跟随同一个开关。
  const noted = [{ uid: 'uid-a', nickname: 'x', phone: '17812342089', note: '工作号' }];
  assert.match(renderPopAccounts({ accounts: accounts, local: noted, mask: false }), /工作号/);
  assert.match(renderPopAccounts({ accounts: accounts, local: noted, mask: true }), /工\*号/);
  // 拿不到本地账号（没加载完）时退回同步设置里的昵称，同样跟随开关。
  assert.match(renderPopAccounts({ accounts: [{ uid: 'uid-b', nickname: '贝塔' }], local: [], mask: false }), /贝塔/);
  assert.match(renderPopAccounts({ accounts: [{ uid: 'uid-b', nickname: '贝塔' }], local: [], mask: true }), /\*\*/);
});

test('连接浮层列表加宽加高，账号多时一屏看得下', () => {
  assert.match(injectSource, /\.wbs-sess-pop\{[^}]*width:300px/, '浮层加宽到 300px');
  assert.match(injectSource, /\.wbs-sess-pop-list\{[^}]*max-height:302px/, '列表加高到 302px');
  assert.match(injectSource, /\.wbs-sess-pop-list\{[^}]*overflow-y:auto/, '超出时自己滚动，不把按钮顶出窗口');
});
