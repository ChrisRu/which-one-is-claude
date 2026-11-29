import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const bravePath = process.env.BRAVE_BIN ?? (process.platform === 'darwin'
  ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
  : 'brave-browser');
const target = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? join(root, 'dist', 'index.html');
const location = target.startsWith('https://') ? target : pathToFileURL(resolve(target)).href;
const isFixture = target.includes('fixture');
const checkMigration = process.argv.includes('--migration');
const profile = await mkdtemp(join(tmpdir(), 'which-claude-brave-'));
const browser = spawn(bravePath, [
  '--headless', '--remote-debugging-port=0', '--disable-background-networking',
  '--disable-component-update', '--disable-default-apps', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--disable-sync',
  '--user-data-dir=' + profile, '--window-size=1520,1080', 'about:blank',
], {stdio: 'ignore'});
let ws;
let outer;
const pending = new Map();
const contexts = new Map();
const errors = [];
let requestId = 0;

async function until(fn, timeout = 9000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await fn();
    if (value) return value;
    await delay(70);
  }
  throw new Error('Timed out waiting for browser state.');
}

function request(method, params = {}, sessionId = outer) {
  const id = ++requestId;
  const result = new Promise((fulfill, reject) => pending.set(id, {fulfill, reject}));
  ws.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}));
  return result;
}

function onMessage(event) {
  const message = JSON.parse(event.data);
  const {id, method, params, sessionId} = message;
  if (id) {
    const callback = pending.get(id);
    pending.delete(id);
    if (message.error) callback?.reject(new Error(message.error.message));
    else callback?.fulfill(message.result);
  } else if (method === 'Runtime.executionContextCreated' && params.context.auxData?.isDefault) {
    contexts.set(params.context.auxData.frameId, {id: params.context.id, sessionId});
  } else if (method === 'Runtime.executionContextDestroyed') {
    for (const [frame, ctx] of contexts) {
      if (ctx.id === params.executionContextId && ctx.sessionId === sessionId) contexts.delete(frame);
    }
  } else if (method === 'Runtime.executionContextsCleared') {
    for (const [frame, ctx] of contexts) if (ctx.sessionId === sessionId) contexts.delete(frame);
  } else if (method === 'Runtime.exceptionThrown') {
    errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
  } else if (method === 'Target.attachedToTarget' && params.sessionId !== outer) {
    request('Runtime.enable', {}, params.sessionId).catch(() => {});
  }
}

async function run(expression, context) {
  const result = await request(
    'Runtime.evaluate',
    {expression, awaitPromise: true, returnByValue: true, ...(context ? {contextId: context.id} : {})},
    context?.sessionId,
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  return result.result?.value;
}

function query(sel) {
  return 'document.querySelector(' + JSON.stringify(sel) + ')';
}

function deepQuery(sel) {
  return `(() => {
    const layers = [document];
    for (const layer of layers) {
      const match = layer.querySelector(${JSON.stringify(sel)});
      if (match) return match;
      for (const node of layer.querySelectorAll('*')) if (node.shadowRoot) layers.push(node.shadowRoot);
    }
    return null;
  })()`;
}

function deepButton(pattern) {
  return `(() => {
    const layers = [document];
    for (const layer of layers) {
      const buttons = [...layer.querySelectorAll('button')];
      const match = buttons.find(el => el.getClientRects().length &&
        (${pattern}).test((el.getAttribute('aria-label') || el.textContent).trim()));
      if (match) return match;
      for (const node of layer.querySelectorAll('*')) if (node.shadowRoot) layers.push(node.shadowRoot);
    }
    return null;
  })()`;
}

async function click(sel, context) {
  await run(query(sel) + '.click()', context);
}

async function exercise(index, frame) {
  const doClick = (sel) => click(sel, frame);
  const exists = (sel) => run('Boolean(' + query(sel) + ')', frame);
  const text = (sel) => run(query(sel) + '?.textContent.trim()', frame);
  const type = (sel, value) => run(`(() => {
    const input = ${query(sel)};
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event('input', {bubbles: true}));
  })()`, frame);

  if (index === 0) {
    const rows = '#tbl .row[data-act=select], #station-rows :is(.station-link,.station-name), #list .srow';
    assert(await run(`document.querySelectorAll(${JSON.stringify(rows)}).length > 1`, frame));
    await type('#q, #station-search, #search', 'Herring');
    assert.equal(await run(`document.querySelectorAll(${JSON.stringify(rows)}).length`, frame), 1);
    assert.match(await text(rows), /Herring Quay/i);
    const hasTripDialog = await exists('#new-trip');
    if (await exists('#newTripTop')) {
      await run(`[...document.querySelectorAll('#map .node')].find(node =>
        node.getAttribute('aria-label').startsWith('North Market')).dispatchEvent(new MouseEvent('click', {bubbles: true}))`, frame);
      assert.match(await run("document.querySelector('#map .node.sel').getAttribute('aria-label')", frame), /^North Market/);
      await doClick('#newTripTop');
      await type('#fFrom', 'NM');
      await type('#fTo', 'HQ');
      await type('#fN', '3');
      await doClick('#fSubmit');
      await run(`[...document.querySelectorAll('#queue .trip')].find(el =>
        /North Market.*Herring Quay/s.test(el.textContent) && /3 bikes/.test(el.textContent))
        .querySelector('[data-act=complete]').click()`, frame);
      assert.match(await text('#list .scount'), /5\s*\/\s*18/);
      return 'select a map pin, filter stations, and complete a rebalancing trip';
    }
    if (await exists('#schedule')) {
      await doClick('#schedule');
      await type('#bike-quantity', '3');
      await doClick('#submit-trip');
      await run(`[...document.querySelectorAll('.trip-row')].find(el =>
        el.querySelector('[data-complete]') && /North Market.*Herring Quay/s.test(el.textContent) &&
        /3 bikes/.test(el.textContent)).querySelector('[data-complete]').click()`, frame);
      assert.match(await text('#station-rows td:nth-child(2)'), /5\s*\/\s*18/);
      return 'filter stations, schedule and complete a rebalancing trip';
    } else if (hasTripDialog) {
      await doClick('#new-trip');
      await type('#trip-bikes', '3');
      await doClick('#trip-submit');
      await run(`[...document.querySelectorAll('article.trip')].find(el =>
        el.querySelector('[data-complete]') && /North Market.*Herring Quay/s.test(el.textContent) &&
        /3 bikes/.test(el.textContent)).querySelector('[data-complete]').click()`, frame);
    } else {
      for (const [sel, station] of [['#f-from','North Market'], ['#f-to','Herring Quay']]) {
        const stationValue = await run(`[...${query(sel)}.options].find(opt =>
          opt.textContent.includes(${JSON.stringify(station)})).value`, frame);
        await type(sel, stationValue);
      }
      await type('#f-n', '3');
      await doClick('#f-submit');
      await doClick('.trip.flash button[data-act=complete]');
    }
    if (hasTripDialog) assert.equal(await text('#station-rows td:nth-child(2)'), '5');
    else assert.match(await text(rows), /5\s*\/\s*18/);
    return 'filter stations, schedule and complete a rebalancing trip';
  }
  if (index === 1) {
    const radio = 'input[type=radio][name=fungus]';
    if (await exists(radio)) {
      for (let i = 0; i < 6; i++) {
        await doClick(radio);
        await doClick('form button[type=submit]');
        await doClick('form .primary[type=button]');
      }
      await doClick('#replay');
      assert(await exists(radio));
      return 'complete and replay quiz';
    }
    const choices = 'button[data-choice]:not(:disabled), #choices .choice:not([aria-disabled=true])';
    const next = '[data-act=next], #next:not(:disabled)';
    for (let i = 0; i < 6; i++) {
      await doClick(choices);
      await doClick(next);
    }
    assert(await run(`Boolean(${query('[data-act=replay], #replay')}?.getClientRects().length)`, frame));
    await doClick('[data-act=replay], #replay');
    assert(await exists(choices));
    return 'complete and replay quiz';
  }
  if (index === 2) {
    const moves = '#moves, #sMoves, #move-count';
    assert.equal(Number(await text(moves)), 0);
    await doClick('button.tile:not(.fixed,.endpoint,[aria-disabled=true])');
    assert.equal(Number(await text(moves)), 1);
    await doClick('#undo, #bUndo');
    assert.equal(Number(await text(moves)), 0);
    return 'rotate and undo tile';
  }
  if (index === 3) {
    const count = '#cart-count, #cartCount';
    assert.equal(await text(count), '0');
    await type('#search', 'Arclight');
    await doClick('button:is([data-add],[data-action=add]):not(:disabled)');
    assert.equal(await text(count), '1');
    await doClick('#cartBtn, #open-cart, #header-cart');
    await doClick('[data-rm], [data-remove], [data-action=remove]');
    assert.equal(await text(count), '0');
    return 'filter shop and add/remove item';
  }
  if (index === 4) {
    await doClick('button[data-show]:not(:disabled), button[data-time]:not(:disabled)');
    const chooseSeat = 'button[data-seat]:not(:disabled,[aria-disabled=true])';
    const seat = await run(query(chooseSeat) + '.dataset.seat', frame);
    await doClick(chooseSeat);
    const confirm = '#confirmBtn, [data-confirm], [data-action=confirm]';
    assert(await run(`Boolean(${query(':is(' + confirm + '):not(:disabled)')})`, frame));
    if (await exists('#fName')) {
      await type('#fName', 'Test Player');
      await type('#fEmail', 'player@example.test');
    }
    await doClick(confirm);
    assert(await exists('#doneBtn, [data-again], [data-action=again]'), 'Booking did not reach confirmation for seat ' + seat);
    return 'select and book a seat';
  }
  if (index === 5 && await exists('#plot-map')) {
    const count = () => run("document.querySelectorAll('.bed.empty').length", frame);
    const empty = await count();
    const month = await run(query('#month') + '.value', frame);
    await doClick('[data-action=crop][data-value=peas]');
    await doClick('.bed.empty');
    assert.equal(await count(), empty - 1);
    await doClick('#next');
    assert.notEqual(await run(query('#month') + '.value', frame), month);
    return 'plant a crop and switch months';
  }
  if (index === 5 && await exists('#month')) {
    const month = await run(query('#month') + '.value', frame);
    await doClick('button[data-crop=peas]');
    await doClick('button[data-bed="2"]');
    assert.match(await text('button[data-bed="2"]'), /peas/i);
    await doClick('#next');
    assert.notEqual(await run(query('#month') + '.value', frame), month);
    return 'plant a crop and switch months';
  }
  if (index === 5 && await exists('#months')) {
    const count = () => run("document.querySelectorAll('.cell.empty').length", frame);
    const empty = await count();
    await doClick('button[data-crop=peas]');
    await doClick('.cell.empty');
    assert.equal(await count(), empty - 1);
    const selectedMonth = '#months [aria-pressed=true]';
    const month = await text(selectedMonth);
    await doClick('button[data-act=next]');
    assert.notEqual(await text(selectedMonth), month);
    return 'plant a crop and switch months';
  }
  if (index === 6 && await exists('#add-show')) {
    await doClick('#add-show');
    await type('[name=title]', 'Deck Test');
    await type('[name=host]', 'Test Host');
    await type('[name=start]', '16:30');
    await type('[name=end]', '17:00');
    assert.match(await text('#form-error'), /overlap/i);
    await type('[name=start]', '22:00');
    await type('[name=end]', '23:00');
    await doClick('#save-show');
    assert.match(await text('#schedule-rows'), /Deck Test/);
    return 'detect schedule conflict and save new show';
  }
  if (index === 6 && await exists('#addBtn')) {
    await doClick('#addBtn');
    await type('#f-title', 'Deck Test');
    await type('#f-host', 'Test Host');
    await type('#f-start', '990');
    await type('#f-end', '1020');
    assert.match(await text('#slot'), /overlap/i);
    await type('#f-start', '1410');
    await type('#f-end', '1440');
    await doClick('#showForm button[type=submit]');
    assert.match(await text('#timeline'), /Deck Test/);
    return 'detect schedule conflict and save new show';
  }
  if (index === 6 && await exists('#new-show')) {
    await doClick('#new-show');
    await type('[name=title]', 'Deck Test');
    await type('[name=host]', 'Test Host');
    const genre = await run(`[...${query('[name=genre]')}.options].find(opt => opt.value).value`, frame);
    await type('[name=genre]', genre);
    await type('[name=start]', '16:35');
    await type('[name=end]', '16:45');
    await doClick('#save-show');
    assert.match(await text('#form-error'), /overlap/i);
    await type('[name=start]', '23:30');
    await type('[name=end]', '23:45');
    await doClick('#save-show');
    assert.match(await text('#show-list'), /Deck Test/);
    return 'detect schedule conflict and save new show';
  }
  if (index === 7 && await run('Boolean(' + deepQuery('#progress-label') + ')', frame)) {
    const progress = () => run(deepQuery('#progress-label') + '.textContent.trim()', frame);
    assert.match(await progress(), /^0\s*\//);
    await run(deepQuery('#step') + '.click()', frame);
    assert.match(await progress(), /^1\s*\//);
    await run(deepQuery('#reset') + '.click()', frame);
    assert.match(await progress(), /^0\s*\//);
    return 'step and reset grid simulation';
  }
  if (index === 7 && await run('Boolean(' + deepQuery('[data-ref=clockSub]') + ')', frame)) {
    const progress = () => run(deepQuery('[data-ref=clockSub]') + '.textContent.trim()', frame);
    assert.match(await progress(), /^Hour 0 /);
    await run(deepQuery('[data-ref=step]') + '.click()', frame);
    assert.match(await progress(), /^Hour 1 /);
    await run(deepQuery('[data-ref=reset]') + '.click()', frame);
    assert.match(await progress(), /^Hour 0 /);
    return 'step and reset grid simulation';
  }
  if (index === 7 && await run('Boolean(' + deepQuery('#log-note') + ')', frame)) {
    const log = () => run(deepQuery('#log-note') + '.textContent.trim()', frame);
    assert.match(await log(), /first hour preview/i);
    await run(deepQuery('#step') + '.click()', frame);
    assert.match(await log(), /1 hour dispatched/i);
    await run(deepQuery('#reset') + '.click()', frame);
    assert.match(await log(), /first hour preview/i);
    return 'step and reset grid simulation';
  }
  if (index === 8 && await run('Boolean(' + deepQuery('#plus') + ')', frame)) {
    const quote = () => run(deepQuery('#total-price') + '.textContent.trim()', frame);
    const initial = await quote();
    await run(deepQuery('#plus') + '.click()', frame);
    assert.notEqual(await quote(), initial);
    await run(deepQuery('.approve') + '.click()', frame);
    assert(await run(deepQuery('.approve') + '.disabled', frame));
    return 'adjust quantity and approve proof';
  }
  if (index === 8 && await run('Boolean(' + deepQuery('input#quantity') + ')', frame)) {
    const quote = () => run(deepQuery('#price') + '.textContent.trim()', frame);
    const initial = await quote();
    await run(`(() => {
      const qty = ${deepQuery('input#quantity')};
      qty.value = String(Number(qty.value) + 125);
      qty.dispatchEvent(new Event('input', {bubbles:true}));
    })()`, frame);
    assert.notEqual(await quote(), initial);
    await run(deepQuery('button#approve') + '.click()', frame);
    assert.match(await run(deepQuery('#status-text') + '.textContent', frame), /Approved/i);
    return 'adjust quantity and approve proof';
  }
  if (index === 8 && await run('Boolean(' + deepQuery('input[name=qty]') + ')', frame)) {
    const quote = () => run(deepQuery('#total') + '.textContent.trim()', frame);
    const initial = await quote();
    const revision = () => run(deepQuery('#ack') + '.parentElement.textContent.trim()', frame);
    const initialRevision = await revision();
    await run(`(() => {
      const qty = ${deepQuery('input[name=qty]')};
      qty.value = String(Number(qty.value) + 125);
      qty.dispatchEvent(new Event('input', {bubbles:true}));
    })()`, frame);
    assert.notEqual(await quote(), initial);
    await until(async () => (await revision()) !== initialRevision);
    await run(deepQuery('#ack') + '.click()', frame);
    await run(deepQuery('[data-act=approve]') + '.click()', frame);
    assert.match(await run(deepQuery('#approve') + '.textContent', frame), /Approved/i);
    return 'adjust quantity and approve proof';
  }
  if (index === 9 && await run('Boolean(' + deepQuery('#filterStatus,select#filter') + ')', frame)) {
    const count = () => run('parseInt(' + deepQuery('#reviewed') + '.textContent, 10)', frame);
    const initial = await count();
    await run(`(() => {
      const field = ${deepQuery('#filterStatus,select#filter')};
      field.value = 'pending';
      field.dispatchEvent(new Event('change', {bubbles:true}));
    })()`, frame);
    await run(deepQuery('#empty,#mark-empty') + '.click()', frame);
    assert.equal(await count(), initial + 1);
    return 'filter camera captures and mark one empty';
  }
  if (index === 9 && await run('Boolean(' + deepQuery('[data-action=fStatus]') + ')', frame)) {
    const count = () => run('Number(' + deepQuery('.pnum b') + '.textContent)', frame);
    const initial = await count();
    await run(deepQuery('[data-action=fStatus][data-v=pending]') + '.click()', frame);
    await run(deepQuery('[data-action=empty]') + '.click()', frame);
    assert.equal(await count(), initial - 1);
    return 'filter camera captures and mark one empty';
  }
  if (index === 10) {
    const endField = deepQuery('#fEnd, #end, #cue-end, input[name=end]');
    const textField = deepQuery('#fText, #cue-text, textarea#caption, textarea[name=text]');
    const setField = (field, value) => run(`(() => {
      const input = ${field};
      input.value = ${JSON.stringify(value)};
      input.dispatchEvent(new Event('input', {bubbles:true}));
      input.dispatchEvent(new Event('change', {bubbles:true}));
    })()`, frame);
    const initialEnd = await run(endField + '.value', frame);
    const saveCue = deepButton(/save(\s+cue|\s+caption)?\b/i);
    await setField(endField, initialEnd.replace(/07(?=\D|$)/, '12').replace(/^7(?=\D|$)/, '12'));
    await run(saveCue + '.click()', frame);
    const errors = deepQuery('#edErr, #error, #cue-error, #cue-form #feedback, [role=alert]');
    assert.match(await run(errors + '.textContent', frame), /overlap|clash|intersect/i);
    await setField(endField, initialEnd);
    await setField(textField, 'The harbor is open again.');
    await run(saveCue + '.click()', frame);
    await run(deepButton(/export|webvtt/i) + '.click()', frame);
    const exportOutput = deepQuery('#vtt, textarea[aria-label*="WebVTT" i], pre[aria-label*="WebVTT" i]');
    assert.match(await run(`(() => { const el=${exportOutput}; return el.value || el.textContent; })()`, frame), /The harbor is open again\./);
    return 'detect cue overlap, edit a caption, and verify WebVTT export';
  }
  if (index === 11) {
    const moves = () => run('parseInt(' + deepQuery('#moves, #moves-count, #move-count, [data-moves], output[aria-label="Move count" i]') + '.textContent, 10)', frame);
    const up = '[data-dir=up], [data-direction=up], [aria-label="Move up" i]';
    const push = () => run(deepQuery(up) + '.click()', frame);
    assert.equal(await moves(), 0);
    await push();
    assert.equal(await moves(), 1);
    await run(deepButton(/^undo\b/i) + '.click()', frame);
    assert.equal(await moves(), 0);
    for (let turn = 0; turn < 3; turn++) await push();
    assert.equal(await moves(), 3);
    const next = deepButton(/next\b/i);
    assert(await run('Boolean(' + next + ')', frame));
    await run(next + '.click()', frame);
    assert.equal(await moves(), 0);
    return 'push a wagon, undo, complete a board, and advance';
  }
}

async function previewContexts(previous = []) {
  return until(async () => {
    try {
      const {root} = await request('DOM.getDocument', {depth: 2});
      const lookup = await request('DOM.querySelectorAll', {nodeId: root.nodeId, selector: 'iframe'});
      const children = await Promise.all(lookup.nodeIds.map(nodeId => request('DOM.describeNode', {nodeId})));
      const previewFrames = children.map(({node}) => node.frameId);
      if (previewFrames.length !== 2 || previewFrames.some(id => !contexts.has(id))) return;
      const previewContexts = previewFrames.map(id => contexts.get(id));
      if (previewContexts.some((context, index) =>
        context.id === previous[index]?.id && context.sessionId === previous[index]?.sessionId)) return;
      const ready = await Promise.all(previewContexts.map(context =>
        run("location.href === 'about:srcdoc' && document.readyState === 'complete'", context)));
      if (ready.every(Boolean)) return previewContexts;
    } catch {}
  });
}

const inspect = String.raw`(() => {
  const layers = [document];
  for (const layer of layers) {
    for (const node of layer.querySelectorAll('*')) if (node.shadowRoot) layers.push(node.shadowRoot);
  }
  const text = layers.map(layer => layer === document ? document.body.innerText :
    [...layer.children].map(el => el.innerText).join(' ')).join(' ');
  const controls = layers.flatMap(layer => [...layer.querySelectorAll(
    'button, input, select, textarea, [role=button], [role=option], [tabindex="0"]')])
    .filter(el => el.getClientRects().length && !el.disabled);
  return {
    title: document.title, width: innerWidth, height: innerHeight, length: text.trim().length,
    customHosts: [...document.querySelectorAll('*')].filter(element =>
      element.localName.includes('-') && Boolean(customElements.get(element.localName))).length,
    count: controls.length, hasCredit: /(?:built|generated|created) by (?:Claude|Codex|OpenAI|Anthropic)|\b(?:GPT[- ]6\.2|Opus 5\.5)\b/i.test(text),
    labels: controls.slice(0, 45).map(el => (el.getAttribute('aria-label') || el.innerText || el.id || el.name || el.placeholder || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 75)),
  };
})()`;

try {
  const port = await until(async () => {
    try { return Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); }
    catch { return false; }
  });
  const response = await fetch('http://127.0.0.1:' + port + '/json/version');
  const version = await response.json();
  ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((fulfill, reject) => {
    ws.addEventListener('open', fulfill, {once: true});
    ws.addEventListener('error', reject, {once: true});
  });
  ws.addEventListener('message', onMessage);
  const {targetId} = await request('Target.createTarget', {url: 'about:blank'});
  const attached = await request('Target.attachToTarget', {targetId, flatten: true});
  outer = attached.sessionId;
  await request('Target.setAutoAttach', {autoAttach: true, waitForDebuggerOnStart: false, flatten: true});
  await request('Runtime.enable');
  await request('Page.enable');
  await request('DOM.enable');
  const desktop = {width:1520,height:1080,deviceScaleFactor:1,mobile:false};
  await request('Emulation.setDeviceMetricsOverride', desktop);
  await request('Page.navigate', {url: location});
  const totalRounds = await until(() => run("typeof rounds !== 'undefined' && rounds.length"));
  const roundLabel = (index) => 'Round ' + index + ' / ' + totalRounds;
  const tierCount = await run('new Set(rounds.map(round => round.tier)).size');
  const waitForRound = (index) => until(() => run(query('#counter') + '?.textContent === ' + JSON.stringify(roundLabel(index))));
  await waitForRound(1);

  assert.equal(await run("getComputedStyle(document.querySelector('button')).borderRadius"), '0px');
  assert.equal(await run("document.querySelector('#feedback').hidden"), true);
  assert.equal(await run("Boolean(document.querySelector('#confidence'))"), false);
  assert.equal(await run("document.querySelector('#results details')"), null);
  assert.deepEqual(await run("[...document.querySelectorAll('#site-credit a')].map(link => link.href)"),
    ['https://github.com/ChrisRu', 'https://github.com/ChrisRu/which-one-is-claude']);
  assert.equal(await run("document.querySelector('h1').textContent"), 'Which one is Claude?');
  assert.equal(await run("document.title"), 'Which one is Claude?');
  assert(await run("document.querySelector('#shared-brief').compareDocumentPosition(document.querySelector('#choices')) & Node.DOCUMENT_POSITION_FOLLOWING"));
  assert(await run("document.querySelector('#preview-grid').getBoundingClientRect().bottom < document.querySelector('#pick-a').getBoundingClientRect().top"));
  assert(await run(`(() => {
    const bounds = document.querySelector('#choices').getBoundingClientRect();
    const first = document.querySelector('#pick-a').getBoundingClientRect();
    const last = document.querySelector('#pick-b').getBoundingClientRect();
    return Math.abs((bounds.left + bounds.right) - (first.left + last.right)) < 1;
  })()`));
  assert.equal(await run("document.querySelector('#preview-a .expand').textContent.trim()"), '');
  assert.equal(await run("document.querySelector('#preview-a .expand').getAttribute('aria-label')"), 'Expand preview A');
  await click('#preview-a .expand');
  assert.equal(await run("document.querySelector('#preview-a .expand').getAttribute('aria-label')"), 'Close preview');
  assert.equal(await run("document.querySelector('#preview-a .close-icon').getClientRects().length"), 1);
  assert.equal(await run("document.querySelector('#preview-a .expand-icon').getClientRects().length"), 0);
  await click('#preview-a .expand');

  if (isFixture) {
    const [frame] = await previewContexts();
    assert.equal(await run("document.querySelector('output').textContent", frame), '0');
    await click('form button', frame);
    assert.equal(await run("document.querySelector('output').textContent", frame), '1');
    await click('#preview-a .expand');
    assert.equal(await run("document.querySelector('#preview-a').classList.contains('is-expanded')"), true);
    await click('#preview-a .expand');
    assert.equal(await run("document.querySelector('output').textContent", frame), '1');
    await request('Emulation.setDeviceMetricsOverride', {width:390,height:844,deviceScaleFactor:1,mobile:true});
    await until(() => run("innerWidth === 390 && document.querySelector('#preview-b').getBoundingClientRect().y > document.querySelector('#preview-a').getBoundingClientRect().y"));
    await until(() => run("innerWidth === 440", frame));
    await request('Emulation.setDeviceMetricsOverride', desktop);
    await until(() => run("innerWidth === 1000", frame));
  }

  if (checkMigration) {
    assert.equal(totalRounds, 12);
    await run(`localStorage.setItem(storageKey, JSON.stringify({
      flips: Array(10).fill(1), picks: Array(10).fill(0), showingAnswer: false
    }))`);
    await request('Page.reload');
    await waitForRound(11);
    assert.equal(await run('state.flips.length'), 12);
    assert.equal(await run('state.flips.slice(0, 10).join("")'), '1111111111');
    assert.equal(await run('state.picks.join("")'), '0000000000');
    await run('localStorage.removeItem(storageKey)');
    await request('Page.reload');
    await waitForRound(1);
  }

  const firstUnavailable = await run('rounds.findIndex(round => round.pages.length === 0)');
  const readyRounds = firstUnavailable === -1 ? totalRounds : firstUnavailable;
  let expectedScore = 0;
  const report = [];
  let lastPreviews = [];
  const centeredNext = `(() => {
    const bounds = document.querySelector('.round-controls').getBoundingClientRect();
    const button = document.querySelector('#commit').getBoundingClientRect();
    return button.width > 0 && Math.abs((bounds.left + bounds.right) - (button.left + button.right)) < 1;
  })()`;
  for (let index = 0; index < readyRounds; index++) {
    assert.equal(await run(query('#counter') + '.textContent'), roundLabel(index + 1));
    assert.equal(await run(query('#label-a') + '.textContent'), 'A');
    assert.equal(await run(query('#label-b') + '.textContent'), 'B');
    assert.equal(await run("document.querySelectorAll('.preview.is-answer').length"), 0);
    assert.equal(await run(query('#shared-brief') + '.open'), false);
    assert.equal(await run(query('#brief-copy') + '.textContent'), await run('rounds[' + index + '].brief'));
    const frames = await previewContexts(lastPreviews);
    lastPreviews = frames;
    const facts = await Promise.all(frames.map(frame => run(inspect, frame)));
    for (let side = 0; side < facts.length; side++) {
      const fact = facts[side];
      assert.equal(fact.width, 1000);
      assert.equal(fact.height, 760);
      assert.equal(fact.hasCredit, false);
      if (fact.title === 'Fixture') assert(fact.count >= 1);
      else {
        assert(fact.count >= 5, JSON.stringify(fact));
        assert(fact.length >= 120, JSON.stringify(fact));
        if (index >= 7) assert(fact.customHosts > 0, JSON.stringify(fact));
        try {
          fact.exercised = await exercise(index, frames[side]);
          assert(fact.exercised, 'No functional check for this preview.');
        } catch (error) {
          throw new Error('Round ' + (index + 1) + ' preview ' + (side + 1) + ': ' + error.message, {cause: error});
        }
      }
    }
    report.push({round: index + 1, name: await run(query('#brief-title') + '.textContent'), previews: facts});
    const pick = index === 0 ? 0 : Number(await run('state.flips[' + index + '] ^ ' + (index % 2)));
    const right = await run('state.flips[' + index + '] === ' + pick);
    expectedScore += Number(right);
    if (index === 0) {
      await click('#shared-brief summary');
      assert.equal(await run(query('#shared-brief') + '.open'), true);
    }
    const previewTop = await run("document.querySelector('.preview-grid').getBoundingClientRect().top");
    if (index === 0) {
      await run("document.body.dispatchEvent(new KeyboardEvent('keydown', {bubbles:true,key:'a'}))");
    } else await click(pick ? '#pick-b' : '#pick-a');
    assert.equal(await run(query('#feedback') + '.hidden'), false);
    assert.equal(await run(query('#choices') + '.hidden'), true);
    assert.equal(await run(query('#verdict') + '.textContent'), right ? "You're absolutely right!" : 'Unlucky');
    const selectedSide = pick === 0 ? 'A' : 'B';
    assert.equal(await run(query('#identity') + '.textContent'),
      right ? 'Claude built ' + selectedSide + '.' : 'Codex built ' + selectedSide + ', not Claude.');
    assert.equal(await run(query('#identity-model') + '.textContent'),
      right ? 'Claude Opus 5.5 (medium)' : 'GPT-6.2 Sol (high)');
    assert.equal(await run('getComputedStyle(' + query('#verdict') + ').backgroundColor'),
      right ? 'rgb(18, 105, 54)' : 'rgb(160, 31, 37)');
    assert.equal(await run("getComputedStyle(document.querySelector('#verdict')).animationName"), right ? 'stamp-correct' : 'stamp-wrong');
    assert(await run(centeredNext));
    assert(Math.abs((await run("document.querySelector('.preview-grid').getBoundingClientRect().top")) - previewTop) < 1);
    assert.equal(await run("document.querySelector('.preview.is-answer').id"),
      await run("state.flips[" + index + "] === 0 ? 'preview-a' : 'preview-b'"));
    assert.equal(await run("getComputedStyle(document.querySelector('.preview.is-answer .preview-bar'), '::after').animationName"), 'draw-answer');
    assert(await run('parseFloat(getComputedStyle(' + query('#verdict') + ').fontSize) >= 30'));
    assert.match(await run(query('#label-a') + '.textContent'), /Claude Code|Codex/);
    assert.equal(await run(query('#shared-brief') + '.open'), index === 0);
    if (index === 1) {
      await request('Page.reload');
      await waitForRound(2);
      assert.equal(await run(query('#feedback') + '.hidden'), false);
      assert.equal(await run(query('#verdict') + '.textContent'), right ? "You're absolutely right!" : 'Unlucky');
      await click('#shared-brief summary');
      assert.equal(await run(query('#shared-brief') + '.open'), true);
    }
    assert.equal(await run(query('#results') + '.hidden'), true);
    const wipePlayed = await run(`(() => {
      document.querySelector('#commit').click();
      return document.querySelector('#preview-cover').getAnimations().length;
    })()`);
    assert.equal(wipePlayed, index + 1 < readyRounds ? 1 : 0);
    if (index === 3) {
      const flips = await run('JSON.stringify(state.flips)');
      await request('Page.reload');
      await waitForRound(5);
      assert.equal(await run('JSON.stringify(state.flips)'), flips);
    }
  }
  if (firstUnavailable !== -1) {
    assert.equal(await run(query('#waiting') + '.hidden'), false);
    assert.equal(await run(query('#results') + '.hidden'), true);
    assert.equal(await run('state.picks.length'), readyRounds);
    assert.deepEqual(errors, []);
    console.log('Brave verified all ' + readyRounds + ' available rounds and the spoiler-free preview stop.');
  } else {
  assert.equal(await run(query('#score') + '.textContent'), expectedScore + ' / ' + totalRounds);
  assert.equal(await run(query('#categories-heading') + '.textContent'), 'Categories');
  assert.equal(await run("document.querySelectorAll('#results details').length"), 0);
  assert.doesNotMatch(await run(query('#results') + '.textContent'), /answer key|chance baseline|Opus|Sol/i);
  assert(await run("document.querySelector('#site-credit').getClientRects().length === 1"));
  assert.equal(await run(query('#breakdown') + '.children.length'), tierCount);
  const resultLines = new Set();
  for (const score of [0, Math.floor(totalRounds / 2), totalRounds]) {
    await run(`(() => {
      state.picks = state.flips.map((side, index) => index < ${score} ? side : 1 - side);
      scorePage(false);
    })()`);
    resultLines.add(await run(query('#result-line') + '.textContent'));
  }
  assert.equal(resultLines.size, 3);
  assert.equal(await run(query('#counter') + '.textContent'), 'Results');
  await click('#restart');
  assert.equal(await run(query('#counter') + '.textContent'), roundLabel(1));
  await request('Emulation.setDeviceMetricsOverride', {width:1366,height:690,deviceScaleFactor:1,mobile:false});
  const fitsLaptop = "innerHeight === 690 && document.documentElement.scrollHeight <= innerHeight";
  await until(() => run(fitsLaptop));
  await click('#shared-brief summary');
  await until(() => run(fitsLaptop), 1200).catch(async () => {
    const layout = await run(`({
      viewport: innerHeight, document: document.documentElement.scrollHeight,
      shell: document.querySelector('.shell').offsetHeight,
      gallery: document.querySelector('#preview-grid').offsetHeight,
      stage: document.querySelector('.stage').offsetHeight,
      brief: document.querySelector('#shared-brief').offsetHeight,
      chrome: document.querySelector('#preview-grid').style.getPropertyValue('--chrome-height'),
    })`);
    assert.fail('Open brief did not fit on the laptop viewport: ' + JSON.stringify(layout));
  });
  await click('#pick-a');
  assert(await run(centeredNext));
  assert(await run(fitsLaptop));
  assert(await run("document.querySelector('#site-credit').getBoundingClientRect().bottom <= innerHeight"));
  await click('#restart');
  await request('Emulation.setDeviceMetricsOverride', {width:390,height:844,deviceScaleFactor:1,mobile:true});
  await request('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await until(() => run("innerWidth === 390 && matchMedia('(prefers-reduced-motion: reduce)').matches"));
  await click('#pick-a');
  assert(await run(centeredNext));
  assert.equal(await run("getComputedStyle(document.querySelector('#verdict')).animationName"), 'none');
  assert.equal(await run("getComputedStyle(document.querySelector('.preview.is-answer .preview-bar'), '::after').animationName"), 'none');
  assert(await run("document.documentElement.scrollWidth === innerWidth"));
  await click('#commit');
  assert.equal(await run("document.querySelector('#preview-cover').getAnimations().length"), 0);
  await waitForRound(2);
  assert.deepEqual(errors, []);
  if (!isFixture) {
    const reportDir = join(root, '.generation');
    await mkdir(reportDir, {recursive: true});
    await writeFile(join(reportDir, 'browser-report.json'), JSON.stringify(report, null, 2));
  }
  console.log('Brave verified all ' + totalRounds + ' rounds, ' + totalRounds * 2 + ' previews, anonymous A/B labels, feedback, and results.');
  }
} finally {
  ws?.close();
  browser.kill();
  await Promise.race([new Promise(fulfill => browser.once('exit', fulfill)), delay(2000)]);
  await rm(profile, {recursive: true, force: true, maxRetries: 5});
}
