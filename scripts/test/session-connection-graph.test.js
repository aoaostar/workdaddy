'use strict';

// 会话连接图：大窗口里点节点连线，两个方向都要能连（先会话后账号，或先账号后会话），
// 账号颜色要跟自己的连线一致，窗口要能缩放拖动。这里直接跑 connGraphClick 的真实源码，
// 只把渲染与设置读取换成桩，避免「原型上点得通、上线后点不动」。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

function sliceSource(from, to, label) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, `${label} 源码切片失败`);
  return injectSource.slice(start, end);
}

function graphSandbox() {
  // 切片要带上点击前的几个小工具（选哪一侧、目标是谁、虚线锚点），否则状态机跑不起来。
  const start = injectSource.indexOf('    // 手里选中的是哪一侧：两侧永远只有一侧有选中');
  const end = injectSource.indexOf('    function wireSessPop() {');
  assert.ok(start > 0 && end > start, 'connGraphClick 源码切片失败');
  // 连线已经画在 Canvas 上，命中靠几何：这里只把「算不算点到线」换成可注入的桩，
  // 点节点之后的状态机仍然跑真实源码。
  const canvasEl = {
    getBoundingClientRect: function () { return { left: 0, top: 0, width: 900, height: 600 }; },
    querySelector: function () { return { getContext: function () { return null; } }; },
  };
  const sandbox = {
    connGraphPicked: null,
    connGraphPending: null,
    // 新交互引入的手势与线条选中状态：函数体直接读写这些顶层变量。
    connEdgeSel: [],
    connEdgeBusy: false,
    connMarquee: null,
    connPress: null,
    connPan: null,
    connConfirmBox: { w: 0, h: 0 },
    connModel: null,
    hitEdge: null,
    renders: 0,
    toasts: [],
    sessionsState: { syncSettingsAt: 1 },
    renderSessionsCount: 0,
    loadSyncSettingsCount: 0,
    loadSessionsCount: 0,
    renderSessions: function () { sandbox.renderSessionsCount += 1; },
    loadSyncSettings: function () { sandbox.loadSyncSettingsCount += 1; },
    loadSessions: function () { sandbox.loadSessionsCount += 1; },
    document: {
      getElementById: function (id) { return id === 'wbs-conn-canvas' ? canvasEl : null; },
    },
    connGraphHitEdge: function () { return sandbox.hitEdge || null; },
    // 多选集：connGraphClick 只改这份状态，真实实现落在 connLayerState 上。
    focus: [],
    connGraphOrder: ['workspace:E:\\proj', 'account:uid-a', 'account:uid-b', 'account:all', 'session:sess-1', 'session:sess-2', 'session:s1', 'session:sess-9'],
    connGraphSelAnchor: -1,
    connGraphAccAnchor: -1,
    connGraphTargetOrder: ['workspace:E:////proj', 'session:sess-1', 'session:sess-2', 'session:s1', 'session:sess-9'],
    connGraphAccOrder: ['account:uid-a', 'account:uid-b', 'account:all'],
    connLayerSelAnchor: -1,
    connLayerId: function (kind, key) { return kind + ':' + String(key); },
    connFocusIds: function () { return sandbox.focus.slice(); },
    connFocusSet: function (ids) { sandbox.focus = (ids || []).slice(); },
    connFocusOnly: function (id) {
      sandbox.focus = sandbox.focus.length === 1 && sandbox.focus[0] === id ? [] : [id];
    },
    connFocusToggle: function (id) {
      const next = sandbox.focus.slice();
      const at = next.indexOf(id);
      if (at >= 0) next.splice(at, 1); else next.push(id);
      sandbox.focus = next;
    },
    connFocusRange: function (order, a, b) {
      sandbox.focus = order.slice(Math.min(a, b), Math.max(a, b) + 1);
    },
    renderConnGraph: function () { sandbox.renders += 1; },
    // 共享池只读开关：默认关闭，只读用例里由 sandbox.readOnly 打开。
    connGraphReadOnly: function () { return sandbox.readOnly === true; },
    connGraphUidLabel: function (uid) { return uid === 'all' ? '全部账号' : '账号' + uid; },
    connGraphSessionExplicit: function () { return undefined; },
    connGraphWorkspaceExplicit: function () { return undefined; },
    syncTargetUidsFor: function () { return sandbox.effectiveUids === undefined ? null : sandbox.effectiveUids; },
    syncSettingsAccounts: function () { return [{ uid: 'uid-a' }, { uid: 'uid-b' }]; },
    toast: function (message) { sandbox.toasts.push(message); },
    sessTr: function (value) { return String(value); },
    // 提交换成记录：确认按钮按几次、每条目标落什么名单，这里看得见。
    submits: [],
    submitSessConnection: function (target, enabled, uids, opts) {
      sandbox.submits.push({ key: target.key, mode: target.mode, enabled: enabled, uids: uids, quiet: !!(opts && opts.quiet) });
      var handler = sandbox.submitHandler;
      if (typeof handler === 'function') {
        try { return Promise.resolve(handler(target, enabled, uids, opts)); }
        catch (error) {
          if (opts && typeof opts.onError === 'function') opts.onError(error);
          return Promise.resolve(null);
        }
      }
      return Promise.resolve(true);
    },
    connRefreshSelectionVisual: function () {},
    root: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.click = connGraphClick;\nthis.apply = connGraphApply;\nthis.disconnect = connGraphDisconnectSelected;\nthis.edgeIdOf = connEdgeIdOf;', sandbox, { filename: 'inject-connGraphClick.js' });
  return sandbox;
}

function nodeTarget(kind, attrs) {
  const map = Object.assign({ 'data-conn-kind': kind }, attrs || {});
  const el = {
    getAttribute: function (name) { return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null; },
    closest: function (selector) {
      if (selector === '[data-conn-edge]') return null;
      if (selector === '[data-conn-kind]') return el;
      return null;
    },
  };
  return el;
}

const click = (box, target) => box.click({ target: target });

test('先点会话再点账号：名单里补上这颗账号', () => {
  const box = graphSandbox();
  click(box, nodeTarget('session', {
    'data-conn-key': 'sess-1', 'data-conn-label': '会话一', 'data-conn-uids': 'uid-a', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E:\\x',
  }));
  assert.equal(box.connGraphPicked.mode, 'session');
  assert.deepEqual(Array.from(box.connGraphPicked.uids), ['uid-a']);
  click(box, nodeTarget('account', { 'data-conn-key': 'uid-b', 'data-conn-uid': 'uid-b' }));
  assert.equal(box.connGraphPending.action, 'link');
  assert.deepEqual(Array.from(box.connGraphPending.uids), ['uid-a', 'uid-b']);
  assert.equal(box.connGraphPending.accountUid, 'uid-b');
  // 目标仍是会话：确认后按这颗会话写名单。
  assert.equal(box.connGraphPicked.mode, 'session');
});

test('连点第二颗账号接着上一次的待确认名单，不把第一颗丢掉', () => {
  const box = graphSandbox();
  click(box, nodeTarget('session', {
    'data-conn-key': 'sess-1', 'data-conn-label': '会话一', 'data-conn-uids': '', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E:\\x',
  }));
  click(box, nodeTarget('account', { 'data-conn-key': 'uid-a', 'data-conn-uid': 'uid-a' }));
  assert.deepEqual(Array.from(box.connGraphPending.uids), ['uid-a']);
  click(box, nodeTarget('account', { 'data-conn-key': 'uid-b', 'data-conn-uid': 'uid-b' }));
  assert.deepEqual(Array.from(box.connGraphPending.uids), ['uid-a', 'uid-b'], '多选账号要累加，不是替换');
  assert.equal(box.connGraphPending.accountLabel, '账号uid-a +1', '页脚只报第一颗加数量');
});

test('先点账号再点会话也能连上，顺序不限', () => {
  const box = graphSandbox();
  click(box, nodeTarget('account', { 'data-conn-key': 'uid-b', 'data-conn-uid': 'uid-b' }));
  assert.equal(box.connGraphPicked.mode, 'account');
  assert.equal(box.connGraphPicked.key, 'uid-b');
  assert.equal(box.connGraphPending, null, '选账号时只选中，不直接产生待确认');
  click(box, nodeTarget('session', {
    'data-conn-key': 'sess-2', 'data-conn-label': '会话二', 'data-conn-uids': '', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E:\\x',
  }));
  assert.equal(box.connGraphPending.action, 'link');
  assert.deepEqual(Array.from(box.connGraphPending.uids), ['uid-b']);
  assert.equal(box.connGraphPending.accountUid, 'uid-b');
  // 待确认的目标是刚点的这颗会话，确认时按它落名单。
  assert.equal(box.connGraphPending.targets.length, 1);
  assert.equal(box.connGraphPending.targets[0].key, 'sess-2');
});

test('账号侧先点「全部账号」再点工作区：名单不限账号', () => {
  const box = graphSandbox();
  click(box, nodeTarget('account', { 'data-conn-key': 'all', 'data-conn-uid': 'all' }));
  click(box, nodeTarget('workspace', {
    'data-conn-key': 'E:\\proj', 'data-conn-label': '项目', 'data-conn-uids': 'uid-a', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E:\\proj',
  }));
  assert.equal(box.connGraphPending.action, 'link');
  assert.equal(box.connGraphPending.uids, null, '全部账号写 null，表示不再限定名单');
  assert.equal(box.connGraphPending.accountUid, 'all');
  assert.equal(box.connGraphPending.targets[0].key, 'E:\\proj');
});

test('同一颗账号再点一次取消选中，点空白也取消', () => {
  const box = graphSandbox();
  const account = { 'data-conn-key': 'uid-a', 'data-conn-uid': 'uid-a' };
  click(box, nodeTarget('account', account));
  click(box, nodeTarget('account', account));
  assert.equal(box.connGraphPicked, null);
  click(box, nodeTarget('session', { 'data-conn-key': 's1', 'data-conn-uids': '' }));
  assert.ok(box.connGraphPicked);
  click(box, { closest: function () { return null; } });
  assert.equal(box.connGraphPicked, null);
  assert.equal(box.connGraphPending, null);
});

test('会话和工作区左击选中后再左击一次取消选中', () => {
  const box = graphSandbox();
  const session = nodeTarget('session', {
    'data-conn-key': 'sess-1', 'data-conn-label': '会话一', 'data-conn-uids': 'uid-a', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E:\\x',
  });
  const workspace = nodeTarget('workspace', {
    'data-conn-key': 'E:\\proj', 'data-conn-label': '项目', 'data-conn-uids': 'uid-a', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E:\\proj',
  });
  click(box, session);
  assert.equal(box.connGraphPicked.key, 'sess-1');
  assert.deepEqual(Array.from(box.focus), ['session:sess-1']);
  click(box, session);
  assert.equal(box.connGraphPicked, null, '会话再点取消 picked');
  assert.deepEqual(Array.from(box.focus), [], '会话再点清空选中');
  assert.equal(box.connGraphSelAnchor, -1, '取消后锚点一并清掉');

  click(box, workspace);
  assert.equal(box.connGraphPicked.mode, 'workspace');
  assert.deepEqual(Array.from(box.focus), ['workspace:E:\\proj']);
  click(box, workspace);
  assert.equal(box.connGraphPicked, null, '工作区再点取消 picked');
  assert.deepEqual(Array.from(box.focus), [], '工作区再点清空选中');
  assert.equal(box.connGraphSelAnchor, -1, '工作区取消后锚点一并清掉');
});

test('框选或图层行只留下 focus 选中时，左击节点一次即取消而不是换一种选中', () => {
  const box = graphSandbox();
  const session = nodeTarget('session', {
    'data-conn-key': 'sess-1', 'data-conn-label': '会话一', 'data-conn-uids': 'uid-a', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E:\\x',
  });
  box.focus = ['session:sess-1'];
  click(box, session);
  assert.equal(box.connGraphPicked, null, '不再把仅 focus 选中的节点改成 picked');
  assert.deepEqual(Array.from(box.focus), [], 'focus 选中同样能点一次取消');
});

test('待确认连接里再左击已选会话或工作区取消选中，摘空后保留账号选中', () => {
  const box = graphSandbox();
  const account = nodeTarget('account', { 'data-conn-key': 'uid-a', 'data-conn-uid': 'uid-a' });
  const s1 = nodeTarget('session', {
    'data-conn-key': 'sess-1', 'data-conn-label': '会话一', 'data-conn-uids': '', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E:\\x',
  });
  const s2 = nodeTarget('session', {
    'data-conn-key': 'sess-2', 'data-conn-label': '会话二', 'data-conn-uids': '', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E:\\x',
  });
  click(box, account);
  click(box, s1);
  assert.equal(box.connGraphPending.targets.length, 1);
  click(box, s2);
  assert.equal(box.connGraphPending.targets.length, 2, '点第二颗会话加入待确认');
  click(box, s2);
  assert.equal(box.connGraphPending.targets.length, 1, '再点已选会话从待确认里摘掉');
  assert.equal(box.connGraphPending.targets[0].key, 'sess-1');
  click(box, s1);
  assert.equal(box.connGraphPending, null, '摘空后取消待确认');
  assert.equal(box.connGraphPicked, null, '取消选中不再留着 picked');
  assert.deepEqual(Array.from(box.focus), ['account:uid-a'], '账号侧选中保留');

  // 先选会话再点账号的路径：再点会话同样取消待确认与选中。
  const box2 = graphSandbox();
  const account2 = nodeTarget('account', { 'data-conn-key': 'uid-a', 'data-conn-uid': 'uid-a' });
  const target2 = nodeTarget('session', {
    'data-conn-key': 'sess-1', 'data-conn-label': '会话一', 'data-conn-uids': '', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E:\\x',
  });
  click(box2, target2);
  click(box2, account2);
  assert.equal(box2.connGraphPending.targets.length, 1);
  click(box2, target2);
  assert.equal(box2.connGraphPending, null);
  assert.equal(box2.connGraphPicked, null);
  assert.deepEqual(Array.from(box2.focus), ['account:uid-a'], '账号侧选中保留');
});

test('左键点连线只选中线条，不生成旧 unlink 待确认，也不立即发请求', () => {
  const box = graphSandbox();
  click(box, nodeTarget('account', { 'data-conn-key': 'uid-b', 'data-conn-uid': 'uid-b' }));
  // 连线在 Canvas 上，点击由几何命中给出这条线的归属。
  box.hitEdge = { kind: 'session', key: 'sess-9', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  click(box, { closest: function () { return null; } });
  assert.equal(box.connGraphPending, null, '点线不再生成旧 unlink 待确认');
  assert.equal(box.connGraphPicked, null, '点线也不再只选所属节点');
  assert.deepEqual(Array.from(box.focus), [], '选线时清掉节点选择');
  assert.deepEqual(Array.from(box.connEdgeSel), [box.edgeIdOf('session', 'sess-9', 'uid-a', 'uid-b')], '只把这条线放进线条选中集合');
  assert.equal(box.submits.length, 0, '选线本身不立即发请求');
});

test('未选账号时点连线也选中线条查看，不再只聚焦所属节点', () => {
  const box = graphSandbox();
  box.hitEdge = { kind: 'session', key: 'sess-9', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  click(box, { closest: function () { return null; } });
  assert.equal(box.connGraphPending, null);
  assert.deepEqual(Array.from(box.focus), [], '点线不再只把所属节点带进视野');
  assert.deepEqual(Array.from(box.connEdgeSel), [box.edgeIdOf('session', 'sess-9', 'uid-a', 'uid-b')]);
  assert.equal(box.submits.length, 0);
});

test('只读时也能选中线条查看，但不出现删除能力也不发请求', () => {
  const box = graphSandbox();
  box.readOnly = true;
  box.hitEdge = { kind: 'session', key: 'sess-9', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  click(box, { closest: function () { return null; } });
  assert.equal(box.connGraphPending, null);
  const id = box.edgeIdOf('session', 'sess-9', 'uid-a', 'uid-b');
  assert.deepEqual(Array.from(box.connEdgeSel), [id], '只读也可以选中线条查看');
  box.disconnect();
  assert.equal(box.submits.length, 0, '只读不发任何请求');
  assert.deepEqual(Array.from(box.connEdgeSel), [id], '只读不执行断开也不清掉查看中的线');
});

// ---- 窗口本身：标题、置顶提示、缩放拖动、账号配色 ----

test('连接图窗口标题是会话连接图，提示行固定在画布上方', () => {
  assert.match(injectSource, /id="wbs-conn-title">会话连接图</);
  assert.match(injectSource, /id="wbs-conn-title">会话连接图<\/div>[\s\S]{0,120}会话和工作区与账号的连接/);
  // 只读标记与标题同一行，池开启时才出现。
  assert.match(injectSource, /id="wbs-conn-ro" hidden>只读</);
  // 标题与提示行不能被画布盖住，也不能被内容挤走。
  assert.match(injectSource, /\.wbs-conn-head\{position:relative;z-index:2;[^}]*flex:0 0 auto/);
  assert.match(injectSource, /\.wbs-conn-hint\{position:relative;z-index:2;[^}]*flex:0 0 auto/);
  assert.match(injectSource, /\.wbs-conn-canvas\{position:relative;flex:1 1 auto;min-width:0;min-height:0;[^}]*overflow:hidden/);
  // 图与图层同处主体两栏：窄窗口收掉左栏，画布自己撑满。
  assert.match(injectSource, /\.wbs-conn-body\{display:flex;align-items:stretch/);
  assert.match(injectSource, /\.wbs-conn-layers\{display:flex;flex-direction:column;flex:0 0 208px/);
  // 窗口要够大：至少 1100×780 的上限，小屏按视口收。
  assert.match(injectSource, /\.wbs-modal\.wbs-conn-modal\{[^}]*width:min\(1180px,calc\(100vw - 24px\)\)[^}]*height:min\(820px,calc\(100vh - 24px\)\)/);
});

test('滚轮缩放与右键拖动都接在画布上', () => {
  assert.match(injectSource, /canvas\.addEventListener\('wheel',[\s\S]{0,900}?\{ passive: false \}\)/);
  // 画布默认可滚动页面，不拦默认滚轮就没法缩放。
  assert.match(injectSource, /event\.preventDefault\(\);\s*\n\s*var rect = canvas\.getBoundingClientRect\(\);/);
  assert.match(injectSource, /canvas\.addEventListener\('contextmenu', function \(event\) \{ event\.preventDefault\(\); \}\)/);
  // 右键拖动平移；左键任何位置都不触发平移，而是先记录待定手势，移动超过 4px 才进入框选。
  assert.match(injectSource, /if \(event\.button === 2\) \{[\s\S]{0,260}?connPan = \{/, '右键按下进入平移手势');
  assert.match(injectSource, /if \(event\.button !== 0\) return;/, '只有左键进入待定选择/框选手势');
  assert.match(injectSource, /connPress = \{[\s\S]{0,200}?snapshot: connGraphSelectionSnapshot\(\)/, '左键按下只记录待定手势');
  assert.match(injectSource, /if \(dx \* dx \+ dy \* dy <= 16\) return;[\s\S]{0,420}?connMarqueeBegin\(event, press, canvas\)/, '左键移动超过 4px 才进入框选');
  assert.match(injectSource, /if \(pdx \* pdx \+ pdy \* pdy <= 16\) return;[\s\S]{0,160}?connPan\.moved = true;/, '右键移动超过 4px 才开始平移');
  assert.doesNotMatch(injectSource, /event\.button !== 2 && \(event\.button !== 0 \|\| onObject\)/, '左键不再能平移');
  assert.match(injectSource, /\.wbs-conn-canvas\.is-panning\{cursor:grabbing\}/);
  // 缩放只走一个入口：滚轮、+/- 键与按钮共用，锚点不会各算一套。
  assert.match(injectSource, /function zoomConnView\(factor, px, py\)/);
  assert.match(injectSource, /zoomConnView\(Math\.exp\(-event\.deltaY \* unit \* 0\.0015\)/);
  assert.match(injectSource, /event\.key === '\+' \|\| event\.key === '='/);
  // 悬停节点点亮它的连线，空图给一句解释。
  assert.match(injectSource, /function connGraphHot\(target\)/);
  assert.match(injectSource, /\.wbs-conn-empty\{position:absolute/);
  // 打开窗口要按内容铺满，不能停在上一次的缩放位置。
  assert.match(injectSource, /function resetConnView\(repaint, fitAll\)/);
  // 打开就是 100%：名字一进来就得看清，点全览才缩到铺满整张。
  assert.match(injectSource, /var k = fitAll \? Math\.min\(1, \(w - 24\) \/ sw, \(h - 24\) \/ sh\) : 1;/);
  assert.match(injectSource, /resetConnView\(true, true\);/, '全览按钮走真铺满');
  assert.match(injectSource, /\/\/ 每次打开回到铺满视图[\s\S]{0,200}?resetConnView\(true\);/);
  // 全览按钮：清显隐/聚焦/过滤后铺满，替代原来只有重置缩放的小图标。
  assert.match(injectSource, /id="wbs-conn-fit"[^>]*>全览</);
  assert.match(injectSource, /var fit = mask\.querySelector\('#wbs-conn-fit'\);/);
  assert.match(injectSource, /state\.hidden = \{\};\s*\n\s*state\.focus = \[\];\s*\n\s*state\.query = '';/);
});

test('不同账号的连线不同颜色，账号节点用同一份色卡', () => {
  const palette = injectSource.match(/var CONN_ACC_COLORS = \[([^\]]+)\];/);
  assert.ok(palette, '缺少账号色卡');
  const colors = palette[1].split(',').map((item) => item.trim().replace(/^'|'$/g, ''));
  assert.ok(colors.length >= 8, '色卡至少 8 色，避免常见账号数就撞色');
  assert.equal(new Set(colors).size, colors.length, '色卡不能有重复颜色');
  // 连线画在 Canvas 上，颜色与账号节点取自同一份 accColor 表。
  assert.match(injectSource, /accColor\[String\(account\.uid\)\] = connAccColor\(index\);/);
  assert.match(injectSource, /ctx\.strokeStyle = edge\.color \|\| 'rgba\(140,146,152,0\.95\)';/);
  assert.match(injectSource, /color: model\.accColor\[String\(uid\)\] \|\| ''/, '连线取账号色');
  // 账号节点上的色条与色点同色，线多时靠颜色认账号。
  assert.match(injectSource, /class="wbs-conn-accbar"[^>]*style="fill:' \+ color \+ '"/);
  assert.match(injectSource, /class="wbs-conn-accdot"[^>]*style="fill:' \+ color \+ '"/);
  const draw = sliceSource('    function paintConnEdges() {', '    // 只画视口内的节点', 'paintConnEdges');
  // 高亮不改红：账号线本身就有红色系，换色会分不清选中还是红账号。
  assert.doesNotMatch(draw, /#ff6b6b/, '高亮不得改成红色');
  // 虚线只留给待确认：从选中的会话走到刚点的账号，按「连接」才变实线。
  assert.match(draw, /ctx\.setLineDash\(\[6 \* hair, 4 \* hair\]\)/, '待确认画虚线');
  assert.match(draw, /ctx\.setLineDash\(\[\]\)/, '其余一律实线');
});

// ---- 清晰缩放 + 图层面板 ----

test('缩放走内部 g 的 SVG 变换，不再把整张图 CSS 缩放', () => {
  // CSS transform 会把矢量图栅格化，100% 以上必然发虚；SVG 属性变换是矢量重绘。
  assert.match(injectSource, /stage\.setAttribute\('id', 'wbs-conn-stage'\);/, '要有内部变换容器');
  assert.match(injectSource, /stage\.setAttribute\('transform', 'translate\(' \+ Math\.round\(connView\.x \* 100\) \/ 100/, '变换写在 g 的 transform 上');
  assert.doesNotMatch(injectSource, /svg\.style\.transform = 'translate/, '不能再对整张 svg 做 CSS 缩放');
  assert.doesNotMatch(injectSource, /\.wbs-conn-svg\{[^}]*will-change/, '图容器不再提示栅格化');
  assert.match(injectSource, /\.wbs-conn-svg\{display:block\}/);
  assert.match(injectSource, /var stage = connViewStage\(\);/);
  // 一帧只写一次变换：滚轮连发时不再每个事件都同步改属性。
  assert.match(injectSource, /connViewFrame = requestAnimationFrame\(function \(\) \{ connViewFrame = 0; connPaintFrame\(\); \}\);/, '变换要合帧');
});

test('图层面板左栏放工作区与会话、右栏放账号，眼睛与多选都只改本机状态', () => {
  // 容器：左栏搜索框 + 工作区/会话列表，中间画布，右栏账号列表：和画布左目标右账号一一对应。
  const start = injectSource.indexOf('<div class="wbs-conn-body">');
  const end = injectSource.indexOf('<div class="wbs-conn-foot"', start);
  const body = injectSource.slice(start, end);
  assert.ok(start > 0 && end > start, '主体三栏必须可定位');
  assert.match(body, /id="wbs-conn-search"/, '要有过滤输入');
  assert.match(body, /id="wbs-conn-layers-list"/, '左栏要有图层列表');
  assert.match(body, /id="wbs-conn-layers-accounts"/, '右栏要有账号列表');
  assert.match(body, /id="wbs-conn-canvas"/, '画布仍在主体内');
  assert.ok(body.indexOf('wbs-conn-layers-list') < body.indexOf('wbs-conn-canvas'), '工作区与会话在画布左侧');
  assert.ok(body.indexOf('wbs-conn-canvas') < body.indexOf('wbs-conn-layers-accounts'), '账号在画布右侧');
  assert.match(injectSource, /\.wbs-conn-layers\.wbs-conn-layers-acc\{flex:0 0 186px\}/, '右栏账号独立成栏');
  assert.match(injectSource, /\.wbs-conn-mask\.is-readonly \.wbs-conn-layers-acc\{display:none\}/, '只读时右栏收起');

  // 左栏两段、右栏一段，账号独立；默认工作区与账号展开，会话收起。段头眼睛要多一个 id 列表。
  assert.match(injectSource, /section\('workspace', '工作区', workspaceRows, workspaceIds\) \+\s*\n\s*section\('session', '会话', sessionRows, sessionIds\);/, '左栏顺序为 工作区 → 会话');
  assert.match(injectSource, /accListEl\.innerHTML = connGraphReadOnly\(\) \? '' : section\('account', '账号', accountRows, accountIds\);/, '右栏单独渲染账号段');
  assert.match(injectSource, /open: \{ workspace: true, account: true, session: false \}/, '默认展开工作区与账号');
  // 段头眼睛与连选：整段显隐、Shift 取区间，都只改 state.hidden 再重画。
  assert.match(injectSource, /data-layer-sec-eye="' \+ escAttr\(kind\)/, '段头要有整段眼睛');
  assert.match(injectSource, /if \(event\.shiftKey && connLayerAnchor >= 0 && eyeIndex >= 0\)/, 'Shift 连选按渲染顺序取区间');
  assert.match(injectSource, /if \(event\.ctrlKey \|\| event\.metaKey\) \{/, 'Ctrl 点行等于点眼睛');
  assert.match(injectSource, /connLayerOrder = workspaceIds\.concat\(sessionIds, accountIds\)/, '连选顺序与面板显示一致');
  assert.match(injectSource, /\['#wbs-conn-layers-list', '#wbs-conn-layers-accounts'\]\.forEach/, '左右两栏都接同一套点击');

  // 多选：普通点只留一个（再点取消），Ctrl 加减，Shift 按渲染顺序取区间。
  const wire = sliceSource('    function wireConnLayers(mask) {', '    function openConnGraph(trigger) {', 'wireConnLayers');
  assert.match(wire, /state\.hidden\[eyeId\]/, '眼睛开关记在 hidden 上');
  assert.match(wire, /connFocusOnly\(id\)/, '普通点行只留这一个');
  assert.match(wire, /connFocusToggle\(id\)/, 'Ctrl 点行加减多选');
  assert.match(wire, /connFocusRange\(connLayerOrder, connLayerSelAnchor, selIndex\)/, 'Shift 点行取区间');
  assert.doesNotMatch(wire, /api\(/, '图层操作不能发请求');
  // 搜索即隐藏：输入时只更新查询词。
  assert.match(wire, /state\.query = String\(input\.value \|\| ''\)/);

  // 可见性 = 命中搜索 ∧ 没被眼睛关掉；多选不再藏节点，只把无关的减淡。
  const filter = sliceSource('    function connLayerFilter(groups, accounts) {', '    function renderConnLayers(groups, accounts) {', 'connLayerFilter');
  assert.match(filter, /if \(query && String\(label \|\| ''\)\.toLowerCase\(\)\.indexOf\(query\) < 0\) return false;/, '搜索不命中即隐藏');
  assert.match(filter, /if \(state\.hidden\[id\]\) return false;/, '被眼睛关掉的隐藏');
  assert.doesNotMatch(filter, /if \(related && !related\[id\]\) return false;/, '多选不得把无关节点藏掉');
  assert.match(filter, /nodeRelated: function \(kind, key\) \{ return !related \|\| !!related\[connLayerId\(kind, key\)\]; \}/, '无关节点走减淡');
  assert.match(filter, /var focusList = Array\.isArray\(state\.focus\) \? state\.focus : \[\];/, '多选是数组，逐个并入关联集');
  // 隐藏后账号列按可见项紧凑排版，不留空洞；池里干脆不摆账号列。
  assert.match(injectSource, /var visibleAccounts = poolOnly \? \[\] : accounts\.filter\(function \(account\) \{ return layer\.accountVisible/, '账号列按可见项重排');
  assert.match(injectSource, /var poolOnly = connGraphReadOnly\(\);/, '池档只留全部账号汇点');
});

test('图层与导出格式的本机键按产品分开，四产品不共用一份', () => {
  // sessionsState 里没有 profileId 字段，退回 'default' 会让四产品互相覆盖。
  assert.match(injectSource, /function connLayerStoreKey\(\) \{\n\s*return 'workdaddy\.connLayers\.v1\.' \+ String\(PROFILE_ID \|\| 'default'\);/, '图层键取 PROFILE_ID');
  assert.match(injectSource, /function exportFormatKey\(\) \{\n\s*return 'workdaddy\.exportFormat\.v1\.' \+ String\(PROFILE_ID \|\| 'default'\);/, '导出格式键取 PROFILE_ID');
  assert.doesNotMatch(injectSource, /sessionsState\.profileId \|\| sessionsState\.kind/, '不能回落到会话状态里的空字段');
});

test('入口按钮叫会话连接图，工具条只剩全览', () => {
  assert.match(injectSource, /<span class="wbs-sess-graph-label">会话连接图<\/span>/);
  assert.doesNotMatch(injectSource, /<span class="wbs-sess-graph-label">连接图<\/span>/, '按钮文字不能再是缩写');
  assert.match(injectSource, /id="wbs-conn-fit"/);
});

test('共享池开启时会话连接图只读，每个节点只连一条「全部账号」灰实线', () => {
  assert.match(injectSource, /function connGraphReadOnly\(\) \{ return isSharedPoolEnabledUI\(\); \}/);
  // 只读视图：线条也能选中查看，但不落规则；节点仍可选中看连接。
  const click = sliceSource('    function connGraphClick(event) {', '    function connGraphApply() {', 'connGraphClick');
  assert.match(click, /\/\/ 点击线条只进入线条选中集合，不立即发请求，也不走会话删除弹窗。/, '点线进入线条选中集合');
  assert.match(click, /if \(edge\) \{[\s\S]{0,1600}?renderConnGraph\(\);/, '只读点线只选中查看');
  assert.match(click, /if \(readOnly\) \{\n\s*connFocusOnly\(id\);/, '只读时点节点只选中');
  // 聚合节点常驻：池开启时每个节点只连一条灰线，不再按账号扇出（那才会卡）。
  assert.doesNotMatch(injectSource, /function addEdgesToAll\(/, '不能再逐账号扇出连线');
  assert.match(injectSource, /var showAll = connGraphReadOnly\(\) \? true : layer\.allVisible\(\);/, '「全部账号」节点在池开启时也要画');
  // 池开启时一律按「全部账号」画：会话不再继承账号名单，也就不会扇出成几百条线。
  assert.match(injectSource, /function connSessionUids\(s, group\) \{\n\s*if \(connGraphReadOnly\(\)\) return null;/);
  assert.match(injectSource, /function connGroupUids\(group\) \{\n\s*if \(connGraphReadOnly\(\)\) return null;/);
  // 只读时页脚只留关闭。
  assert.match(injectSource, /只查看 不能改动/);
  assert.match(injectSource, /if \(readOnly\) \{ closeConnGraph\(\); return; \}/);
  assert.match(injectSource, /共享会话池已开启 所有会话和工作区都在全部账号里/);
  assert.match(injectSource, /共享会话池已开启 所有会话和工作区都在全部账号里 左键拖动框选查看 右键拖动平移/, '只读提示已说明左键框选、右键平移');
  assert.match(injectSource, /点账号和会话或工作区连线 左键拖动框选 右键拖动平移/, '可写提示已说明左键框选、右键平移');
});

test('选中后先出虚线，按线旁的「连接」才落成实线', () => {
  const draw = sliceSource('    function paintConnEdges() {', '    // 只画视口内的节点', 'paintConnEdges');
  // 待确认的一对：实线先不画，只留一条虚线，确认前后不会两条重叠。
  assert.match(draw, /pending\.action === 'link'/, '只有连线动作才有虚线预览');
  assert.match(draw, /ctx\.setLineDash\(\[6 \* hair, 4 \* hair\]\)/, '待确认画虚线');
  assert.match(draw, /ctx\.setLineDash\(\[\]\)/, '画完虚线立刻复位，其余一律实线');
  assert.doesNotMatch(draw, /is-dashed/, '已生效的连接不再有虚线样式');
  // 确认后清空待确认并重画：虚线自然消失。
  assert.match(injectSource, /connGraphPending = null;\n\s*connGraphPicked = null;\n\s*Promise\.resolve\(task\)/, '确认后清空待确认并重画');
});

test('连接与取消长在连线旁边，不再挤在右下角', () => {
  const bar = sliceSource('    function connEnsureShell(canvas) {', '    function connCanvasSize(cv) {', 'connEnsureShell');
  // 确认条是画布里的浮层：位置由待确认那段线算出来，跟着平移缩放走。
  assert.match(bar, /confirmBar\.className = 'wbs-conn-confirm'/, '确认条建在画布内');
  assert.match(bar, /\['click', 'pointerdown', 'wheel', 'dblclick'\]\.forEach/, '确认条自己吞事件，点它不算点空白');
  assert.match(injectSource, /\['click', 'pointerdown', 'wheel', 'dblclick'\]/);
  const place = sliceSource('    function connPlaceConfirm() {', '    function connGraphHot(target) {', 'connPlaceConfirm');
  assert.match(place, /var gy = pending\.anchor\.y0 \+ \(pending\.anchor\.y1 - pending\.anchor\.y0\) \* 0\.62;/, '贴在待确认那段线的中间');
  assert.match(place, /left = Math\.max\(8, Math\.min\(Math\.max\(8, cw - connConfirmBox\.w - 8\), left\)\);/, '不出画布');
  // 页脚只留计数与下一步提示，按钮一个不留。
  const render = sliceSource('    function renderConnGraph() {', '    // 待确认的对象可能有一串', 'renderConnGraph');
  assert.doesNotMatch(render, /footHtml = '<div class="wbs-conn-confirm">/, '右下角不再出现确认条');
  assert.match(render, /bar\.innerHTML = '<span class="wbs-conn-confirm-text">' \+ esc\(connPendingHead\(\)\)/, '确认条内容挂到浮层');
  assert.match(injectSource, /\.wbs-conn-confirm\{position:absolute;left:0;top:0;z-index:4;/, '浮层绝对定位在线层之上');
});

test('账号侧与目标侧不混选，多选会话或工作区后点账号批量连上', () => {
  const box = graphSandbox();
  // 多选的目标要靠模型里的节点换成待确认对象：这里给两颗会话与两列账号。
  box.connModel = {
    nodeByKey: {
      'session:a': { kind: 'session', key: 'a', label: 'A', uids: [], y: 0, h: 20 },
      'session:b': { kind: 'session', key: 'b', label: 'B', uids: ['uid-a'], y: 20, h: 20 },
    },
    accY: { 'uid-a': 0, 'uid-b': 30 },
    allY: 60,
    accX: 600,
  };
  // 先 Ctrl 选会话，再 Ctrl 点账号：跨侧的多选直接忽略，选中态不动。
  click(box, nodeTarget('session', { 'data-conn-key': 'a', 'data-conn-label': 'A', 'data-conn-uids': '' }));
  box.click({ target: nodeTarget('session', { 'data-conn-key': 'b', 'data-conn-label': 'B', 'data-conn-uids': '' }), ctrlKey: true });
  assert.deepEqual(Array.from(box.focus), ['session:a', 'session:b'], '同一侧可以多选');
  box.click({ target: nodeTarget('account', { 'data-conn-key': 'uid-a', 'data-conn-uid': 'uid-a' }), ctrlKey: true });
  assert.deepEqual(Array.from(box.focus), ['session:a', 'session:b'], '另一侧的多选不生效，也不能把这一侧清掉');
  // 多选的两个会话一起落到这颗账号：一次点账号就带两条目标。
  click(box, nodeTarget('account', { 'data-conn-key': 'uid-b', 'data-conn-uid': 'uid-b' }));
  assert.equal(box.connGraphPending.action, 'link');
  assert.equal(box.connGraphPending.targets.length, 2, '两条会话一起连');
  assert.deepEqual(Array.from(box.connGraphPending.sources), ['session:a', 'session:b']);
  assert.deepEqual(Array.from(box.connGraphPending.uids), ['uid-b']);
  // 再补一颗账号：名单累加，目标仍是那两条。
  click(box, nodeTarget('account', { 'data-conn-key': 'uid-a', 'data-conn-uid': 'uid-a' }));
  assert.deepEqual(Array.from(box.connGraphPending.uids), ['uid-b', 'uid-a']);
  assert.equal(box.connGraphPending.targets.length, 2);
});

test('共享池开启时逐条连接按钮整体收起，任务组也有整组入口', () => {
  assert.match(injectSource, /if \(isSharedPoolEnabledUI\(\)\) return '';/, '池开启时连接胶囊不渲染');
  assert.match(injectSource, /sessLinkControl\('task', taskKey, '', '', taskMarked\) \+ sessGroupExport\(taskKey, 'task'\)/);
  assert.match(injectSource, /function taskGroupSessionIds\(\)/);
  assert.match(injectSource, /ids: linkKind === 'task' \? taskGroupSessionIds\(\) : null/);
  assert.match(injectSource, /ids: ctx\.mode === 'task' \? ctx\.ids : undefined/);
});

test('共享池与定时任务同步互不冲突：池开着同步行照常可用', () => {
  // 池管会话文件是否共用，任务同步管官方任务在账号间是否各跑一次，两者独立。
  assert.doesNotMatch(injectSource, /button\.hidden = poolOn;/, '不得因开池收起同步定时任务');
  assert.doesNotMatch(injectSource, /button\.disabled = poolOn \|\|/, '也不得因开池禁用');
  assert.match(injectSource, /button\.hidden = false;/);
  assert.doesNotMatch(injectSource, /row\.hidden = !sessionsState\.officialAutomations \|\| isSharedPoolEnabledUI\(\);/, '执行范围不随池收起');
  assert.match(injectSource, /row\.hidden = !sessionsState\.officialAutomations;/);
  // 连接胶囊仍然收起（这条是后端 409 的真实门禁），与同步行不同。
  assert.match(injectSource, /if \(isSharedPoolEnabledUI\(\)\) return '';/, '池开启时连接胶囊不渲染');
});

test('连接图窗口里没有可复制的文本，拖动不会闪出选区', () => {
  // 这个窗口只有节点和连线，框选文字既没有意义，又会先选中一下再被重画掉，
  // 还会把宿主那套复制工具条带出来。
  assert.match(injectSource, /\.wbs-conn-mask,\.wbs-conn-mask \*\{user-select:none;-webkit-user-select:none\}/, '窗口内禁止选中');
  assert.match(injectSource, /\.wbs-conn-mask \.wbs-conn-search\{user-select:text/, '搜索框仍可选中文字');
  const modal = sliceSource('    function ensureConnGraph() {', '    // 图层交互：搜索即隐藏', 'ensureConnGraph');
  assert.match(modal, /mask\.addEventListener\('contextmenu', function \(event\) \{ event\.preventDefault\(\); \}\)/, '右键菜单不出现');
  assert.match(modal, /mask\.addEventListener\('selectstart'/, '选区在起点就被掐掉');
  assert.match(modal, /if \(tag === 'INPUT' \|\| tag === 'TEXTAREA'\) return;/, '输入框例外');
  assert.match(modal, /mask\.addEventListener\('copy'/, 'Ctrl+C 不复制');
  assert.match(modal, /mask\.addEventListener\('cut'/, 'Ctrl+X 不剪切');
});

// ---- 深度优化：全画 + Canvas 边层 + 视口裁剪 ----

test('图上画全部会话，不再按工作区截 12 条', () => {
  assert.doesNotMatch(injectSource, /group\.sessions = group\.sessions\.slice\(0, 12\)/, '截断会把用户的会话藏起来');
  assert.match(injectSource, /图上就是全部会话/, '全画是明确的产品决定');
});

test('一条会话一条线，不再把同一组会话并成一条带', () => {
  const build = sliceSource('    function connBuildModel() {', '    function connEnsureShell(canvas) {', 'connBuildModel');
  assert.doesNotMatch(build, /sigMap|bands|hairlines/, '模型不再按名单签名合并');
  assert.doesNotMatch(injectSource, /connDrawMode|setConnDrawMode|wbs-conn-draw/, '聚合开关整条去掉');
  const draw = sliceSource('    function paintConnEdges() {', '    // 只画视口内的节点', 'paintConnEdges');
  assert.match(draw, /node\.uids\.forEach\(function \(uid\) \{/, '接几个账号就画几条线');
  assert.match(draw, /kind: 'session', key: node\.key/, '线仍认自己的会话，点得中');
});

test('节点只画视口内的那一段，视口没走出去就不重画 DOM', () => {
  const refresh = sliceSource('    function connRefreshNodes(force) {', '    function renderConnGraph() {', 'connRefreshNodes');
  assert.match(refresh, /if \(!force && lod === connPainted\.lod && top >= connPainted\.top && bottom <= connPainted\.bottom\) return;/, '走出区间才重画');
  assert.match(refresh, /if \(node\.y \+ node\.h < top \|\| node\.y > bottom\) return;/, '区间外的节点不建 DOM');
  assert.match(refresh, /connPainted = \{ top: top, bottom: bottom, lod: lod \};/, '记住这次画的区间');
});

test('连线画在 Canvas 上，节点留在 SVG 拿文字与命中', () => {
  const shell = sliceSource('    function connEnsureShell(canvas) {', '    function connCanvasSize(cv) {', 'connEnsureShell');
  assert.match(shell, /document\.createElement\('canvas'\)/, '边层是 Canvas');
  assert.match(shell, /cv\.className = 'wbs-conn-edges'/, '边层有独立容器');
  assert.match(shell, /createElementNS\('[^']+', 'svg'\)/, '节点层仍是 SVG');
  assert.doesNotMatch(injectSource, /connPaintMatrix|connMatrixPoint|connMatrixClick|setConnViewMode|wbs-conn-view-matrix/, '矩阵视图整条去掉');
  assert.doesNotMatch(injectSource, /classList\.toggle\('is-matrix'/, '不再有矩阵态');
});

test('打开就是 100%，名字一进来就看得清', () => {
  const reset = sliceSource('    function resetConnView(repaint, fitAll) {', '    var connPan = null;', 'resetConnView');
  assert.match(reset, /var k = fitAll \? Math\.min\(1, \(w - 24\) \/ sw, \(h - 24\) \/ sh\) : 1;/, '默认不缩，全览才铺满');
  // 进入即 100%，LOD 必须是 full：名字一进来就要在，不用先放大。
  const lod = sliceSource('    function connLodLevel(k) {', '    // 一次数据变更算一次布局', 'connLodLevel');
  assert.match(lod, /if \(k < 0\.6\) return 'plain';/, '100% 落在 full 档');
  assert.match(lod, /if \(k < 0\.42\) return 'block';/);
  // 名字只跟「是不是只剩色块」有关：缩小一档仍要看得见标题，不用先放大。
  assert.match(injectSource, /\(lod !== 'block' \? '<text class="wbs-conn-label/, '只有块档才不画标题');
  assert.match(injectSource, /\(lod !== 'block'\s*\n\s*\? \(lod === 'full' \? '<circle class="wbs-conn-accdot/, '账号名与色点在缩小时保留');
  assert.match(injectSource, /var limit = lod === 'block' \? 0 :/, '块档才把标题长度归零');
  // 截断按节点实际宽度算：画布一窄，标题跟着收，不会压到右边的账号列。
  assert.match(injectSource, /var room = Math\.max\(4, Math\.floor\(\(connNodeWidth\(\) - \(badge \? 40 : 26\)\) \/ 11\.5\)\);/);
  assert.match(injectSource, /var nodeW = Math\.max\(140, Math\.min\(CONN_NODE_W, accX - CONN_LEFT_X - 56\)\);/, '节点列吃掉画布剩下的宽度');
});

test('搜索输入去抖，停手才重画并把命中的会话带进视野', () => {
  const wire = sliceSource('    function wireConnLayers(mask) {', '    function openConnGraph(trigger) {', 'wireConnLayers');
  assert.match(wire, /if \(pending\) clearTimeout\(pending\);/, '连打不排队');
  assert.match(wire, /\}, 120\);/, '停手 120ms 才重画');
  assert.match(wire, /connJumpToQuery\(state\.query\)/, '命中就把会话带进视野');
  assert.match(wire, /state\.query = String\(input\.value \|\| ''\);/, '查询词仍然先记在内存里');
});

test('多选的目标逐条提交，各自保留原有名单', async () => {
  const box = graphSandbox();
  box.connModel = {
    nodeByKey: {
      'session:a': { kind: 'session', key: 'a', label: 'A', uids: [], y: 0, h: 20 },
      'session:b': { kind: 'session', key: 'b', label: 'B', uids: ['uid-a'], y: 20, h: 20 },
    },
    accY: { 'uid-a': 0, 'uid-b': 30 },
    allY: 60,
    accX: 600,
  };
  box.click({ target: nodeTarget('session', { 'data-conn-key': 'a', 'data-conn-label': 'A', 'data-conn-uids': '' }) });
  box.click({ target: nodeTarget('session', { 'data-conn-key': 'b', 'data-conn-label': 'B', 'data-conn-uids': 'uid-a' }), ctrlKey: true });
  click(box, nodeTarget('account', { 'data-conn-key': 'uid-b', 'data-conn-uid': 'uid-b' }));
  box.apply();
  await new Promise(function (resolve) { setTimeout(resolve, 0); });
  assert.equal(box.submits.length, 2, '两条会话各提交一次');
  const first = box.submits.find(function (item) { return item.key === 'a'; });
  const second = box.submits.find(function (item) { return item.key === 'b'; });
  assert.deepEqual(first.uids, ['uid-b'], '原本没名单的会话只补这颗账号');
  assert.deepEqual(second.uids, ['uid-a', 'uid-b'], '本来连了别的账号就接着往上加');
  assert.equal(first.enabled, true);
  assert.equal(second.enabled, true);
  assert.equal(first.quiet, true, '批量提交逐条静默，避免重复 toast');
  assert.equal(second.quiet, true, '批量提交逐条静默，避免重复 toast');
  assert.equal(box.renderSessionsCount, 1, '全部提交完只刷新会话列表一次');
  assert.equal(box.loadSyncSettingsCount, 1, '全部提交完只重读同步设置一次');
  assert.equal(box.loadSessionsCount, 1, '全部提交完只重载会话一次');
  assert.deepEqual(Array.from(box.toasts), ['已连接 2 项 切换账号时会同步过去'], '批次结束统一提示一次');
});

test('连接全部账号时批量提交写 null，不再逐条维护名单', async () => {
  const box = graphSandbox();
  box.connModel = {
    nodeByKey: {
      'session:a': { kind: 'session', key: 'a', label: 'A', uids: ['uid-a'], y: 0, h: 20 },
      'session:b': { kind: 'session', key: 'b', label: 'B', uids: [], y: 20, h: 20 },
    },
    accY: { 'uid-a': 0, 'uid-b': 30 },
    allY: 60,
    accX: 600,
  };
  box.click({ target: nodeTarget('session', { 'data-conn-key': 'a', 'data-conn-label': 'A', 'data-conn-uids': 'uid-a' }) });
  box.click({ target: nodeTarget('session', { 'data-conn-key': 'b', 'data-conn-label': 'B', 'data-conn-uids': '' }), ctrlKey: true });
  click(box, nodeTarget('account', { 'data-conn-key': 'all', 'data-conn-uid': 'all' }));
  assert.equal(box.connGraphPending.uids, null);
  box.apply();
  await new Promise(function (resolve) { setTimeout(resolve, 0); });
  assert.equal(box.submits.length, 2);
  box.submits.forEach(function (item) { assert.equal(item.uids, null, '全部账号就是不限名单'); });
});

test('悬停重画调用的是 paintConnEdges，不能拼成不存在的名字', () => {
  // 2026-12-14 真机冒烟抓到 ReferenceError: connPaintEdges is not defined：
  // 悬停一次就抛错，整条连线高亮与浮层都不再响应。函数名只有 paintConnEdges。
  assert.doesNotMatch(injectSource, /connPaintEdges/, '画线函数名不能带 conn 前缀');
  assert.match(injectSource, /function paintConnEdges\(\)/, '画线函数仍在');
  assert.match(injectSource, /connHoverId = id;\n\s*if \(node\) node\.classList\.add\('is-lit'\);\n\s*paintConnEdges\(\);/, '悬停高亮后要重画连线');
});

test('重注入会重建旧遮罩，不复用挂着旧闭包的连接图', () => {
  // 宿主会把 body 的直接子节点挪进主题容器：清理选择器限定 body > 就删不到旧遮罩，
  // 新实例又按 id 复用同一份 DOM，事件仍指向旧代码（真机表现为 ReferenceError）。
  assert.doesNotMatch(injectSource, /body > \.wbs-conn-mask/, '清理不能限定 body 直接子节点');
  assert.match(injectSource, /querySelectorAll\('\.wbs-conn-mask, #wbs-conn-graph'\)/, '按类与 id 全量清理旧遮罩');
  assert.match(injectSource, /mask\.__wbsConnGraph = true;/, '新建遮罩要打上本实例标记');
  assert.match(injectSource, /if \(mask && mask\.__wbsConnGraph !== true\) \{[\s\S]{0,200}?mask = null;/, '没有本实例标记的旧遮罩必须重建');
});

test('Ctrl 多选账号后点会话：这些账号一起进入待确认，确认按这批名单落地', async () => {
  const box = graphSandbox();
  box.connModel = {
    nodeByKey: {
      'session:a': { kind: 'session', key: 'a', label: 'A', uids: null, explicit: false, y: 0, h: 20 },
    },
    accY: { 'uid-a': 0, 'uid-b': 30 },
    allY: 60,
    accX: 600,
  };
  click(box, nodeTarget('account', { 'data-conn-key': 'uid-a', 'data-conn-uid': 'uid-a' }));
  box.click({ target: nodeTarget('account', { 'data-conn-key': 'uid-b', 'data-conn-uid': 'uid-b' }), ctrlKey: true });
  assert.deepEqual(Array.from(box.focus), ['account:uid-a', 'account:uid-b'], '账号侧多选要保留两颗');
  click(box, nodeTarget('session', { 'data-conn-key': 'a', 'data-conn-label': 'A', 'data-conn-uids': 'all', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E://x' }));
  assert.equal(box.connGraphPending.action, 'link');
  assert.deepEqual(Array.from(box.connGraphPending.uids), ['uid-a', 'uid-b'], '多选账号一起落到待确认');
  box.apply();
  await new Promise(function (resolve) { setTimeout(resolve, 0); });
  assert.equal(box.submits.length, 1);
  assert.deepEqual(Array.from(box.submits[0].uids), ['uid-a', 'uid-b'], '原本不限账号的会话要收窄成所选账号，不能仍写 null');
});

test('从全部账号收窄到具体账号：提交数组名单，连「全部账号」节点才写 null', async () => {
  const box = graphSandbox();
  box.connModel = {
    nodeByKey: {
      'session:a': { kind: 'session', key: 'a', label: 'A', uids: null, explicit: false, y: 0, h: 20 },
      'session:b': { kind: 'session', key: 'b', label: 'B', uids: ['uid-a'], explicit: true, y: 20, h: 20 },
    },
    accY: { 'uid-a': 0, 'uid-b': 30 },
    allY: 60,
    accX: 600,
  };
  click(box, nodeTarget('account', { 'data-conn-key': 'uid-a', 'data-conn-uid': 'uid-a' }));
  click(box, nodeTarget('session', { 'data-conn-key': 'a', 'data-conn-label': 'A', 'data-conn-uids': 'all', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E://x' }));
  box.apply();
  await new Promise(function (resolve) { setTimeout(resolve, 0); });
  assert.deepEqual(Array.from(box.submits[0].uids), ['uid-a'], '全部账号的会话点一颗账号就连这一颗');
  const box2 = graphSandbox();
  box2.connModel = box.connModel;
  click(box2, nodeTarget('account', { 'data-conn-key': 'all', 'data-conn-uid': 'all' }));
  click(box2, nodeTarget('session', { 'data-conn-key': 'b', 'data-conn-label': 'B', 'data-conn-uids': 'uid-a', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E://x' }));
  box2.apply();
  await new Promise(function (resolve) { setTimeout(resolve, 0); });
  assert.equal(box2.submits[0].uids, null, '点全部账号节点才是不限名单');
});

test('选中工具条按选择类型给删除或断开入口，Delete 与 Backspace 同路且只读挡住', () => {
  const render = sliceSource('    function connRenderSelBar(mask, selIds) {', '    // 删除走会话面板那套两级确认', 'connRenderSelBar');
  assert.match(render, /data-conn-sel="delete"/, '仅选节点时工具条要有删除按钮');
  assert.match(render, /data-conn-sel="disconnect"/, '选中线条时工具条要有断开按钮');
  assert.match(render, /if \(!ro\) \{/, '只读时不渲染任何写操作按钮');
  assert.match(render, /data-conn-sel="clear"/, '非只读时有取消选择');
  assert.match(render, /wbs-modal-btn wbs-modal-danger/, '删除与断开按钮用危险样式');
  assert.match(render, /bar\.hidden = true/, '没选中时工具条收起');
  assert.match(render, /if \(edgeIds\.length\) \{[\s\S]{0,260}?data-conn-sel="disconnect"[\s\S]{0,160}?\} else \{[\s\S]{0,220}?data-conn-sel="delete"/, '有线选中优先生成断开按钮，只有无线才给删除按钮');
  const del = sliceSource('    function connDeleteSelected() {', '    // 取消只是收回手里的对象', 'connDeleteSelected');
  assert.match(del, /if \(connGraphReadOnly\(\)\) return;/, '只读视图不能删');
  assert.match(del, /openDeleteModal\(ids\)/, '删除走会话面板的两级确认');
  assert.match(injectSource, /if \(event\.key === 'Delete' \|\| event\.key === 'Backspace'\) \{/, 'Delete 与 Backspace 都能删');
  assert.match(injectSource, /if \(event\.key === 'Delete' \|\| event\.key === 'Backspace'\) \{[\s\S]{0,700}?if \(connGraphReadOnly\(\)\) return;[\s\S]{0,220}?if \(connGraphPending\) return;[\s\S]{0,260}?if \(Array\.isArray\(connEdgeSel\) && connEdgeSel\.length\) \{\s*event\.preventDefault\(\);\s*connGraphDisconnectSelected\(\);\s*return;\s*\}[\s\S]{0,180}?if \(!connSelTargetIds\(\)\.length\) return;[\s\S]{0,140}?connDeleteSelected\(\);/, 'Delete 有线选中只断线，无线且有目标节点才删除');
  assert.match(injectSource, /if \(btn\.getAttribute\('data-conn-sel'\) === 'delete'\) \{ connDeleteSelected\(\); return; \}/, '删除按钮与按键同一条路径');
  assert.match(injectSource, /if \(btn\.getAttribute\('data-conn-sel'\) === 'disconnect'\) \{ connGraphDisconnectSelected\(\); return; \}/, '断开按钮与按键同一条路径');
  const targets = sliceSource('    function connDeleteTargets() {', '    // 选中才出现的工具条', 'connDeleteTargets');
  assert.match(targets, /if \(node\.kind === 'session'\) \{ out\.push\(String\(node\.key\)\); return; \}/);
  assert.match(targets, /group\.sessions\.forEach\(function \(s\) \{ out\.push\(String\(s\.id\)\); \}\);/, '工作区删除展开为它的全部会话');
});

test('点线判定在图形坐标里做，缩放到任何倍率都点得中', () => {
  const hit = sliceSource('    function connGraphHitEdge(event) {', '    // 手里选中的是哪一侧', 'connGraphHitEdge');
  assert.match(hit, /ctx\.setTransform\(1, 0, 0, 1, 0, 0\);/, '命中不能用视图变换，否则缩放后点线永远落空');
  assert.match(hit, /ctx\.lineWidth = Math\.max\(10 \/ connView\.k,/, '粗线给 10px 屏幕等效的命中范围');
  assert.match(hit, /ctx\.isPointInStroke\(path, gx, gy\)/);
});

test('图开着时快节奏刷新：1.2 秒读规则，隐藏页面与关窗都停', () => {
  const live = sliceSource('    function connGraphLiveTick(force) {', '    function connGraphClip(text, max) {', 'connGraphLive');
  assert.match(live, /if \(!force && Date\.now\(\) - \(sessionsState\.syncSettingsAt \|\| 0\) < 2500\) return;/, '默认节流 2.5 秒');
  assert.doesNotMatch(live, /loadSyncSettings\(/, '轮询走轻量刷新，不调用会切 busy 并重绘三档的完整读取');
  assert.match(live, /sessionsState\.syncSettingsLiveBusy/, '轻量刷新自带在飞保护');
  assert.match(live, /function startConnGraphLive\(\) \{/);
  assert.match(live, /connGraphLiveTick\(true\);/, '快节奏不受节流');
  assert.match(live, /\}, 1200\);/, '1.2 秒一轮');
  assert.match(live, /if \(typeof document !== 'undefined' && document\.hidden\) return;/, '隐藏页面不发请求');
  assert.match(live, /connGraphLiveTicks % 4 === 0 && typeof refreshSessionsSilently === 'function'\) refreshSessionsSilently\(\);/, '每 4 拍补一次列表静默刷新');
  assert.match(live, /function stopConnGraphLive\(\) \{/);
  const open = sliceSource('    function openConnGraph(trigger) {', '    var connGraphTrigger = null;', 'openConnGraph');
  assert.match(open, /startConnGraphLive\(\);/, '打开图就启动快节奏刷新');
  const close = sliceSource('    function closeConnGraph() {', '    // ===== 图层状态', 'closeConnGraph');
  assert.match(close, /stopConnGraphLive\(\);/, '关图就停表');
});

test('点中账号或目标时只画这一束线，其余连线整条藏掉', () => {
  const draw = sliceSource('    function paintConnEdges() {', '    // 只画视口内的节点', 'paintConnEdges');
  assert.match(draw, /if \(shown\.length <= 1600\) fog\(shown, baseWidth \* 3\.2, darkTone \? 0\.28 : 0\.2\);/, '只给焦点这一束铺光晕，深色底更亮');
  assert.match(draw, /fog\(shown, baseWidth \* 1\.5, 1\);/, '焦点线画成满不透明实线');
  assert.doesNotMatch(draw, /fog\(visible, baseWidth \* 0\.9, 0\.09\)/, '不再保留整张淡骨架');
  assert.match(draw, /var focusList = connFocusIds\(\);\n\s*if \(!focusList\.length && connHoverId\) focusList = \[connHoverId\];/, '点选优先于悬停');
});

test('选中态跟着账号颜色走：账号单色，工作区与会话多色块，图层行同色', () => {
  // 账号节点：选中时底与描边加深，外光取账号自己的色。
  assert.match(injectSource, /var accGlow = connRgbaTone\(color, 0\.42, 0\.55\);/, '账号节点外光按主题提亮');
  assert.match(injectSource, /'" style="--wbs-conn-glow:' \+ accGlow \+ '">'/, '账号节点外光取自己的颜色');
  assert.match(injectSource, /var accFill = connRgbaTone\(color, picked \? 0\.22 : 0\.11, picked \? 0\.32 : 0\.17\);/, '账号底色深浅两套');
  assert.match(injectSource, /var accStroke = connRgbaTone\(color, picked \? 0\.94 : 0\.50, picked \? 1 : 0\.74\);/, '账号选中描边与底色加深');
  // 目标节点：选中时最多六根账号色条，外光取第一颗账号色。
  assert.match(injectSource, /var barCount = Math\.min\(picked \? 6 : 3, accents\.length\);/, '工作区与会话选中展开多账号色块');
  assert.match(injectSource, /var glow = connRgbaTone\(node\.accent \|\| '#8c9298', 0\.38, 0\.52\);/, '目标节点外光取自己的账号色并按主题提亮');
  assert.match(injectSource, /' style="--wbs-conn-glow:' \+ glow \+ '"/, '外光变量落到节点上');
  // 选中外光用变量，不再固定主题绿。
  assert.match(injectSource, /\.wbs-conn-node\.is-picked\{filter:drop-shadow\(0 0 7px var\(--wbs-conn-glow,/, '选中外光跟账号色走');
  // 图层行：账号一行一色，工作区与会话一行多块。
  assert.match(injectSource, /class="wbs-conn-rowmark' \+ \(colors\.length > 1 \? ' is-multi' : ''\)/, '行首色块区分单色与多色');
  assert.match(injectSource, /' style="--wbs-row-accent:' \+ colors\[0\] \+ ';--wbs-row-tint:' \+ connRgbaTone\(colors\[0\], 0\.12, 0\.20\)/, '行选中色取自己的颜色并按主题调透明度');
  assert.match(injectSource, /\.wbs-conn-layerrow\.is-focus\{background:var\(--wbs-row-tint,/, '选中行底色取自己的颜色');
  assert.match(injectSource, /\.wbs-conn-layerrow\.is-multi\.is-focus\{box-shadow:none\}/, '多账号行选中不加单色竖条');
  assert.doesNotMatch(injectSource, /\.wbs-conn-layerrow\.is-focus\{box-shadow:inset 2px 0 0 var\(--wbs-theme-accent/, '选中行不再统一主题绿');
  assert.match(injectSource, /accColors\[String\(account\.uid \|\| ''\)\] = connAccColor\(index\);/, '图层行与画布共用同一份账号色卡');
  assert.match(injectSource, /workspaceRows\.push\(row\('workspace', group\.key, group\.label, [^\n]*accentColors\(group\.uids\)\)\);/, '工作区行带入连接的账号颜色');
  assert.match(injectSource, /sessionRows\.push\(row\('session', s\.id, title, [^\n]*accentColors\(s\.__connUids !== undefined \? s\.__connUids : group\.uids\)\)\);/, '会话行带入连接的账号颜色');
});

test('行内眼睛统一放到右边，与段头眼睛同尺寸同竖线', () => {
  const row = sliceSource('      function row(kind, key, label, on, accents) {', '      // 段头眼睛', 'row');
  assert.match(row, /'<span class="wbs-conn-layerlabel">' \+ esc\(label\) \+ '<\/span>' \+\n\s*eye\(id, on,/, '标签在前、眼睛在右');
  assert.match(row, /\(on \? '' : ' is-off'\)/, '隐藏的行走行级 is-off，标签划线不依赖相邻选择器');
  assert.match(injectSource, /\.wbs-conn-eye\{[^}]*width:22px;height:22px/, '行内眼睛与段头眼睛同尺寸');
  assert.match(injectSource, /\.wbs-conn-seceye\{width:22px;height:22px/, '段头眼睛保持 22px');
  assert.ok(injectSource.includes('.wbs-conn-layerrow.is-off .wbs-conn-layerlabel{opacity:.45;text-decoration:line-through}'), '隐藏行标签划线');
  assert.doesNotMatch(injectSource, /\.wbs-conn-eye\.is-off \+ \.wbs-conn-layerlabel/, '不能再靠相邻兄弟选择器');
});

test('账号色卡深浅两套：浅色底实色 4.5 以上对比，深色底提亮到 7.8 以上，不再发灰发暗', () => {
  const parse = (name) => injectSource.match(new RegExp('var ' + name + ' = \\[([^\\]]+)\\];'))[1]
    .split(',').map((item) => item.trim().replace(/^'|'$/g, ''));
  const light = parse('CONN_ACC_COLORS');
  const dark = parse('CONN_ACC_COLORS_DARK');
  assert.equal(light.length, 12, '浅色色卡 12 色');
  assert.equal(dark.length, light.length, '深色色卡与浅色一一对应');
  const lum = (hex) => {
    const channel = (offset) => {
      const v = parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  };
  const ratio = (a, b) => {
    const x = lum(a);
    const y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  light.forEach((hex) => {
    assert.ok(ratio(hex, '#ffffff') >= 4.5, hex + ' 浅色底对比须达到 4.5，实测 ' + ratio(hex, '#ffffff').toFixed(2));
  });
  dark.forEach((hex) => {
    assert.ok(ratio(hex, '#17191d') >= 7.8, hex + ' 深色底对比须达到 7.8，实测 ' + ratio(hex, '#17191d').toFixed(2));
  });
  light.forEach((hex, i) => {
    assert.notEqual(light[i], dark[i], '深浅主题要有各自一档');
    assert.ok(lum(dark[i]) > lum(light[i]), '深色主题的账号色必须比浅色更亮');
  });
  assert.match(injectSource, /var CONN_ALL_COLOR = '#4f5fa3';/, '全部账号浅色用深靛');
  assert.match(injectSource, /var CONN_ALL_COLOR_DARK = '#97a4dc';/, '全部账号深色提亮一档');
  assert.match(injectSource, /function connAllColor\(\) \{ return connThemeDark\(\) \? CONN_ALL_COLOR_DARK : CONN_ALL_COLOR; \}/, '全部账号按主题取色');
  assert.match(injectSource, /var list = dark \? CONN_ACC_COLORS_DARK : CONN_ACC_COLORS;/, '账号色卡按主题切换');
  assert.match(injectSource, /var baseWidth = Math\.max\(darkTone \? 2\.4 : 2\.2, Math\.min\(5\.4, hair \* \(darkTone \? 3\.4 : 3\.2\)\)\);/, '深色底线宽再提一档');
});

test('连接图账号名与提示跟随账号页脱敏开关：未脱敏显示全称，启用时昵称也脱敏', () => {
  // 账号名统一走 resolveAccountLabel，节点、图层行、选中条与提示气泡都取同一份。
  assert.match(injectSource, /function connGraphUidLabel\(uid\) \{[\s\S]{0,500}?resolveAccountLabel\(accounts\[i\], accounts\[i\]\.nickname \|\| accounts\[i\]\.uid\)/, '账号标签走统一脱敏出口');
  assert.match(injectSource, /accountRows\.push\(row\('account', uid, connGraphUidLabel\(uid\)/, '右栏账号标签跟随开关');
  assert.match(injectSource, /label: connGraphUidLabel\(uid\)/, '账号节点标签跟随开关');
  const tip = sliceSource('    function connShowTip(node, canvas) {', '    function connHideTip() {', 'connShowTip');
  assert.match(tip, /connGraphUidLabel\(String\(uid\)\)/, '提示气泡里的账号名跟随开关');
  assert.match(injectSource, /connGraphClip\(node\.label, 14\)/, '账号节点放开到 14 字，完整手机号不被截断');

  const code = [
    sliceSource('    function looksOfficiallyMasked(value) {', '    // 卡片标题：备注优先，其次官方昵称', 'looksOfficiallyMasked'),
    sliceSource('    function accountDisplayName(account, masked) {', '    // 账号设置弹窗里的账号标识', 'accountDisplayName'),
    sliceSource('    function maskAccountName(name) {', '    function maskAccountId(v) {', 'maskAccountName'),
    sliceSource('    function maskAccountId(v) {', '    // 脱敏开关是账号页那一个', 'maskAccountId'),
    sliceSource('    function accountMaskOn() {', '    // 手机号走账号规则', 'accountMaskOn'),
    sliceSource('    function maskAccountLabel(label) {', '    // 眼睛按钮 + 卡片文本联动', 'maskAccountLabel'),
    sliceSource('    function localAccountByUid(uid) {', '    function refresh() {', 'accountLabelHelpers'),
    sliceSource('    function syncSettingsAccounts() {', '    function syncTargetAccounts(uids) {', 'syncSettingsAccounts'),
    sliceSource('    function connGraphUidLabel(uid) {', '    // 一个工作区一段', 'connGraphUidLabel'),
  ].join('\n');
  function label(mask, uid) {
    const sandbox = {
      WBS_ACCOUNT_MASK_KEY: 'workdaddy.account.mask.workbuddy-cn',
      localStorage: { getItem: function () { return mask ? '1' : null; } },
      sessionsState: {
        accounts: [
          { uid: 'u-phone', nickname: '155****3520', phone: '15583533520', note: '' },
          { uid: 'u-nick', nickname: '裴知鱼', phone: '', note: '' },
          { uid: 'u-note', nickname: 'x', phone: '18283114961', note: '工作号' },
        ],
        syncSettings: { accounts: [
          { uid: 'u-phone', nickname: '155****3520' },
          { uid: 'u-nick', nickname: '裴知鱼' },
          { uid: 'u-note', nickname: 'x' },
          { uid: 'u-remote', nickname: '讲给风听' },
        ] },
      },
      sessTr: function (value) { return value; },
    };
    vm.createContext(sandbox);
    vm.runInContext(code + '\nthis.label = connGraphUidLabel;', sandbox);
    return sandbox.label(uid);
  }
  assert.equal(label(false, 'u-phone'), '15583533520', '未脱敏显示完整手机号，不再顶官方脱敏昵称');
  assert.equal(label(true, 'u-phone'), '155****3520', '启用脱敏按账号规则打码手机号');
  assert.equal(label(false, 'u-nick'), '裴知鱼', '未脱敏显示昵称原文');
  assert.equal(label(true, 'u-nick'), '裴*鱼', '启用脱敏后昵称同样按姓名规则打码');
  assert.equal(label(false, 'u-note'), '工作号', '备注优先且未脱敏显示原文');
  assert.equal(label(true, 'u-note'), '工*号', '备注跟随开关打码');
  assert.equal(label(false, 'u-remote'), '讲给风听', '没有本地资料时退回同步设置里的昵称');
  assert.equal(label(true, 'u-remote'), '讲**听', '兜底昵称启用脱敏也要打码');
  const maskedSandbox = {
    WBS_ACCOUNT_MASK_KEY: 'workdaddy.account.mask.workbuddy-cn',
    localStorage: { getItem: function () { return null; } },
    sessionsState: { accounts: [], syncSettings: { accounts: [{ uid: 'u-masked', nickname: '173****4325' }] } },
    sessTr: function (value) { return value; },
  };
  vm.createContext(maskedSandbox);
  vm.runInContext(code + '\nthis.label = connGraphUidLabel;', maskedSandbox);
  assert.equal(maskedSandbox.label('u-masked'), 'u-masked', '未脱敏时官方脱敏昵称不能顶在名字上');
  assert.equal(label(true, 'all'), '全部账号', '汇总节点不脱敏');
});

test('切换脱敏开关后会话页与连接图立刻重画，其它账号名出口统一走脱敏出口', () => {
  const toggle = sliceSource('    function toggleAccountMask() {', '    // 本地账号资料查询', 'toggleAccountMask');
  assert.match(toggle, /localStorage\.setItem\(WBS_ACCOUNT_MASK_KEY/, '开关写进账号页同一个键');
  assert.match(toggle, /loadSessionAccounts\(\)/, '账号下拉跟着改');
  assert.match(toggle, /renderSessions\(\)/, '会话行胶囊跟着改');
  assert.match(toggle, /connGraphOpen\(\)[\s\S]{0,80}renderConnGraph\(\)/, '连接图开着立刻重画');
  assert.match(injectSource, /function sessPopAccountLabel\(account\) \{\n\s*return resolveAccountLabel\(/, '连接浮层走统一出口');
  assert.match(injectSource, /function syncChipLabel\(account\) \{[\s\S]{0,220}?resolveAccountLabel\(/, '行内头像首字跟随开关');
  assert.match(injectSource, /curName = resolveAccountLabel\(accts\[i\], curName\)/, '账号筛选下拉跟随开关');
  assert.match(injectSource, /esc\(resolveAccountLabel\(a, a\.uid\)\)/, '单条同步目标下拉跟随开关');
  assert.match(injectSource, /var names = syncTargetAccounts\(uids\)\.map\(function \(account\) \{\n\s*return resolveAccountLabel\(account, account\.uid \|\| ''\)/, '确认框落点名单跟随开关');
  assert.match(injectSource, /resolveAccountLabel\(target, '当前账号'\)/, '导入会话落点说明跟随开关');
  assert.match(injectSource, /creditNames\[account\.uid\] = resolveAccountLabel\(account, account\.uid\)/, '积分趋势账号名跟随开关');
  assert.match(injectSource, /tokenNames\[item\.uid\] = resolveAccountLabel\(item, item\.uid\)/, '用量趋势账号名跟随开关');
});

test('缩放拖动手势只走合成层预览，停手才落定重画', () => {
  // 世界层包住 Canvas 与 SVG，四周留出预览余量，手势期间只改它的 CSS 变换。
  assert.match(injectSource, /world\.className = 'wbs-conn-world'/, '要有世界层容器');
  assert.match(injectSource, /\.wbs-conn-world\{position:absolute;left:-192px;top:-192px;width:calc\(100% \+ 384px\);height:calc\(100% \+ 384px\);transform-origin:0 0;z-index:0;will-change:transform\}/, '世界层四周要留预览余量');
  assert.match(injectSource, /connPreviewActive = true;/, '手势开始要进入预览态');
  // 预览帧不重建节点、不重描 Canvas：只把世界层按当前视图做合成层变换。
  const preview = sliceSource('    function connApplyPreview() {', '    function connBeginGesture() {', 'connApplyPreview');
  assert.doesNotMatch(preview, /connRefreshNodes|innerHTML/, '手势预览不得重建节点 DOM');
  assert.match(preview, /connApplyWorldTransform\(\);/, '预览只应用世界层变换');
  // 停手或偏离过大时必须落定：写回矢量变换并重画 Canvas。
  assert.match(injectSource, /function connEndGesture\(\) \{[\s\S]{0,180}?connPaintFrame\(\);/, '手势结束必须落定重画');
  assert.match(injectSource, /function zoomConnView\(factor, px, py\) \{[\s\S]{0,900}?connPreviewNow\(\);/ , '滚轮缩放走预览路径');
});

test('图层聚焦会话时按有效连接高亮账号，不把继承名单误当全部账号', () => {
  const filterSrc = sliceSource('    function connLayerFilter(groups, accounts) {', '    function renderConnLayers(groups, accounts) {', 'connLayerFilter');
  const sessionUidsSrc = sliceSource('    function connSessionUids(s, group) {', '    function connGroupUids(group) {', 'connSessionUids');
  const groupUidsSrc = sliceSource('    function connGroupUids(group) {', '    // 键盘选中后把节点带到视野中间', 'connGroupUids');
  let layerState = { hidden: {}, focus: [] };
  const sandbox = {
    readConnLayerState: function () { return layerState; },
    connLayerId: function (kind, key) { return kind + ':' + String(key); },
    connGraphUidLabel: function (uid) { return uid === 'all' ? '全部账号' : '账号' + uid; },
    connGraphReadOnly: function () { return false; },
  };
  vm.createContext(sandbox);
  vm.runInContext(filterSrc + '\n' + sessionUidsSrc + '\n' + groupUidsSrc + '\nthis.filter = connLayerFilter;', sandbox);
  const groups = [{
    key: 'E:/p', label: 'P', uids: ['uid-a'],
    sessions: [
      { id: 's1', __connUids: ['uid-b'] },
      // 没写自己的名单（undefined）才是继承工作区；显式 null 是这一条自己不限账号。
      { id: 's2' },
      { id: 's3', __connUids: [] },
    ],
  }];
  const accounts = [{ uid: 'uid-a' }, { uid: 'uid-b' }];
  let filter = sandbox.filter(groups, accounts);
  // 会话没写自己的名单，继承工作区 ['uid-a']：聚焦它时亮的是 uid-a，不是全部账号。
  layerState.focus = [{ id: 'session:s2', kind: 'session', key: 's2' }];
  filter = sandbox.filter(groups, accounts);
  assert.equal(filter.nodeRelated('account', 'uid-a'), true, '继承工作区名单要亮列表里的账号');
  assert.equal(filter.nodeRelated('account', 'all'), false, '继承名单不能亮全部账号');
  assert.equal(filter.nodeRelated('account', 'uid-b'), false);
  // 点账号 uid-a：只有继承到 uid-a 的 s2 有关联，显式写 uid-b 的 s1 与空名单的 s3 都不该亮。
  layerState.focus = [{ id: 'account:uid-a', kind: 'account', key: 'uid-a' }];
  filter = sandbox.filter(groups, accounts);
  assert.equal(filter.nodeRelated('session', 's2'), true, '继承工作区名单的会话要亮');
  assert.equal(filter.nodeRelated('session', 's1'), false, '显式名单不含 uid-a 的会话不亮');
  assert.equal(filter.nodeRelated('session', 's3'), false, '空名单不同步任何账号');
  assert.equal(filter.nodeRelated('workspace', 'E:/p'), true);
  // 点全部账号：工作区名单没取消时，继承它的 s2 也不算连到全部账号。
  layerState.focus = [{ id: 'account:all', kind: 'account', key: 'all' }];
  filter = sandbox.filter(groups, accounts);
  assert.equal(filter.nodeRelated('session', 's2'), false, '工作区名单仍限定时不连全部账号');
  assert.equal(filter.nodeRelated('workspace', 'E:/p'), false);
  // 工作区不限账号时，继承它的 s2 才亮全部账号。
  groups[0].uids = null;
  filter = sandbox.filter(groups, accounts);
  assert.equal(filter.nodeRelated('session', 's2'), true, '工作区不限账号时继承会话连全部账号');
  assert.equal(filter.nodeRelated('workspace', 'E:/p'), true);
  assert.equal(filter.nodeRelated('session', 's1'), false, '显式写名单的会话仍按自己的名单');
  // 显式全部账号的会话不随工作区名单收窄：聚焦它亮全部账号。
  groups[0].sessions.push({ id: 's4', __connUids: null });
  groups[0].uids = ['uid-a'];
  layerState.focus = [{ id: 'session:s4', kind: 'session', key: 's4' }];
  filter = sandbox.filter(groups, accounts);
  assert.equal(filter.nodeRelated('account', 'all'), true, '显式全部账号要亮全部账号汇点');
  assert.equal(filter.nodeRelated('account', 'uid-a'), false);
  // 点全部账号：显式全部账号的 s4 亮，继承工作区 uid-a 的 s2 不亮。
  layerState.focus = [{ id: 'account:all', kind: 'account', key: 'all' }];
  filter = sandbox.filter(groups, accounts);
  assert.equal(filter.nodeRelated('session', 's4'), true, '显式全部账号的会话与全部账号汇点关联');
  assert.equal(filter.nodeRelated('session', 's2'), false, '继承受限工作区的会话不亮全部账号');
});

test('选中继承名单的连线断开：按有效名单减这一颗，不把受限的工作区名单放宽成全部账号', async () => {
  const box = graphSandbox();
  const edge = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E://x', uid: 'uid-b', y0: 0, y1: 0 };
  box.hitEdge = edge;
  click(box, { closest: function () { return null; } });
  assert.equal(box.connGraphPending, null);
  assert.equal(box.connEdgeSel.length, 1, '点线进入线条选中集合');
  // 这一条当前有效名单是工作区给的 [uid-b, uid-c]。
  box.connModel = { edges: [edge], nodeByKey: {} };
  box.effectiveUids = ['uid-b', 'uid-c'];
  box.disconnect();
  await new Promise(function (resolve) { setTimeout(resolve, 0); });
  assert.equal(box.submits.length, 1);
  assert.equal(box.submits[0].enabled, true);
  assert.deepEqual(Array.from(box.submits[0].uids), ['uid-c'], '只剩工作区名单里没被点掉的那颗，不能写成全部账号减一颗');
  assert.equal(box.connEdgeSel.length, 0, '成功后移除选中线条');
  assert.deepEqual(Array.from(box.toasts), ['已断开 1 条连接']);
});

test('Ctrl 点线在选中集合里切换，已选线不生成待确认也不请求', () => {
  const box = graphSandbox();
  const lineA = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  const lineB = { kind: 'session', key: 'sess-2', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  const aId = box.edgeIdOf('session', 'sess-1', 'uid-a', 'uid-b');
  const bId = box.edgeIdOf('session', 'sess-2', 'uid-a', 'uid-b');
  const blank = { closest: function () { return null; } };
  box.hitEdge = lineA;
  click(box, blank);
  assert.deepEqual(Array.from(box.connEdgeSel), [aId]);
  box.click({ target: blank, ctrlKey: true });
  assert.deepEqual(Array.from(box.connEdgeSel), [], '再 Ctrl 点同一条取消线选中');
  click(box, blank);
  box.hitEdge = lineB;
  box.click({ target: blank, ctrlKey: true });
  assert.deepEqual(Array.from(box.connEdgeSel), [aId, bId], 'Ctrl 点另一条累加');
  assert.equal(box.connGraphPending, null);
  assert.equal(box.submits.length, 0, '选线切换不发请求');
});

test('多线批量断开：同一目标按一次请求聚合，不同目标拆分提交', async () => {
  const box = graphSandbox();
  const e1 = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  const e2 = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-c' };
  const blank = { closest: function () { return null; } };
  box.connModel = { edges: [e1, e2], nodeByKey: {} };
  box.effectiveUids = ['uid-a', 'uid-b', 'uid-c'];
  box.hitEdge = e1;
  click(box, blank);
  box.hitEdge = e2;
  box.click({ target: blank, ctrlKey: true });
  assert.equal(box.connEdgeSel.length, 2);
  box.disconnect();
  await new Promise(function (resolve) { setTimeout(resolve, 0); });
  assert.equal(box.submits.length, 1, '同一目标两条线合并成一次提交');
  assert.equal(box.submits[0].key, 'sess-1');
  assert.equal(box.submits[0].enabled, true);
  assert.deepEqual(Array.from(box.submits[0].uids), ['uid-a'], '一次减掉两条选中账号');
  assert.equal(box.submits[0].quiet, true, '批量断开逐条静默');
  assert.equal(box.connEdgeSel.length, 0);

  const box2 = graphSandbox();
  const f1 = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  const f2 = { kind: 'session', key: 'sess-2', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-c' };
  box2.connModel = { edges: [f1, f2], nodeByKey: {} };
  box2.effectiveUids = ['uid-a', 'uid-b', 'uid-c'];
  box2.hitEdge = f1;
  click(box2, blank);
  box2.hitEdge = f2;
  box2.click({ target: blank, ctrlKey: true });
  box2.disconnect();
  await new Promise(function (resolve) { setTimeout(resolve, 0); });
  assert.equal(box2.submits.length, 2, '不同目标拆成两次提交');
  assert.deepEqual(box2.submits.map(function (item) { return item.key; }).sort(), ['sess-1', 'sess-2']);
  box2.submits.forEach(function (item) {
    assert.equal(item.enabled, true);
    assert.equal(item.quiet, true, '批量断开逐条静默');
  });
});

test('批量断开部分失败保留失败线条可重试，成功线条移除', async () => {
  const box = graphSandbox();
  const e1 = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  const e2 = { kind: 'session', key: 'sess-2', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-c' };
  const blank = { closest: function () { return null; } };
  box.connModel = { edges: [e1, e2], nodeByKey: {} };
  box.effectiveUids = ['uid-a', 'uid-b', 'uid-c'];
  box.hitEdge = e1;
  click(box, blank);
  box.hitEdge = e2;
  box.click({ target: blank, ctrlKey: true });
  const failedId = box.edgeIdOf('session', 'sess-1', 'uid-a', 'uid-b');
  box.submitHandler = function (target) { return target.key !== 'sess-1'; };
  box.disconnect();
  await new Promise(function (resolve) { setTimeout(resolve, 0); });
  assert.equal(box.submits.length, 2);
  assert.deepEqual(Array.from(box.connEdgeSel), [failedId], '失败线条保留选中可重试');
  assert.equal(box.toasts[box.toasts.length - 1], '已断开 1 条连接 1 条失败');
  // 重试：这次成功，只重提失败的那一条。
  box.submitHandler = function () { return true; };
  box.disconnect();
  await new Promise(function (resolve) { setTimeout(resolve, 0); });
  assert.equal(box.submits.length, 3, '只重试失败线条');
  assert.equal(box.submits[2].key, 'sess-1');
  assert.equal(box.connEdgeSel.length, 0, '重试成功后移除选中');
  assert.equal(box.toasts[box.toasts.length - 1], '已断开 1 条连接');
});

test('混合选中时断线优先：只提交断线请求并清掉目标节点选择，不触发会话删除', async () => {
  const box = graphSandbox();
  const edge = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  box.connModel = { edges: [edge], nodeByKey: {} };
  box.effectiveUids = ['uid-a', 'uid-b'];
  box.focus = ['session:sess-1'];
  box.connEdgeSel = [box.edgeIdOf('session', 'sess-1', 'uid-a', 'uid-b')];
  let deleteCalls = 0;
  box.openDeleteModal = function () { deleteCalls += 1; };
  box.disconnect();
  await new Promise(function (resolve) { setTimeout(resolve, 0); });
  assert.equal(box.submits.length, 1, '只断线');
  assert.equal(box.submits[0].enabled, true);
  assert.deepEqual(Array.from(box.submits[0].uids), ['uid-a']);
  assert.equal(deleteCalls, 0, '混合选中不触发删除会话');
  assert.deepEqual(Array.from(box.focus), [], '断线提交时清掉节点选中，避免第二次 Delete 误删');
  assert.equal(box.connEdgeSel.length, 0);
});

test('选中工具条：有线选中给断开按钮，无线才给删除，只读不渲染写入口', () => {
  const render = sliceSource('    function connRenderSelBar(mask, selIds) {', '    // 删除走会话面板那套两级确认', 'connRenderSelBar');
  function renderBar(readOnly, focusIds, edgeIds) {
    const attrs = {};
    const bar = {
      hidden: true,
      innerHTML: '',
      getAttribute: function (name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
      setAttribute: function (name, value) { attrs[name] = String(value); },
      removeAttribute: function (name) { delete attrs[name]; },
      classList: { toggle: function () {}, remove: function () {} },
    };
    const sandbox = {
      connModel: {
        nodeByKey: {
          'session:s1': { kind: 'session', key: 's1' },
          'workspace:E:\\p': { kind: 'workspace', key: 'E:\\p' },
          'account:uid-a': { kind: 'account', key: 'uid-a' },
        },
      },
      connEdgeSel: (edgeIds || []).slice(),
      connEdgeBusy: false,
      connFocusIds: function () { return (focusIds || []).slice(); },
      connSelTargetIds: function () {
        return (focusIds || []).filter(function (id) { return id.indexOf('account:') !== 0; });
      },
      connLayerId: function (kind, key) { return kind + ':' + String(key); },
      connGraphReadOnly: function () { return !!readOnly; },
      esc: function (value) { return String(value); },
      sessTr: function (value) { return String(value); },
    };
    vm.createContext(sandbox);
    vm.runInContext(render + '\nthis.renderBar = connRenderSelBar;', sandbox);
    const mask = { querySelector: function (selector) { return selector === '#wbs-conn-selbar' ? bar : null; } };
    sandbox.renderBar(mask, (focusIds || []).slice(), !!readOnly);
    return { html: bar.innerHTML, hidden: bar.hidden };
  }
  const lineOnly = renderBar(false, [], ['session\u0001s1\u0001\u0001uid-a']);
  assert.match(lineOnly.html, /data-conn-sel="disconnect"/, '只选线条给断开按钮');
  assert.doesNotMatch(lineOnly.html, /data-conn-sel="delete"/, '只选线条不给删除会话按钮');
  assert.match(lineOnly.html, /断开连接/, '单条线文案是断开连接');
  const twoLines = renderBar(false, [], ['a', 'b']);
  assert.match(twoLines.html, /断开 2 条连接/, '多条线批量断开文案带数量');
  const mixed = renderBar(false, ['session:s1'], ['a']);
  assert.match(mixed.html, /已选 1 个节点 1 条连接/);
  assert.match(mixed.html, /断开 1 条连接/);
  assert.doesNotMatch(mixed.html, /data-conn-sel="delete"/, '混合选中优先断线，不给删除');
  const nodesOnly = renderBar(false, ['session:s1'], []);
  assert.match(nodesOnly.html, /data-conn-sel="delete"/, '只选节点才有删除入口');
  assert.doesNotMatch(nodesOnly.html, /data-conn-sel="disconnect"/);
  const ro = renderBar(true, ['session:s1'], ['a']);
  assert.doesNotMatch(ro.html, /data-conn-sel="disconnect"/, '只读不渲染断开按钮');
  assert.doesNotMatch(ro.html, /data-conn-sel="delete"/, '只读不渲染删除按钮');
  assert.match(ro.html, /只读 不能改动/);
  // 账号没有删除这件事：只选账号时不能出现删除入口。
  const accountOnly = renderBar(false, ['account:uid-a'], []);
  assert.doesNotMatch(accountOnly.html, /data-conn-sel="delete"/, '只选账号不得出现删除按钮');
});

test('新交互提示与词典收录框选、平移、断开与批量结果文案', () => {
  assert.match(injectSource, /点账号和会话或工作区连线 左键拖动框选 右键拖动平移/);
  assert.match(injectSource, /共享会话池已开启 所有会话和工作区都在全部账号里 左键拖动框选查看 右键拖动平移/);
  assert.match(injectSource, /id="wbs-conn-hint-text2">点连线选中连接 再断开连接</, '静态提示已改为先选线再断开');
  assert.match(injectSource, /hintTail\.textContent = sessTr\('点连线选中连接 再断开连接'\)/, '重画时提示也同步为选线再断开');
  const dict = sliceSource('  var WBS_I18N_EN = {', '  function wbsSystemLanguage() {', 'WBS_I18N_EN');
  [
    '点账号和会话或工作区连线 左键拖动框选 右键拖动平移',
    '共享会话池已开启 所有会话和工作区都在全部账号里 左键拖动框选查看 右键拖动平移',
    '点连线选中连接 再断开连接',
    '断开连接',
    '断开 {n} 条连接',
    '已断开 {n} 条连接',
    '已断开 {n} 条连接 {m} 条失败',
    '断开 {n} 条连接失败',
    '断开连接失败 {reason}',
    '只读 不能改动',
    '已选 {n} 条连接',
    '已选 {n} 个节点 {m} 条连接',
  ].forEach(function (key) {
    assert.ok(dict.includes("'" + key + "'") || dict.includes('"' + key + '"'), '词典缺少新交互文案：' + key);
  });
  assert.match(injectSource, /if \(btn\.getAttribute\('data-conn-sel'\) === 'disconnect'\) \{ connGraphDisconnectSelected\(\); return; \}/);
  assert.doesNotMatch(injectSource, /action: 'unlink'/, '旧点线直接生成 unlink 待确认的赋值路径已移除');
});

test('显式全部账号哨兵在同步目标解析里压过工作区与默认名单', () => {
  const src = sliceSource('    var hasOwn = Object.prototype.hasOwnProperty;', '    function syncDefaultTargetUids() {', 'syncTargetUidsFor');
  const sandbox = {
    sessionsState: { syncSettings: null },
    canonicalWorkspaceUI: function (value) { return String(value || '').replace(/\\/g, '/').toLowerCase(); },
  };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.resolve = syncTargetUidsFor;', sandbox, { filename: 'inject-syncTargetUidsFor.js' });
  const settings = {
    targets: {
      default: ['uid-a'],
      workspaces: { 'e:/p': ['uid-b'] },
      sessions: { 'lin-all': null, 'lin-x': ['uid-c'] },
    },
    sessionTargets: { 'lin-all': null, 'lin-x': ['uid-c'] },
    sessionLineages: { 'uid-a': { 'sess-all': 'lin-all', 'sess-x': 'lin-x' } },
  };
  sandbox.sessionsState.syncSettings = settings;
  assert.equal(sandbox.resolve('session', 'sess-all', 'uid-a', 'E:/p'), null, '会话显式全部账号不被工作区名单覆盖');
  assert.deepEqual(Array.from(sandbox.resolve('session', 'sess-x', 'uid-a', 'E:/p')), ['uid-c']);
  assert.deepEqual(Array.from(sandbox.resolve('session', 'sess-plain', 'uid-a', 'E:/p')), ['uid-b'], '没有自己名单的会话继承工作区');
  settings.targets.workspaces['e:/p'] = null;
  assert.equal(sandbox.resolve('session', 'sess-plain', 'uid-a', 'E:/p'), null, '工作区显式全部账号压过默认名单');
  delete settings.targets.workspaces['e:/p'];
  assert.deepEqual(Array.from(sandbox.resolve('session', 'sess-plain', 'uid-a', 'E:/p')), ['uid-a'], '都没有就回到默认名单');
  assert.ok(injectSource.includes("if (ctx.mode === 'task' && !(ctx.ids && ctx.ids.length))"), '任务组前置校验仍在');
  assert.match(injectSource, /var itemUids = checked\.length >= syncSettingsAccounts\(\)\.length \? null : checked;/, '全选账号按全部账号 null 提交');
});

test('会话行切换确认认宿主侧栏选中态，不再每 350ms 重复点击到超时', () => {
  const start = injectSource.indexOf('    function openCopiedSession(sessionId, startedAt) {');
  assert.ok(start > 0);
  const end = injectSource.indexOf('    // token 过期状态', start);
  const body = injectSource.slice(start, end > start ? end : start + 8000);
  assert.match(body, /WBS_COMPAT\.getSelectedConversationId\(document\)[\s\S]{0,80}=== id\) return true;/, 'isActive 要读宿主选中会话');
  assert.match(body, /return \{ sdk: shortId\(sdk\), dom: shortId\(dom\), sel: shortId\(sel\) \};/, '日志带宿主选中会话');
  assert.match(body, /\.agents-conversation-row\[data-conversation-id\],\.conversation-item\[data-conversation-id\]/, 'DOM 回退先点侧栏行而不是会话主体');
  assert.match(body, /var mainBtn = clickable\.querySelector\('.agents-conversation-main'\);[\s\S]{0,80}?if \(mainBtn\) clickable = mainBtn;/, '点侧栏行内真正带 onClick 的会话按钮');
});

test('连接图遮罩带产品 profile 并在打开期间跟随宿主深浅色重绘', () => {
  const ensure = sliceSource("    function ensureConnGraph() {", '    function closeConnGraph()', 'ensureConnGraph');
  assert.match(ensure, /mask\.setAttribute\('data-wbs-profile', PROFILE_ID\);/, '遮罩根节点必须带 profile，深色变量规则才会命中');
  assert.match(ensure, /mask\.__wbsThemeDark = connThemeDark\(\);/, '打开时记录当前深浅');
  assert.match(ensure, /new MutationObserver\(function \(\) \{\s*if \(!connGraphOpen\(\)\) return;/, '只在打开期间响应主题变化');
  assert.match(ensure, /var darkNow = connThemeDark\(\);\s*if \(darkNow === mask\.__wbsThemeDark\) return;\s*mask\.__wbsThemeDark = darkNow;\s*connPainted = \{ top: -1, bottom: -1, lod: '' \};\s*renderConnGraph\(\);/, '主题切换清缓存并立刻重涂');
  assert.match(ensure, /attributeFilter: \['data-theme', 'class', 'data-wbs-theme-id'\]/, '观察 html 主题属性');
  assert.match(ensure, /attributeFilter: \['class', 'data-vscode-theme-name', 'data-vscode-theme-kind'\]/, '观察 CodeBuddy 宿主主题属性');
  // 持久浮层统一写 profile，避免任何 .wbs-root 外浮层在 CodeDaddy 深色下保持浅色。
  const mount = sliceSource('    function mountPersistentOverlay(node) {', '    // 统一自绘确认弹窗', 'mountPersistentOverlay');
  assert.match(mount, /node\.setAttribute\('data-wbs-profile', PROFILE_ID\);/, '挂 body 的浮层无条件写 profile');
  // 深色变量规则必须覆盖 data-wbs-panel-overlay 的 codebuddy 两产品。
  assert.match(injectSource, /:is\(html\.cb-dark,html\.dark,html\.vscode-dark,html\[data-theme="dark"\],body\.cb-dark,body\.dark,body\.vscode-dark,body\[data-theme="dark"\],body\[data-vscode-theme-name\*="dark" i\],body\[data-vscode-theme-name\*="night" i\]\) :is\(\.wbs-root\[data-wbs-profile="codebuddy-cn"\],\.wbs-root\[data-wbs-profile="codebuddy-intl"\],\[data-wbs-panel-overlay\]\[data-wbs-profile="codebuddy-cn"\],\[data-wbs-panel-overlay\]\[data-wbs-profile="codebuddy-intl"\]\)\{color-scheme:dark;/, '遮罩浮层在 CodeDaddy 深色下套深色变量');
  const theme = sliceSource('    function connThemeDark() {', '    // 同一颗颜色在两种主题下用不同透明度', 'connThemeDark');
  assert.match(theme, /data-wbs-theme-id/, 'WorkDaddy 主题标识可判深色');
  assert.match(theme, /\^\\bcb-dark\\b\$?|\/\\bcb-dark\\b\//, 'CodeDaddy cb-dark 类可判深色');
  assert.match(theme, /data-vscode-theme-name/, 'VS Code 深色主题名可判深色');
});
