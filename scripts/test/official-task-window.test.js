'use strict';

// 会话任务列表窗口的展示口径：
//   1. 账号行只显示账号名，执行时间统一在上面那行，不在每个账号后面重复；
//   2. 执行范围只有两个取值，点哪个就是哪个，不再有「跟随默认」这条清除路径；
//   3. 副标题只报数量，不再用「·」把几段说明拼成一句；
//   4. 脱敏跟随账号页同一个开关，账号页点了眼睛这里才脱敏。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function sliceFn(name) {
  const marker = 'function ' + name + '(';
  const start = injectSource.indexOf(marker);
  assert.notEqual(start, -1, '找不到 ' + name);
  const rest = injectSource.slice(start + marker.length);
  const next = /\n    function [A-Za-z0-9_]+\(/.exec(rest);
  assert.ok(next, name + ' 必须和下一个同级函数相邻');
  return injectSource.slice(start, start + marker.length + next.index);
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function createStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
  };
}

function makeEl() {
  return { innerHTML: '', textContent: '', hidden: false, disabled: false };
}

function renderWindow(options) {
  const maskEl = makeEl();
  const subEl = makeEl();
  const listEl = makeEl();
  const pane = { querySelector: (sel) => (sel === '#wbs-oat-mask' ? maskEl : null) };
  maskEl.querySelector = (sel) => ({
    '#wbs-oat-sub': subEl,
    '#wbs-oat-list': listEl,
  })[sel] || null;
  maskEl.querySelectorAll = () => [];

  const localStorage = createStorage(options.mask === undefined ? {} : { 'workdaddy.account.mask.workbuddy-cn': options.mask });
  const sandbox = {
    WBS_ACCOUNT_MASK_KEY: 'workdaddy.account.mask.workbuddy-cn',
    WBS_LANGUAGE: 'zh',
    localStorage,
    Promise,
    JSON,
    String,
    Object,
    Array,
    Number,
    Date,
    isFinite,
    isNaN,
    RegExp,
    esc: escapeHtml,
    escAttr: escapeHtml,
    officialTaskTr: (value) => String(value),
    sessionsPane: pane,
    sessionsState: {
      officialTasks: options.groups,
      officialAccounts: options.accounts || ACCOUNTS,
      accounts: options.localAccounts || [],
      officialTaskBusy: false,
      officialTaskExpanded: {},
      officialTaskQuery: '',
      autoSyncAutomations: options.autoSyncAutomations !== false,
    },
  };
  vm.createContext(sandbox);
  const code = [
    'looksOfficiallyMasked',
    'maskAccountName',
    'maskAccountId',
    'accountMaskOn',
    'maskAccountLabel',
    'accountDisplayName',
    'officialTaskAccountLabel',
    'officialTaskTime',
    'officialTaskScheduleText',
    'renderOfficialTasks',
  ].map(sliceFn).join('\n');
  vm.runInContext(code, sandbox);
  vm.runInContext('renderOfficialTasks();', sandbox);
  return { list: listEl.innerHTML, sub: subEl.innerHTML };
}

const ACCOUNTS = [
  { uid: 'u1', name: '15512345678' },
  { uid: 'u2', name: '小明的备用号' },
];

const GROUPS = [{
  id: 'g1',
  name: '每天早上汇总',
  scope: 'per-account',
  scopeOverride: true,
  scheduleType: 'rrule',
  rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
  nextRunAt: Date.UTC(2026, 11, 13, 1, 0),
  running: false,
  isNew: false,
  accounts: [
    { uid: 'u1', nextRunAt: Date.UTC(2026, 11, 13, 1, 0) },
    { uid: 'u2', nextRunAt: Date.UTC(2026, 11, 12, 1, 0) },
  ],
}];

test('账号行只显示账号名，执行时间不再重复在下面', () => {
  const { list } = renderWindow({ groups: GROUPS, mask: '0' });
  assert.match(list, /15512345678/, '未脱敏时显示手机号');
  assert.match(list, /小明的备用号/, '未脱敏时显示备注');
  assert.doesNotMatch(list, /wbs-oat-acc-time/, '账号后面不再挂执行时间');
  assert.doesNotMatch(list, /is-behind/, '去掉时间后不再标「落后」');
  assert.doesNotMatch(list, /未安排/, '不再渲染未安排占位');
  assert.match(list, /wbs-oat-chip is-next/, '下次执行时间仍在上面的信息行');
});

test('执行范围只剩两个选项，不再有跟随默认与单独设置', () => {
  const { list } = renderWindow({ groups: GROUPS, mask: '0' });
  assert.doesNotMatch(list, /data-oat-reset/, '不再渲染跟随默认按钮');
  assert.doesNotMatch(list, /单独设置/, '不再渲染单独设置标签');
  assert.match(list, /data-oat-scope="per-account"/, '每账号仍可直接点');
  assert.match(list, /data-oat-scope="once"/, '只跑一次仍可直接点');
});

test('副标题不用特殊符号拼接，只报数量', () => {
  const { sub } = renderWindow({ groups: GROUPS, mask: '0' });
  assert.doesNotMatch(sub, /·/, '不再用间隔号把几段说明拼起来');
  assert.match(sub, /共 1 个任务/, '任务数保留');
  assert.doesNotMatch(sub, /只跑一次/, '只跑一次的条数不再重复出现在副标题');
});

test('脱敏跟随账号页同一个开关', () => {
  const off = renderWindow({ groups: GROUPS, mask: '0' });
  assert.match(off.list, /15512345678/, '账号页没点脱敏时这里保持明文');
  const on = renderWindow({ groups: GROUPS, mask: '1' });
  assert.match(on.list, /155\*\*\*\*5678/, '账号页点了脱敏时这里按账号规则脱敏');
  assert.match(on.list, /小\*\*\*\*号/, '备注按姓名规则脱敏');
  assert.doesNotMatch(on.list, /15512345678/, '脱敏后不再出现完整手机号');
  const missing = renderWindow({ groups: GROUPS });
  assert.match(missing.list, /15512345678/, '没有记录时默认不脱敏');
});

test('优先用账号卡片的口径，备注与手机号按本地账号取', () => {
  const localAccounts = [
    { uid: 'u1', note: '工作号', phone: '15512345678', nickname: '151****6231' },
    { uid: 'u2', phone: '13800001111', nickname: '个人号' },
  ];
  const groups = [{
    id: 'g3',
    name: '任务',
    scope: 'per-account',
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
    accounts: [{ uid: 'u1' }, { uid: 'u2' }],
  }];
  const plain = renderWindow({ groups, localAccounts, mask: '0' });
  assert.match(plain.list, /工作号/, '未脱敏时备注照原样显示');
  assert.match(plain.list, /个人号/, '有昵称时优先显示昵称');
  assert.doesNotMatch(plain.list, /13800001111/, '昵称可用时手机号不顶到名称上');
  assert.doesNotMatch(plain.list, /151\*\*\*\*6231/, '官方脱敏昵称不顶到名称上');
  const masked = renderWindow({ groups, localAccounts, mask: '1' });
  assert.match(masked.list, /工\*号/, '备注按姓名规则脱敏');
  assert.match(masked.list, /个\*号/, '昵称按姓名规则脱敏');
});

test('官方已脱敏的昵称不会被再脱一层', () => {
  const groups = [{
    id: 'g2',
    name: '任务',
    scope: 'once',
    scheduleType: 'once',
    scheduledAt: Date.UTC(2026, 11, 14, 1, 0),
    accounts: [{ uid: 'u9' }],
  }];
  const { list } = renderWindow({ groups, accounts: [{ uid: 'u9', name: '178****2089' }], mask: '1' });
  assert.match(list, /178\*\*\*\*2089/, '官方脱敏串原样保留');
});

test('执行范围只有两个取值，空值按每账号提交', () => {
  let body = null;
  let message = '';
  const sandbox = {
    JSON,
    sessionsState: { officialTaskBusy: false },
    renderOfficialTasks() {},
    finishOfficialTaskChange() {},
    api(url, options) {
      body = JSON.parse(options.body);
      return {
        then(onFulfilled) { onFulfilled({}); return { catch() {} }; },
        catch() {},
      };
    },
  };
  vm.createContext(sandbox);
  // 真实实现里 finishOfficialTaskChange 负责把 busy 复位，这里同样要复位，
  // 否则第二次点击会被「正在提交」挡掉，测不到取值规范化。
  sandbox.finishOfficialTaskChange = (text) => {
    message = text;
    sandbox.sessionsState.officialTaskBusy = false;
  };
  vm.runInContext(sliceFn('setOfficialTaskScope'), sandbox);
  sandbox.setOfficialTaskScope('g1', '');
  assert.equal(body.scope, 'per-account', '空值不能原样提交，后端只认两个取值');
  assert.equal(message, '已改为每账号执行一次');
  sandbox.setOfficialTaskScope('g1', 'once');
  assert.equal(body.scope, 'once');
  assert.equal(message, '已改为只跑一次');
});

test('会话任务列表按钮跟在执行范围下拉后面，两者都靠左', () => {
  const rowStart = injectSource.indexOf('id="wbs-sess-syncbar"');
  const rowEnd = injectSource.indexOf('id="wbs-sess-export-progress"', rowStart);
  assert.ok(rowStart > 0 && rowEnd > rowStart, '找不到同步定时任务行');
  const row = injectSource.slice(rowStart, rowEnd);
  // 执行范围用主题化下拉，不再是分段按钮：主界面一行要放得下开关、范围与列表入口。
  const scope = row.indexOf('id="wbs-sess-official-scope-select"');
  const toggle = row.indexOf('id="wbs-sess-auto-automations"');
  const list = row.indexOf('id="wbs-sess-official-list"');
  assert.ok(toggle > 0 && scope > toggle && list > scope, '顺序必须是开关 → 执行范围 → 会话任务列表');
  assert.doesNotMatch(injectSource, /#wbs-sess-official-list\{margin-left:auto\}/, '不能用 margin-left:auto 把它推到右边');
  // 这一行必须在会话页主界面，不在同步设置弹窗里：弹窗只留同步方式与目标账号。
  const dialogStart = injectSource.indexOf('id="wbs-sess-settings-modal"');
  const dialogEnd = injectSource.indexOf('id="wbs-sess-export-progress"', dialogStart);
  const dialog = injectSource.slice(dialogStart, dialogEnd);
  assert.doesNotMatch(dialog, /id="wbs-sess-auto-automations"/, '同步定时任务不能再塞进同步设置弹窗');
});

test('入口与窗口标题写定时任务列表，不再叫会话任务列表', () => {
  // 这个入口进去看的是「定时任务会在哪个账号重跑」，叫会话任务列表会让人以为
  // 它和左边的会话列表是同一份东西。
  assert.match(injectSource, /id="wbs-sess-official-list"[^>]*aria-label="定时任务列表"/);
  assert.match(injectSource, /id="wbs-sess-official-list"[^>]*title="定时任务列表"/);
  assert.match(injectSource, /<span class="wbs-sess-official-label">定时任务列表<\/span>/);
  assert.match(injectSource, /id="wbs-oat-title">定时任务列表</);
  assert.doesNotMatch(injectSource, /会话任务列表/, '旧名不能再出现在界面文案与注释里');
  // 英文词条跟着改名，否则英文环境下按钮还是中文。
  assert.match(injectSource, /'定时任务列表': 'Scheduled task list'/);
});

test('已补跑任务显示补跑标记并隐藏补跑按钮，确认文案写明同一周期只补跑一次', () => {
  const missedAt = Date.UTC(2026, 11, 15, 1, 0);
  const missed = { ...GROUPS[0], missed: true, missedAt, rerunBlocked: false };
  const available = renderWindow({ groups: [missed], mask: '0' });
  assert.match(available.list, /data-oat-run="g1"/, '未补跑的错过任务仍能补跑');
  const blocked = renderWindow({
    groups: [{ ...missed, rerunBlocked: true, manualRerunAt: Date.UTC(2026, 11, 15, 2, 0) }],
    mask: '0',
  });
  assert.match(blocked.list, /is-rerun/, '已补跑要有视觉标记');
  assert.match(blocked.list, /已补跑/);
  assert.doesNotMatch(blocked.list, /data-oat-run/, '同一周期只补跑一次，不再显示补跑按钮');
  assert.match(injectSource, /把下次执行时间改到现在 客户端会尽快执行一次 同一周期只补跑一次/);
  assert.match(injectSource, /'同一周期只补跑一次': 'A missed slot can only be rerun once'/);
  assert.match(injectSource, /'已补跑': 'Rerun requested'/);
});
