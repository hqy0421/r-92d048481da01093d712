import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// End-to-end browser scenario for the two-line solo drill (两处独练).
// Run with: node checks/drill-browser.mjs
// Set CHROMIUM_BIN to a Chromium/Chrome binary if `chromium` is not on PATH.

async function until(predicate, description, attempts = 150) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await predicate()) return;
    await delay(70);
  }
  throw new Error('Timed out: ' + description);
}

async function connect(child) {
  let info = '';
  let failure;
  child.stderr.on('data', chunk => { info += chunk; });
  child.once('error', error => { failure = error; });
  await until(() => {
    if (failure) throw failure;
    return info.includes('DevTools listening on ws://127.0.0.1:');
  }, 'local browser started');
  const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(info)[1];
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const socket = new WebSocket(tabs.find(item => item.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  let sequence = 0;
  const pending = new Map();
  const diagnostics = [];
  socket.addEventListener('message', event => {
    const result = JSON.parse(event.data);
    if (result.method === 'Runtime.exceptionThrown') {
      const details = result.params.exceptionDetails;
      diagnostics.push('uncaught: ' + (details?.exception?.description ?? details?.text ?? 'unknown'));
    } else if (result.method === 'Log.entryAdded' && result.params.entry?.level === 'error') {
      diagnostics.push('browser-log: ' + result.params.entry.text);
    } else if (result.method === 'Runtime.consoleAPICalled' &&
      ['error', 'warning'].includes(result.params.type)) {
      diagnostics.push('console.' + result.params.type + ': ' +
        result.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
    }
    if (pending.has(result.id)) pending.get(result.id)(result);
  });
  async function send(method, params = {}) {
    const id = ++sequence;
    let timer;
    const reply = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Browser request timed out: ' + method)), 8_000);
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    }).finally(() => {
      clearTimeout(timer);
      pending.delete(id);
    });
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  return {
    close: () => socket.close(), send, diagnostics,
    async evaluate(action, ...args) {
      const expression = '(' + action.toString() + ')(' +
        args.map(value => JSON.stringify(value)).join(',') + ')';
      const outcome = await send('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true,
      });
      if (outcome.exceptionDetails) {
        throw new Error(outcome.exceptionDetails.exception?.description ?? outcome.exceptionDetails.text);
      }
      return outcome.result.value;
    },
  };
}

const directory = await mkdtemp(join(tmpdir(), 'practiceturn-drill-browser-'));
const server = spawn(process.platform === 'win32' ? 'py' : 'python3',
  ['-B', '-u', '-m', 'practiceturn.server', '--port', '0',
    '--db', join(directory, 'rehearsals.sqlite')],
  { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
let stdout = '', serverLog = '';
server.stdout.on('data', chunk => { stdout += chunk; });
server.stderr.on('data', chunk => { serverLog += chunk; });
const serverClosed = new Promise(resolve => server.once('close', resolve));
let browser, closed, page;
try {
  await until(() => stdout.includes('PracticeTurn:'), 'Python startup');
  const origin = stdout.trim().split(' ').at(-1);
  browser = spawn(process.env.CHROMIUM_BIN ?? 'chromium', [
    '--headless', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1', '--window-size=1190,1000',
    '--autoplay-policy=no-user-gesture-required',
    '--user-data-dir=' + join(directory, 'profile'), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  closed = new Promise(resolve => browser.once('close', resolve));
  page = await connect(browser);
  await page.send('Runtime.enable');
  await page.send('Log.enable');
  const evaluate = page.evaluate;
  await page.send('Page.navigate', { url: origin });
  await until(() => evaluate(() => !!document.querySelector('#role option')), 'rehearsal role choices');
  await evaluate(() => { window.originUrl = location.origin; });

  // Start the main rehearsal as 灯塔员 and reach the mid-scene entry point.
  await evaluate(() => {
    document.querySelector('#role').value = '灯塔员';
    document.querySelector('#setup button').click();
  });
  await until(() => evaluate(() => !document.querySelector('#desk').hidden), 'working rehearsal starts');
  await evaluate(() => {
    document.querySelector('#reading').value = '灯还亮吗';
    document.querySelector('#suggest').click();
  });
  await until(() => evaluate(() => !!document.querySelector('#matches button')), 'lamp-in candidate');
  await evaluate(() => document.querySelector('#matches button').click());
  await until(() => evaluate(() => document.querySelector('#review').textContent.includes('lamp-in')),
    'lamp-in confirmed in main review');
  // Synthetic CDP clicks carry no user activation, and the main desk keeps its
  // busy lock until the cue playback promise settles. Wait for the handler's
  // terminal status line (and the review row) so the next click is not swallowed.
  async function playPartner(caption, lineId) {
    await evaluate((text) => {
      const btn = [...document.querySelectorAll('#partners button')]
        .find(item => item.textContent.includes(text));
      if (!btn) throw new Error('partner button missing: ' + text);
      btn.click();
    }, caption);
    await until(() => evaluate((id) => {
      const status = document.querySelector('#status').textContent;
      return document.querySelector('#review').textContent.includes(id) &&
        (status.includes('已接对手句') || status.includes('浏览器未播放'));
    }, lineId), 'partner ' + lineId + ' settled');
  }
  await playPartner('绳子已经放下了', 'rope-down');
  await playPartner('还有两分钟', 'clock-start');

  // Open the picker; the two duplicate 我听见了 replies are the defaults.
  await evaluate(() => document.querySelector('#open-drill').click());
  await until(() => evaluate(() => document.querySelector('#drill-picker').open), 'drill picker opens');
  assert.ok(await evaluate(() => document.querySelector('#drill-picker-info').textContent.includes('前置已齐')),
    'picker reports both defaults as prerequisite-ready');
  assert.equal(await evaluate(() => document.querySelector('#drill-pick-a').value), 'rope-heard');
  assert.equal(await evaluate(() => document.querySelector('#drill-pick-b').value), 'clock-heard');
  await evaluate(() => document.querySelector('#drill-picker-go').click());
  await until(() => evaluate(() => !document.querySelector('#drill-desk').hidden &&
    document.querySelector('#drill-title').textContent.includes('两处回话独练')), 'drill workspace opens');

  assert.equal(await evaluate(() => document.querySelectorAll('#drill-slots .drill-slot').length), 2);
  assert.ok(await evaluate(() => document.querySelector('#drill-context').textContent.includes('绳子已经放下了')),
    'context keeps rope-down 前情');
  assert.ok(await evaluate(() => document.querySelector('#drill-context').textContent.includes('还有两分钟')),
    'context keeps clock-start 前情');
  assert.ok(await evaluate(() => [...document.querySelectorAll('.drill-badge')]
    .every(badge => badge.textContent === '本遍可接')), 'both targets ready');

  // Suggest only offers targets still connectable in the current run, so after
  // one reply is confirmed the next suggest returns just the remaining one.
  async function practiceReply(wanted) {
    await evaluate(() => {
      document.querySelector('#drill-reading').value = '我听见了';
      document.querySelector('#drill-suggest').click();
    });
    await until(() => evaluate((line) => [...document.querySelectorAll('#drill-matches button')]
      .some(btn => btn.textContent.includes(line)), wanted), 'candidate for ' + wanted);
    await evaluate((id) => [...document.querySelectorAll('#drill-matches button')]
      .find(btn => btn.textContent.includes(id)).click(), wanted);
    await until(() => evaluate((line) => {
      const slot = [...document.querySelectorAll('#drill-slots .drill-slot')]
        .find(card => card.textContent.includes(line));
      return !!slot && slot.classList.contains('drill-state-done');
    }, wanted), 'slot marked done for ' + wanted);
    // The candidate handler releases its busy lock only after its final status.
    await until(() => evaluate((id) =>
      document.querySelector('#drill-status').textContent.includes('已确认 ' + id), wanted),
    'confirm settled for ' + wanted);
  }

  // Practice the two selected replies in run 1.
  await practiceReply('rope-heard');
  assert.ok(await evaluate(() => document.querySelector('#drill-review').textContent.includes('rope-heard')),
    'rope-heard event in drill review');
  await practiceReply('clock-heard');
  await until(() => evaluate(() => document.querySelector('#drill-title').textContent.includes('两句已练完')),
    'both drill replies finish the run');
  assert.ok(await evaluate(() => location.hash.startsWith('#drill/')), 'drill hash set');

  // The main room is untouched: same three events, cross still locked via API.
  const parentState = await evaluate(async () => {
    const id = location.hash.slice(1).replace('drill/', '');
    const drill = await (await fetch('/api/rooms/' + id)).json();
    const parent = await (await fetch('/api/rooms/' + drill.parent)).json();
    const blocked = await fetch('/api/rooms/' + drill.parent + '/partner', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: parent.revision, line_id: 'cross' }),
    });
    return { completed: parent.completed, status: parent.status, crossStatus: blocked.status };
  });
  assert.deepEqual(parentState.completed, ['lamp-in', 'rope-down', 'clock-start']);
  assert.equal(parentState.crossStatus, 409, 'main cross line stays locked after drill');

  // Leave: the main desk returns only once goHome has refetched the parent and
  // restored the main-room hash (waiting on #desk alone can race its stale title).
  await evaluate(() => document.querySelector('#drill-exit').click());
  await until(() => evaluate(() => !location.hash.includes('drill/') &&
    !document.querySelector('#desk').hidden), 'back on main desk with main hash');
  await until(() => evaluate(() => document.querySelector('#drill-list').textContent.includes('rope-heard')),
    'drill history listed on main desk');

  // Reopen the drill from history and start a second 遍; review separates runs.
  await evaluate(() => [...document.querySelectorAll('#drill-list button')]
    .find(btn => btn.textContent.includes('打开独练')).click());
  await until(() => evaluate(() => !document.querySelector('#drill-desk').hidden &&
    document.querySelector('#drill-title').textContent.includes('第 1 遍')), 'drill reopened at finished run');
  assert.equal(await evaluate(() => document.querySelectorAll('#drill-review details').length), 1);
  await evaluate(() => document.querySelector('#drill-next').click());
  await until(() => evaluate(() => document.querySelector('#drill-title').textContent.includes('第 2 遍')),
    'second run started');
  await until(() => evaluate(() => document.querySelectorAll('#drill-review details').length === 2),
    'two run panels rendered');
  assert.ok(await evaluate(() => document.querySelector('#drill-review').textContent.includes('第 1 遍')),
    'first run remains reviewable');

  await practiceReply('rope-heard');
  await practiceReply('clock-heard');
  await until(() => evaluate(() => document.querySelector('#drill-title').textContent.includes('两句已练完')),
    'run 2 finished');
  const reviewCounts = await evaluate(() => [...document.querySelectorAll('#drill-review details summary')]
    .map(summary => summary.textContent));
  assert.ok(reviewCounts.some(text => text.includes('第 1 遍') && text.includes('2 句')));
  assert.ok(reviewCounts.some(text => text.includes('第 2 遍') && text.includes('2 句')));

  // Remember the first drill's fragment before creating the locked selection.
  const firstDrillHash = await evaluate(() => location.hash);
  assert.match(firstDrillHash, /^#drill\/[a-f0-9]{32}$/);

  // A selection whose prerequisites are absent stays locked in the drill UI.
  // This runs on the original page that still holds the main room in memory.
  await evaluate(() => document.querySelector('#drill-exit').click());
  await until(() => evaluate(() => !location.hash.includes('drill/') &&
    !document.querySelector('#desk').hidden), 'main desk for locked pick');
  await evaluate(() => document.querySelector('#open-drill').click());
  await until(() => evaluate(() => document.querySelector('#drill-picker').open), 'picker again');
  await evaluate(() => {
    const a = document.querySelector('#drill-pick-a');
    a.value = 'step';
    a.dispatchEvent(new Event('change', { bubbles: true }));
    const b = document.querySelector('#drill-pick-b');
    b.value = 'rope-heard';
    b.dispatchEvent(new Event('change', { bubbles: true }));
  });
  assert.ok(await evaluate(() => document.querySelector('#drill-picker-info').textContent.includes('缺前置')),
    'picker flags missing cross prerequisite');
  await evaluate(() => document.querySelector('#drill-picker-go').click());
  await until(() => evaluate(() => !document.querySelector('#drill-desk').hidden &&
    document.querySelector('.drill-slot-locked')), 'locked drill opens');
  assert.ok(await evaluate(() => document.querySelector('.drill-slot-locked').textContent.includes('cross')),
    'step slot shows missing cross and remains non-connectable');
  assert.equal(await evaluate(() => document.querySelectorAll('#drill-slots .drill-slot').length), 2,
    'locked drill still presents only the two chosen replies');

  // Deep-link restore of the first drill (now with two finished runs). The
  // query busts the URL so CDP performs a real full-page reload, which exercises
  // the boot-time /#drill/<id> route rather than an in-page fragment change.
  await page.send('Page.navigate', { url: origin + '/?deep=1#' + firstDrillHash.slice(1) });
  await until(() => evaluate(() => !document.querySelector('#drill-desk').hidden &&
    document.querySelector('#drill-title').textContent.includes('两处回话独练')), 'drill restored from hash');
  await until(() => evaluate(() => document.querySelectorAll('#drill-review details').length === 2),
    'restored drill lists both runs');
  assert.ok(await evaluate(() => document.querySelector('#drill-review').textContent.includes('第 2 遍')),
    'restored drill keeps run 2 replay panel');
  assert.ok(await evaluate(() => document.querySelector('#drill-slots').textContent.includes('本遍已练')),
    'restored drill shows the latest run targets done');

  console.log('PracticeTurn Drill scenario PASS: pick two replies, snapshot context, locked prerequisites, isolated runs, separate review, deep-link restore');
} catch (error) {
  if (page) {
    console.error('DIAG', JSON.stringify(await page.evaluate(() => ({
      href: location.href,
      hash: location.hash,
      status: document.querySelector('#status')?.textContent ?? null,
      drillStatus: document.querySelector('#drill-status')?.textContent ?? null,
      drillHidden: document.querySelector('#drill-desk')?.hidden ?? null,
      deskHidden: document.querySelector('#desk')?.hidden ?? null,
      drillTitle: document.querySelector('#drill-title')?.textContent ?? null,
      sceneOptions: document.querySelectorAll('#scene option').length,
      drillPanels: document.querySelectorAll('#drill-review details').length,
    })).catch(() => null)));
    if (page.diagnostics.length) console.error('BROWSER DIAGNOSTICS:\n' + page.diagnostics.join('\n'));
    console.error(await page.evaluate(() => document.body.innerText).catch(() => ''));
  }
  if (serverLog) console.error(serverLog);
  throw error;
} finally {
  page?.close();
  if (browser) { browser.kill(); await closed; }
  server.kill();
  await serverClosed;
  await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
}
