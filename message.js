/** メッセージ表示。既存の模型時計・掲示板・遅延情報・着発命令の契約を利用する。 */
import { calculateTick, validateSettings, createTickClock, SETTINGS_PATH } from './tick.js';
import { formatBoardTick, BOARD_PATH } from './board.js';
import { validateRecord, formatDeparture, DS_PATH } from './ds-info.js';
import { createOrderCatalog, createOrderEngine } from './order.js';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' ? value.trim()
  : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
const envelope = (kind, data) => ({ version: 'ver1.0', kind, data });
const part = (value, red = false, color) => Object.freeze({ text: value, red, ...(color ? { color } : {}) });
export const MESSAGE_DISPLAY_MS = 10000;
export const MESSAGE_MIN_DISPLAY_MS = 3000;
const ROW_LABELS = Object.freeze({ board:'掲示板', down:'下り案内', up:'上り案内' });
const partsText = parts => parts.map(p => p.text).join('');
function unwrap(json, kind, array = false) {
  if (json?.version !== 'ver1.0' || json.kind !== kind ||
      !(array ? Array.isArray(json.data) : object(json.data))) {
    throw new TypeError(`${kind}: ver1.0形式のdataが必要です。`);
  }
  return json.data;
}
function freezeTree(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freezeTree); Object.freeze(value);
  }
  return value;
}
export function createMessageCatalog({ stations, trainsDown, trainsUp, colors = envelope('colors', {}) }) {
  const list = unwrap(stations, 'stations', true), ids = new Set();
  for (const station of list) {
    if (!object(station) || typeof station.id !== 'string' || !station.id.trim() ||
        typeof station.name !== 'string' || ids.has(station.id))
      throw new TypeError('駅マスターのID・駅名が不正、または重複しています。');
    ids.add(station.id);
  }
  const trains = { down: unwrap(trainsDown, 'trains'), up: unwrap(trainsUp, 'trains') };
  for (const [direction, byId] of Object.entries(trains)) {
    for (const [id, train] of Object.entries(byId)) {
      if (!object(train) || !Array.isArray(train.timetable)) throw new TypeError(`${direction}/${id}: 時刻表が不正です。`);
      for (const stop of train.timetable) {
        if (!object(stop) || !ids.has(stop.stationId)) throw new TypeError(`${direction}/${id}: 未知の駅です。`);
      }
    }
  }
  const typeColors = unwrap(colors, 'colors');
  for (const [name, color] of Object.entries(typeColors)) {
    if (!name.trim() || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color))
      throw new TypeError('種別色は空でない種別名と#RRGGBB形式で指定してください。');
  }
  return freezeTree(structuredClone({ stations: list, trains, colors: typeColors }));
}
async function readJSON(url, fetcher) {
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}
export async function loadMessageCatalog({ stationURL = './stations.json',
  downURL = './trains_down.json', upURL = './trains_up.json', colorURL = './color.json', fetcher = globalThis.fetch } = {}) {
  const [stations, trainsDown, trainsUp, colors] = await Promise.all(
    [stationURL, downURL, upURL, colorURL].map(url => readJSON(url, fetcher)));
  return createMessageCatalog({ stations, trainsDown, trainsUp, colors });
}

/** 本文はHTMLではなく色付きテキスト断片として返す。 */
export function formatGuidance(catalog, command) {
  if (!['approach', 'departure'].includes(command?.type)) return null;
  const train = catalog.trains[command.direction]?.[command.trainId];
  if (!train) throw new Error(`列車が見つかりません: ${command.direction}/${command.trainId}`);
  const index = command.stopIndex, stop = train.timetable[index];
  if (!Number.isInteger(index) || !stop || stop.stationId !== command.stationId)
    throw new Error('命令の駅と時刻表位置が一致しません。');
  // order.jsと同じ終着・始発規則。外部から直接渡した命令にも適用する。
  if (index === train.timetable.length - 1 || (command.type === 'approach' && index === 0) ||
      (command.type === 'departure' && stop.isPass === true)) return null;
  if (!Number.isSafeInteger(stop.depTick) || stop.depTick < 0 || stop.depTick > 108000) return null;
  const name = text(train.trainName), no = text(train.trainNo);
  const service = name ? name + (no ? ` ${no}号` : '') : text(train.trainType);
  const departure = formatDeparture(stop.depTick).slice(0, 5);
  const track = text(stop.trackNum) || '番線未定';
  const type = text(train.trainType);
  const color = !name && Object.hasOwn(catalog.colors ?? {}, type) ? catalog.colors[type] : undefined;
  const details = [part(`${departure}発 ${text(train.trainNumber) || command.trainId}列車 `),
    ...(service ? [part(service, false, color), part(' ')] : []),
    part(`${text(train.destination) || '行先未定'}${text(train.destination) ? '行' : ''}`)];
  if (command.type === 'approach') {
    return Object.freeze([part(`まもなく、${track}に `), ...details, part(' '),
      part(stop.isPass === true ? '電車が通過します。' : '電車がまいります。', true),
      ...(stop.isPassingWait === true ? [part('この列車は、当駅で待ち合わせをいたします。')] : [])]);
  }
  return Object.freeze([part(`${track}から、`),
    ...(stop.isfirst === true ? [part('当駅始発', true), part(' ')] : []),
    ...details, part(' が発車いたします。')]);
}

/** 書込APIを持たない共通接続。時計・メッセージが同じFirebase Appを共有する。 */
export async function connectMessageFirebase({ firebaseConfig, emulator = null } = {}) {
  if (!firebaseConfig?.databaseURL) throw new TypeError('firebaseConfig.databaseURLが必要です。');
  const [appSDK, sdk] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-database.js')
  ]);
  const app = appSDK.initializeApp(firebaseConfig, `message-${globalThis.crypto.randomUUID()}`);
  try {
    const db = sdk.getDatabase(app);
    if (emulator) sdk.connectDatabaseEmulator(db, emulator.host, emulator.port);
    const watch = (path, next, error) => sdk.onValue(sdk.ref(db, path), snapshot => next(snapshot.val()), error);
    return Object.freeze({
      watchSettings: (next, error) => watch(SETTINGS_PATH, next, error),
      watchOffset: (next, error) => watch('.info/serverTimeOffset', next, error),
      watchConnected: (next, error) => watch('.info/connected', v => next(v === true), error),
      watchEnabled: (next, error) => watch(`${BOARD_PATH}/enabled`, next, error),
      watchPosts: (next, error) => watch(`${BOARD_PATH}/posts`, next, error),
      watchInfo: (next, error) => watch(DS_PATH, next, error),
      close: () => appSDK.deleteApp(app)
    });
  } catch (error) { await appSDK.deleteApp(app); throw error; }
}
export function connectDevelopmentMessageFirebase() {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(globalThis.location?.hostname))
    throw new Error('開発用HTMLはlocalhostで開いてください。');
  return connectMessageFirebase({ firebaseConfig: { projectId: 'demo-p-system',
    databaseURL: 'https://demo-p-system-default-rtdb.firebaseio.com' }, emulator: { host: '127.0.0.1', port: 9000 } });
}

/** 受信処理。時刻は受信時に確定し、表示待ち時間で変化させない。 */
export function createMessageSystem({ connection, catalog, order, stationKey = '', now = Date.now,
  onMessage = () => {}, onStationChange = () => {}, onError = console.error } = {}) {
  let disposed = false, settings = null, offset = null, enabled;
  let previousPosts = null, previousInfo = null, sequence = 0;
  const stops = [], pendingInfo = [];
  const validStation = key => key === '' || catalog.stations.some(s => s.id === key);
  if (!validStation(stationKey)) throw new Error('駅キーが駅マスターにありません。');
  const fail = error => { if (!disposed) onError(error); };
  const safe = callback => value => {
    if (disposed) return;
    try { callback(value); } catch (error) { fail(error); }
  };
  function emit(row, parts, metadata = {}) {
    if (disposed) return;
    onMessage(Object.freeze({ id: ++sequence, row, parts: Object.freeze(parts), text: partsText(parts),
      stationKey, ...metadata }));
  }
  const business = value => emit('board', [part(value)], { kind: 'business' });
  function flushInfo() {
    if (!settings || offset === null) return;
    while (pendingInfo.length) {
      const item = pendingInfo.shift();
      const tick = calculateTick(item.settings ?? settings, item.receivedAt + (item.offset ?? offset)).currentTick;
      const train = catalog.trains[item.direction]?.[item.trainId];
      const number = text(train?.trainNumber) || item.trainId.replace(/^tr_/, '');
      const minutes = Number((item.record.delayTicks / 60).toFixed(6));
      const status = item.record.suspended === 1 ? '運休' : `遅れ ${minutes}分`;
      emit('board', [part(`${formatBoardTick(tick)} ${item.direction === 'up' ? '上り' : '下り'} ${number}列車 ${status}`)],
        { kind: 'info', tick, direction: item.direction, trainId: item.trainId });
    }
  }
  function setStationKey(key) {
    if (disposed) throw new Error('メッセージシステムは終了済みです。');
    if (!validStation(key)) throw new Error('駅キーが駅マスターにありません。');
    if (key === stationKey) return;
    stationKey = key;
    onStationChange(key);
    business(`駅が設定されました。${catalog.stations.find(s => s.id === key)?.name || '未選択'}`);
  }
  try {
    stops.push(connection.watchSettings(safe(value => {
      if (value === null && settings === null) return;
      const next = validateSettings(value);
      if (next.speed === settings?.speed && next.anchorRealTime === settings?.anchorRealTime) return;
      settings = next;
      business(`tickが設定されました。anchorRealTime:${next.anchorRealTime}, speed:${next.speed}`);
      flushInfo();
    }), fail));
    stops.push(connection.watchOffset(safe(value => {
      if (!Number.isFinite(value)) throw new TypeError('時刻補正値が不正です。');
      offset = value; flushInfo();
    }), fail));
    stops.push(connection.watchEnabled(safe(value => {
      if (value !== null && typeof value !== 'boolean') throw new TypeError('掲示板運用設定が不正です。');
      const next = value === true;
      if (next !== enabled) { enabled = next; business(`掲示板運用が${next ? '開始' : '停止'}されました。`); }
    }), fail));
    stops.push(connection.watchPosts(safe(value => {
      if (value !== null && !object(value)) throw new TypeError('掲示板投稿の形式が不正です。');
      const posts = Object.entries(value ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      // 全件検証後に基準を更新。不正なスナップショットで既読状態を壊さない。
      for (const [, post] of posts) {
        if (!object(post) || typeof post.text !== 'string' || typeof post.stationKey !== 'string')
          throw new TypeError('掲示板投稿の形式が不正です。');
        formatBoardTick(post.tick);
      }
      const previous = previousPosts;
      previousPosts = new Set(posts.map(([id]) => id));
      if (previous === null) return; // 接続前の保存済み投稿を再放送しない。
      for (const [id, post] of posts) if (!previous.has(id)) {
        const stationName = catalog.stations.find(station => station.id === post.stationKey)?.name ?? post.stationKey;
        emit('board', [part(`${formatBoardTick(post.tick)} ＜${stationName}＞ ${post.text}`)],
          { kind: 'post', tick: post.tick, postId: id });
      }
    }), fail));
    stops.push(connection.watchInfo(safe(value => {
      if (value !== null && !object(value)) throw new TypeError('遅延・運休情報の形式が不正です。');
      const next = new Map(), changes = [];
      for (const [direction, trains] of Object.entries(value ?? {})) {
        if (!['down', 'up'].includes(direction) || !object(trains)) throw new TypeError('上下方向が不正です。');
        for (const [trainId, raw] of Object.entries(trains)) {
          const record = validateRecord(raw), key = `${direction}/${trainId}`;
          const fingerprint = JSON.stringify(record);
          next.set(key, fingerprint);
          if (previousInfo !== null && previousInfo.get(key) !== fingerprint)
            changes.push({ direction, trainId, record, receivedAt: now(), settings, offset });
        }
      }
      previousInfo = next;
      pendingInfo.push(...changes); flushInfo();
    }), fail));
    stops.push(order.subscribe(safe(command => {
      if (!stationKey || command.stationId !== stationKey) return;
      const parts = formatGuidance(catalog, command);
      if (parts) emit(command.direction, parts, { kind: command.type, direction: command.direction,
        trainId: command.trainId, eventId: command.eventId });
    })));
    if (stationKey) {
      onStationChange(stationKey);
      business(`駅が設定されました。${catalog.stations.find(s => s.id === stationKey).name}`);
    }
  } catch (error) { disposed = true; stops.forEach(stop => stop()); throw error; }
  return Object.freeze({ setStationKey, getStationKey: () => stationKey,
    dispose() { if (disposed) return; disposed = true; pendingInfo.length = 0; stops.forEach(stop => stop()); } });
}

const CSS = `
.ps-message { position:relative; width:100%; min-height:327px; font-family:Arial,'Noto Sans JP',sans-serif; }
.ps-message * { box-sizing:border-box; }
.ps-message .station { position:absolute; top:48px; right:20.6%; width:68px; height:29px;
  padding:2px 5px; border:0; border-radius:18px; background:#dbc9ff; color:#111; font-size:12px; cursor:pointer; }
.ps-message .station:focus { font-size:14px; width:220px; max-width:90%; z-index:2; }
.ps-message .window { position:absolute; top:261px; left:3.087%; right:3.087%; height:66px;
  display:grid; grid-template-columns:82px minmax(0,1fr) 54px; border:3px solid #333; border-radius:11px;
  background:#000; overflow:hidden; }
.ps-message .labels { display:grid; grid-template-rows:repeat(3,20px); background:#333; color:white;
  padding-left:5px; font-size:18px; line-height:20px; white-space:nowrap; }
.ps-message .lines { min-width:0; display:grid; grid-template-rows:repeat(3,20px); }
.ps-message .line { min-width:0; overflow:hidden; color:#ffad32; font-size:18px; line-height:20px; }
.ps-message .ticker { display:inline-block; white-space:pre; padding-left:7px; text-shadow:0 0 2px #ff8b2633; }
.ps-message .red { color:#ff5146; }
.ps-message .dark-type { text-shadow:0 0 1px #fff, 0 0 2px #fff; }
.ps-message .history-button { align-self:center; justify-self:center; border:0; background:#1b0b50;
  color:white; width:46px; height:28px; padding:0; font-size:12px; cursor:pointer; }
.ps-message button:focus-visible,.ps-message select:focus-visible { outline:2px solid #ffad32; outline-offset:1px; }
.ps-message dialog { color:#f4f4f4; background:#161616; border:2px solid #45405d; border-radius:10px;
  width:min(850px,92vw); max-height:80vh; padding:20px; }
.ps-message dialog::backdrop { background:#0009; }
.ps-message .history-head { display:flex; justify-content:space-between; align-items:center; gap:20px; }
.ps-message h2 { font-size:20px; margin:0 0 14px; }
.ps-message .close { background:#1b0b50; color:white; border:1px solid #777; border-radius:5px; padding:6px 18px; }
.ps-message .history-list { list-style:none; padding:0; margin:0; }
.ps-message .history-list li { border-top:1px solid #444; padding:10px 0; color:#ffad32; white-space:pre-wrap; overflow-wrap:anywhere; }
.ps-message .history-label { color:#ccc; margin-right:12px; }
.ps-message .error { position:absolute; top:335px; left:3.087%; right:3.087%; margin:0; color:#a12020; font-size:14px; }
@media(max-width:550px) { .ps-message .station { right:3.087%; } }
@media(prefers-reduced-motion:reduce) { .ps-message .line { overflow-x:auto; scrollbar-width:none; } }
`;

/** 指定した要素内に、中段メッセージと駅選択だけを配置する。 */
export function mountMessageView({ root, catalog, onStationChange = () => {},
  pixelsPerSecond = 65 } = {}) {
  if (!root?.ownerDocument) throw new TypeError('表示先のDOM要素が必要です。');
  if (!Number.isFinite(pixelsPerSecond) || !(pixelsPerSecond > 0)) throw new TypeError('スクロール速度は正数で指定してください。');
  const doc = root.ownerDocument, win = doc.defaultView;
  const host = doc.createElement('section'); host.className = 'ps-message';
  // この静的テンプレートに投稿・JSONの値を埋め込まない。
  host.innerHTML = `<style>${CSS}</style><select class="station" aria-label="駅キー選択"><option value="">駅選択</option></select>
    <div class="window"><div class="labels"><span>掲示板</span><span>下り案内</span><span>上り案内</span></div>
    <div class="lines"><div class="line board" role="log" aria-label="掲示板" aria-live="polite"></div>
    <div class="line down" role="log" aria-label="下り案内" aria-live="polite"></div>
    <div class="line up" role="log" aria-label="上り案内" aria-live="polite"></div></div>
    <button type="button" class="history-button">履歴</button></div>
    <dialog aria-label="メッセージ履歴"><div class="history-head"><h2>メッセージ履歴</h2><button type="button" class="close">閉じる</button></div>
    <p class="empty">まだ表示されたメッセージはありません。</p><ol class="history-list"></ol></dialog>
    <p class="error" role="alert"></p>`;
  root.append(host);
  const select = host.querySelector('.station'), dialog = host.querySelector('dialog');
  for (const station of catalog.stations) {
    const option = doc.createElement('option'); option.value = station.id;
    option.textContent = `${station.id} ${station.name}`; select.append(option);
  }
  const history = [], rows = {};
  let disposed = false;
  const appendParts = (node, parts) => {
    for (const p of parts) { const span = doc.createElement('span'); span.textContent = node.classList.contains('ticker') ? p.text.replace(/[\r\n]+/g, ' ') : p.text;
      if (p.red) span.className = 'red';
      else if (typeof p.color === 'string' && /^#[0-9a-f]{6}$/i.test(p.color)) {
        span.style.color = p.color;
        const rgb = [1,3,5].map(i => parseInt(p.color.slice(i,i+2),16));
        if (rgb[0]*0.2126 + rgb[1]*0.7152 + rgb[2]*0.0722 < 40) span.className = 'dark-type';
      }
      node.append(span); }
  };
  function appendHistory(entry) {
    const li = doc.createElement('li'), label = doc.createElement('span');
    label.className = 'history-label';
    label.textContent = entry.row === 'board' ? ROW_LABELS.board : `${ROW_LABELS[entry.row]}（${entry.stationKey}）`;
    li.append(label); appendParts(li, entry.parts); host.querySelector('.history-list').append(li);
  }
  function showNext(row) {
    if (disposed || row.busy || !row.queue.length) return;
    const entry = row.queue.shift(); row.busy = true;
    row.startedAt = win.performance.now();
    const ticker = doc.createElement('span'); ticker.className = 'ticker'; appendParts(ticker, entry.parts);
    row.element.replaceChildren(ticker); row.element.scrollLeft = 0;
    history.push(entry); // 実際に表示を開始したものだけを履歴に残す。
    if (dialog.open) { host.querySelector('.empty').hidden = true; appendHistory(entry); }
    const overflow = Math.max(0, ticker.getBoundingClientRect().width - row.element.clientWidth);
    // 待ちがなければ最長10秒。次のイベント待ちでは3秒以降にスクロールも中断する。
    const travelMs = Math.min(overflow / pixelsPerSecond * 1000, MESSAGE_DISPLAY_MS - 3000);
    const reduced = win.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (overflow && !reduced) row.animation = ticker.animate([
      { transform:'translateX(0)' }, { transform:`translateX(-${overflow}px)` }
    ], { duration:travelMs, delay:1500, fill:'forwards', easing:'linear' });
    scheduleNext(row);
  }
  function scheduleNext(row) {
    win.clearTimeout(row.timer);
    const duration = row.queue.length ? MESSAGE_MIN_DISPLAY_MS : MESSAGE_DISPLAY_MS;
    const remaining = Math.max(0, duration - (win.performance.now() - row.startedAt));
    const finish = () => {
      row.busy = false; row.timer = null; row.animation?.cancel(); row.animation = null;
      row.element.replaceChildren();
      showNext(row);
    };
    if (remaining === 0) finish();
    else row.timer = win.setTimeout(finish, remaining);
  }
  for (const name of Object.keys(ROW_LABELS)) rows[name] = { element:host.querySelector(`.line.${name}`), queue:[], busy:false };
  function clearGuidance() {
    for (const name of ['down', 'up']) {
      const row = rows[name]; win.clearTimeout(row.timer); row.animation?.cancel();
      row.timer = null; row.animation = null; row.queue.length = 0; row.busy = false; row.element.replaceChildren();
    }
  }
  select.addEventListener('change', () => onStationChange(select.value));
  host.querySelector('.history-button').addEventListener('click', () => {
    host.querySelector('.history-list').replaceChildren(); history.forEach(appendHistory);
    host.querySelector('.empty').hidden = history.length !== 0; dialog.showModal();
  });
  host.querySelector('.close').addEventListener('click', () => dialog.close());
  return Object.freeze({
    enqueue(entry) {
      if (disposed) return;
      // 旧APIのguidanceも方向があれば3段へ振り分ける。
      const name = entry.row === 'guidance' ? entry.direction : entry.row;
      if (!Object.hasOwn(rows, name)) throw new TypeError('表示段はboard/down/upで指定してください。');
      const row = rows[name]; row.queue.push(Object.freeze({ ...entry, row:name }));
      if (row.busy) scheduleNext(row);
      else showNext(row);
    },
    setStationKey(key) { if (!disposed) { select.value = key; select.title = catalog.stations.find(s => s.id === key)?.name || '駅選択'; clearGuidance(); } },
    showError(error) { if (!disposed) host.querySelector('.error').textContent = error?.message ?? String(error); },
    getHistory: () => Object.freeze([...history]),
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const row of Object.values(rows)) { win.clearTimeout(row.timer); row.animation?.cancel(); row.queue.length = 0; }
      if (dialog.open) dialog.close(); host.remove(); history.length = 0;
    }
  });
}

/** 自立動作の初期化。共有orderを渡す場合は、その時計を呼出側で駆動する。 */
export async function mountMessagePage({ root = globalThis.document?.body, stationKey = '',
  connection: suppliedConnection, order: suppliedOrder, catalog: suppliedCatalog,
  connect = connectDevelopmentMessageFirebase, fetcher = globalThis.fetch,
  stationURL = './stations.json', downURL = './trains_down.json', upURL = './trains_up.json', colorURL = './color.json',
  audioDownURL = './audio_down.json', audioUpURL = './audio_up.json', graphURL = './station_graph.json', onError = console.error,
  pixelsPerSecond = 65 } = {}) {
  let connection, order, clock, system, view, disposed = false;
  const fail = error => { view?.showError(error); onError(error); };
  const dispose = async () => {
    if (disposed) return; disposed = true;
    globalThis.removeEventListener?.('pagehide', onPageHide);
    clock?.dispose(); system?.dispose(); view?.dispose();
    if (!suppliedOrder) order?.dispose();
    if (!suppliedConnection) await connection?.close();
  };
  const onPageHide = event => { if (!event.persisted) void dispose().catch(onError); };
  try {
    const catalog = suppliedCatalog ?? await loadMessageCatalog({ stationURL, downURL, upURL, colorURL, fetcher });
    view = mountMessageView({ root, catalog, pixelsPerSecond,
      onStationChange: key => { try { system.setStationKey(key); } catch (error) { fail(error); } } });
    connection = suppliedConnection ?? await connect();
    if (suppliedOrder) order = suppliedOrder;
    else {
      const [audioDown, audioUp, stationGraph] = await Promise.all([audioDownURL, audioUpURL, graphURL].map(url => readJSON(url, fetcher)));
      const orderCatalog = createOrderCatalog({ stationGraph, stations: envelope('stations', catalog.stations),
        trainsDown: envelope('trains', catalog.trains.down), trainsUp: envelope('trains', catalog.trains.up), audioDown, audioUp });
      order = createOrderEngine({ catalog: orderCatalog, onError: fail });
    }
    system = createMessageSystem({ connection, catalog, order, stationKey, onMessage:view.enqueue,
      onStationChange:view.setStationKey, onError:fail });
    if (!suppliedOrder) clock = createTickClock({ connection, onTick:order.onTick, onReset:order.onReset, onError:fail });
    globalThis.addEventListener?.('pagehide', onPageHide);
    return Object.freeze({ setStationKey:system.setStationKey, getStationKey:system.getStationKey,
      getHistory:view.getHistory, dispose });
  } catch (error) { await dispose(); throw error; }
}
