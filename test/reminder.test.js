'use strict';

/**
 * 提醒模块的脱机用例（不启动 Electron）。
 *
 * 覆盖：字段归一化 / 增量合并 / 四类规则 / 完成与已读 / 收件箱归档 / 坏 JSON 兜底。
 * 重点守住「只推变化字段不会把已有字段冲空」——这条曾导致超期规则静默失效。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const reminder = require('../src/main/reminder.js');

const dir = path.join(os.tmpdir(), `saint-reminder-test-${Date.now()}`);
fs.mkdirSync(dir, { recursive: true });

const notifications = [];
const store = reminder.createStore({
  userDataDir: dir,
  port: 0,
  onNotify: (n) => notifications.push(n),
});

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? ' → ' + extra : ''}`);
  }
}

const today = new Date();
const day = (offset) => {
  const d = new Date(today.getTime() + offset * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

store.start();

/* 1. 标准推送 */
const push = store.ingest(
  {
    source: 'QRAP',
    items: [
      {
        id: 'Q-1001',
        title: 'A柱护板划伤未结案',
        detail: '客户投诉批次 B2601，已挂起 9 天',
        severity: '高',
        owner: '张三',
        due: day(-3),
        createdAt: day(-9),
        status: '处理中',
      },
      {
        id: 'Q-1002',
        title: '门板总成尺寸超差',
        severity: 'normal',
        owner: '李四',
        due: day(5),
        createdAt: day(-1),
        status: 'open',
      },
    ],
  },
  { notify: false }
);
ok('标准推送：识别 2 条', push.ok && push.added === 2, JSON.stringify(push));

/* 2. 极简格式 */
const push2 = store.ingest([{ title: 'PLM 变更单待审批 ECN-2026-88' }], { source: 'PLM' });
ok('极简格式：只有 title 也能入库', push2.ok && push2.added === 1, JSON.stringify(push2));

/* 3. 重复推送只更新 */
const again = store.ingest(
  { source: 'QRAP', items: [{ id: 'Q-1001', title: 'A柱护板划伤未结案', severity: 'high', status: '处理中' }] },
  { notify: false }
);
ok('重复推送：不新增、只更新', again.added === 0 && again.updated === 1, JSON.stringify(again));
ok('重复推送不重复弹通知', notifications.length === 1, `notifications=${notifications.length}`);

/* 4. 规则命中 */
const snap = store.snapshot();
const byId = {};
for (const it of snap.items) byId[it.id] = it;

ok('超期 + 高优先级 → 命中两条规则', byId['QRAP::Q-1001'].hits.length >= 2, JSON.stringify(byId['QRAP::Q-1001'].hits));
ok('未超期 → 不命中超期规则', !byId['QRAP::Q-1002'].hits.includes('超期未关闭'), JSON.stringify(byId['QRAP::Q-1002'].hits));
ok('正常优先级 → 不命中高优先级规则', !byId['QRAP::Q-1002'].hits.includes('高优先级未处理'));
ok('计数：待处理 3 条', snap.counts.open === 3, JSON.stringify(snap.counts));

/* 5. 关闭后不再提醒 */
store.ingest({ source: 'QRAP', items: [{ id: 'Q-1002', title: '门板总成尺寸超差', status: '已关闭' }] }, { notify: false });
const closed = store.snapshot().items.find((it) => it.id === 'QRAP::Q-1002');
ok('关闭的问题不再命中任何规则', closed.hits.length === 0, JSON.stringify(closed.hits));

/* 6. 完成 / 未读 */
store.markDone('QRAP::Q-1001', true);
const snap3 = store.snapshot();
ok('标记完成：open 减 1', snap3.counts.open === 2, JSON.stringify(snap3.counts));
ok('已完成不计入 needManage', snap3.items.find((it) => it.id === 'QRAP::Q-1001').done === true);

/* 7. 规则可配 */
store.saveRules([{ id: 'r1', name: '只要 QRAP 超 2 天', type: 'overdue', days: 2, source: 'QRAP', enabled: true }]);
const snap4 = store.snapshot();
ok('自定义规则生效：只剩这一条规则', snap4.rules.length === 1 && snap4.rules[0].name === '只要 QRAP 超 2 天');

/* 8. 每日汇总 */
const info = store.digest();
ok('汇总：日期与总数', /^\d{4}-\d{2}-\d{2}$/.test(info.date) && info.total === 2, JSON.stringify(info));

/* 9. 文件投递 */
const inbox = store.getInboxDir();
fs.mkdirSync(inbox, { recursive: true });
fs.writeFileSync(
  path.join(inbox, 'push-001.json'),
  JSON.stringify({ source: 'PLM', items: [{ id: 'P-77', title: '图纸变更待确认', severity: 'high' }] }),
  'utf8'
);
store.scanInbox();
ok('收件箱文件被读走', store.snapshot().items.some((it) => it.id === 'PLM::P-77'));
ok('处理完的文件已归档', !fs.readdirSync(inbox).some((n) => n === 'push-001.json'));

/* 10. 坏文件不崩 */
fs.writeFileSync(path.join(inbox, 'broken.json'), '{ not json', 'utf8');
store.scanInbox();
ok('坏 JSON 标记为 .bad，不中断', fs.readdirSync(inbox).some((n) => n.endsWith('.bad')));

/* 11. 只报变化的增量（没标题，只有编号 + 状态） */
const partial = store.ingest({ source: 'PLM', items: [{ id: 'P-77', status: '已关闭' }] }, { via: 'test' });
ok('只推状态也能收下', partial.ok === true && partial.updated === 1, JSON.stringify(partial));
const p77 = store.snapshot().items.find((it) => it.id === 'PLM::P-77');
ok('增量更新不冲掉原标题', Boolean(p77 && p77.title === '图纸变更待确认'), JSON.stringify(p77 && p77.title));
ok('增量更新把状态写进去了', Boolean(p77 && p77.status === '已关闭'), JSON.stringify(p77 && p77.status));
ok('关闭后不再进规则命中', Boolean(p77 && p77.needManage === false), JSON.stringify(p77 && p77.hits));

const unknown = store.ingest({ items: [{ id: 'NOT-EXIST', status: '已关闭' }] }, { via: 'test' });
ok('对不上编号的裸增量被拒收', unknown.ok === false, JSON.stringify(unknown));

store.stop();

console.log(`\n${path.basename(__filename)}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
