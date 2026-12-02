// 界面几何自检：启动私有端口的服务与无头 Chrome，量顶栏、页签、列数。
// 用法：node tests/check_ui.mjs
// 依赖 node 22+ 自带的 WebSocket 与系统里的 Google Chrome，无需 npm。

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = process.env.CHECK_PORT || '8960';
const workspace = mkdtempSync(path.join(tmpdir(), 'hub-ui-check-'));
const stateFile = path.join(workspace, 'state.json');
const dbFile = path.join(workspace, 'hub.db');
const chromeDir = path.join(workspace, 'chrome');
const failures = [];
let server = null;
let chrome = null;
let ws = null;
let sessionId = null;
let seq = 0;
const pending = new Map();
let consoleErrors = [];
let actualPort = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(scene, msg) {
  failures.push(`[${scene}] ${msg}`);
}

function send(method, params = {}, session = sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId: session || undefined }));
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`${method} 超时`));
      }
    }, 10000);
  });
}

async function evaluate(expression) {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || '页面脚本报错');
  return res.result.value;
}

async function waitFor(expression, label, timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await evaluate(`Boolean(${expression})`)) return;
    await sleep(100);
  }
  throw new Error(`等待超时：${label}`);
}

const PROBE = `(() => {
  const q = (s) => document.querySelector(s);
  const r = (s) => q(s).getBoundingClientRect();
  const topbar = r('.topbar'), brand = r('.brand'), tabs = r('.tabs'), actions = r('.top-actions');
  return {
    vw: innerWidth,
    bodyDisplay: getComputedStyle(document.body).display,
    topbarW: topbar.width,
    topbarH: topbar.height,
    favs: document.querySelectorAll('.pin-fav').length,
    tabs: document.querySelectorAll('.tab').length,
    brandRight: brand.right,
    brandBottom: brand.bottom,
    tabsLeft: tabs.left,
    tabsRight: tabs.right,
    tabsTop: tabs.top,
    tabsPos: getComputedStyle(q('.tabs')).position,
    clientW: document.documentElement.clientWidth,
    tabsCenter: (tabs.left + tabs.right) / 2,
    actionsLeft: actions.left,
    scrollW: document.documentElement.scrollWidth,
    cols: document.querySelectorAll('.board-col').length,
    pinNames: [...document.querySelectorAll('.pin')].map((p) => { try { return JSON.parse(p.dataset.ctx).path.split('/').pop(); } catch (e) { return ''; } }),
    page: state.page,
    pages: (() => {
      const t = document.querySelector('#pager').innerText;
      const parts = t.split(' / ');
      return parts.length > 1 ? Number(parts[1].split(' ')[0]) || 0 : 0;
    })(),
    hash: location.hash,
    chipUnread: getComputedStyle(document.querySelector('#chipUnread')).display,
    chipSilent: getComputedStyle(document.querySelector('#chipSilent')).display,
    msgs: document.querySelectorAll('.msg').length,
    sidebar: getComputedStyle(q('.sidebar')).display,
    active: (q('.tab.active') || {}).innerText || ''
  };
})()`;

async function metrics(width, height, mobile) {
  await send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: Boolean(mobile),
  });
}

async function goto(url) {
  consoleErrors = [];
  await send('Page.navigate', { url });
  await waitFor("document.querySelector('.topbar')", '页面加载');
  await sleep(400);
}

async function scene(name, { width, height, mobile, hash, expect }) {
  await metrics(width, height, mobile);
  await goto(`http://127.0.0.1:${actualPort}/index.html?check=${Date.now()}#${hash}`);
  await waitFor(expect.rows ? "document.querySelectorAll('.board-col').length > 0" : "document.querySelectorAll('.msg').length > 0", '内容渲染');
  const m = await evaluate(PROBE);

  if (m.bodyDisplay !== 'block') fail(name, `body 应为 block，实际 ${m.bodyDisplay}（类名撞样式会让整页变成 flex）`);
  if (Math.abs(m.topbarW - m.clientW) > 1) fail(name, `顶栏宽应等于可视宽 ${m.clientW}，实际 ${Math.round(m.topbarW)}`);
  if (m.topbarH > (mobile ? 80 : 50)) fail(name, `顶栏高 ${Math.round(m.topbarH)} 超过上限`);
  if (expect.tabs && m.tabs !== expect.tabs) fail(name, `页签应 ${expect.tabs} 个，实际 ${m.tabs}`);
  if (m.scrollW > m.clientW + 1) fail(name, `横向溢出：scrollWidth ${m.scrollW} > 可视宽 ${m.clientW}`);
  if (expect.tabsCentered) {
    if (Math.abs(m.tabsCenter - m.clientW / 2) > 3) fail(name, `页签应居中于 ${m.clientW / 2}，实际 ${Math.round(m.tabsCenter)}`);
    if (m.brandRight > m.tabsLeft + 1) fail(name, `品牌右缘 ${Math.round(m.brandRight)} 压到页签左缘 ${Math.round(m.tabsLeft)}`);
    if (m.tabsRight > m.actionsLeft + 1) fail(name, `页签右缘 ${Math.round(m.tabsRight)} 压到操作区 ${Math.round(m.actionsLeft)}`);
  }
  if (m.tabsPos !== 'absolute' && m.brandBottom > m.tabsTop + 1) fail(name, `品牌下缘 ${Math.round(m.brandBottom)} 压到页签上缘 ${Math.round(m.tabsTop)}`);
  if (m.brandRight > m.actionsLeft + 1) fail(name, `品牌右缘 ${Math.round(m.brandRight)} 压到操作区左缘 ${Math.round(m.actionsLeft)}`);
  if (expect.cols && m.cols !== expect.cols) fail(name, `列数应 ${expect.cols}，实际 ${m.cols}`);
  const dups = m.pinNames.filter((n, i) => n && m.pinNames.indexOf(n) !== i);
  if (expect.cols && dups.length) fail(name, `图片墙出现重复图片：${dups[0]} 共 ${dups.length} 张`);
  if (expect.cols && m.favs !== m.pinNames.length) fail(name, `爱心按钮应 ${m.pinNames.length} 个，实际 ${m.favs}`);
  if (expect.pinsMin && m.pinNames.length < expect.pinsMin) fail(name, `收藏页至少应有 ${expect.pinsMin} 张，实际 ${m.pinNames.length}`);
  if (expect.hideChips && (m.chipUnread !== 'none' || m.chipSilent !== 'none')) fail(name, '图片页签不应显示未读与静默筛选');
  if (expect.clamped && (m.page !== m.pages || m.hash.includes('page=999'))) fail(name, `越界页未回写：page ${m.page}/${m.pages} ${m.hash}`);
  if (expect.msgs && m.msgs < 1) fail(name, '列表没有消息');
  if (expect.sidebar && m.sidebar === 'none') fail(name, '消息页侧栏不应隐藏');
  if (expect.active && m.active !== expect.active) fail(name, `当前页签应 ${expect.active}，实际 ${m.active}`);
  if (consoleErrors.length) fail(name, `控制台报错 ${consoleErrors.length} 条：${consoleErrors[0]}`);
  return m;
}

async function stopAll() {
  try { if (ws) ws.close(); } catch (e) {}
  try { if (chrome) chrome.kill('SIGKILL'); } catch (e) {}
  try { if (server) server.kill('SIGTERM'); } catch (e) {}
  await sleep(300);
  try { rmSync(workspace, { recursive: true, force: true }); } catch (e) {}
}

async function main() {
  if (!existsSync(CHROME)) {
    console.log('跳过：没有找到 Google Chrome');
    process.exit(2);
  }

  server = spawn('python3', ['server.py'], {
    cwd: ROOT,
    env: { ...process.env, HUB_PORT: PORT, HUB_STATE: stateFile, HUB_DB: dbFile },
    stdio: 'ignore',
  });

  for (let i = 0; i < 80; i += 1) {
    try {
      const st = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (st.port) { actualPort = st.port; break; }
    } catch (e) {}
    await sleep(150);
  }
  if (!actualPort) throw new Error('服务没有写出端口');
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${actualPort}/health`);
      if (r.ok) break;
    } catch (e) {}
    await sleep(150);
  }

  chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${chromeDir}`, '--remote-debugging-port=0', 'about:blank',
  ], { stdio: 'ignore' });

  let wsUrl = null;
  for (let i = 0; i < 80; i += 1) {
    try {
      const lines = readFileSync(path.join(chromeDir, 'DevToolsActivePort'), 'utf8').split('\n');
      const port = (lines[0] || '').trim();
      const uu = (lines[1] || '/devtools/browser').trim();
      if (port) { wsUrl = `ws://127.0.0.1:${port}${uu.startsWith('/') ? uu : '/' + uu}`; break; }
    } catch (e) {}
    await sleep(150);
  }
  if (!wsUrl) throw new Error('Chrome 没有打开调试端口');

  ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('连不上 Chrome 调试端口'));
  });
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
    }
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      consoleErrors.push(msg.params.entry.text);
    }
  };

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' }, null);
  const attach = await send('Target.attachToTarget', { targetId, flatten: true }, null);
  sessionId = attach.sessionId;
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');

  const pics = '19ea59dce61f';
  const scenes = [];
  scenes.push(['1280 图片页签', await scene('1280 图片页签', {
    width: 1280, height: 900, hash: `view=board&job=${pics}`,
    expect: { rows: true, tabsCentered: true, cols: 5, active: '图片', tabs: 5, hideChips: true },
  })]);
  await evaluate("document.querySelector('.pin-fav').click()");
  await sleep(700);
  const favOn = await evaluate("Boolean(document.querySelector('.pin-fav.on'))");
  if (!favOn) fail('1280 图片页签', '点击爱心后没有点亮收藏状态');
  // 灯箱爱心：打开第一张图，确认收藏状态同步
  await evaluate("document.querySelector('.pin:not(.miss) img').click()");
  await waitFor("document.querySelector('#lbFav') && !document.querySelector('#lightbox').classList.contains('hidden')", '灯箱打开');
  const lbOn = await evaluate("document.querySelector('#lbFav').classList.contains('on')");
  if (!lbOn) fail('1280 图片页签', '灯箱里的爱心没有同步收藏状态');
  await evaluate("document.querySelector('#lightboxClose').click()");

  scenes.push(['1280 越界页', await scene('1280 越界页', {
    width: 1280, height: 900, hash: `view=board&job=${pics}&page=999`,
    expect: { rows: true, tabsCentered: true, cols: 5, active: '图片', hideChips: true, clamped: true },
  })]);

  scenes.push(['1280 收藏页', await scene('1280 收藏页', {
    width: 1280, height: 900, hash: 'view=favorites',
    expect: { rows: true, tabsCentered: true, cols: 5, active: '收藏', pinsMin: 1 },
  })]);
  scenes.push(['1600 图片页签', await scene('1600 图片页签', {
    width: 1600, height: 900, hash: `view=board&job=${pics}`,
    expect: { rows: true, tabsCentered: true, cols: 6, active: '图片', hideChips: true },
  })]);
  scenes.push(['390 图片页签', await scene('390 图片页签', {
    width: 390, height: 844, mobile: true, hash: `view=board&job=${pics}`,
    expect: { rows: true, cols: 2, active: '图片', hideChips: true },
  })]);
  scenes.push(['1280 消息页签', await scene('1280 消息页签', {
    width: 1280, height: 900, hash: '',
    expect: { tabsCentered: true, msgs: true, sidebar: true, active: '消息' },
  })]);

  for (const [name, m] of scenes) {
    console.log(`${failures.some((f) => f.startsWith(`[${name}]`)) ? 'FAIL' : 'PASS'}  ${name}  ` +
      `顶栏 ${Math.round(m.topbarW)}px 页签中心 ${Math.round(m.tabsCenter)} 列 ${m.cols || '-'} 消息 ${m.msgs}`);
  }

  if (failures.length) {
    console.error('\n界面自检未通过：');
    failures.forEach((f) => console.error(' - ' + f));
    process.exitCode = 1;
  } else {
    console.log('\n界面自检全部通过');
  }
}

main().catch((err) => {
  console.error('界面自检失败：', err.message);
  process.exitCode = 1;
}).finally(stopAll);
