/** Delayed-and-suspended information: storage and operation policy. */
import { createTickClock, DAY_TICKS } from './tick.js';
export { createTickClock };
export const DS_PATH = 'ds-info';
const directions = ['down', 'up'];
const keyPattern = /^[A-Za-z0-9_-]+$/;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export function validateInfo(v) {
  if (!object(v) || Object.keys(v).length !== 3 || !Number.isSafeInteger(v.delayTicks) || v.delayTicks < 0 ||
    !((v.delayed === 1 && v.suspended === 0 && v.delayTicks > 0) ||
      (v.delayed === 0 && v.suspended === 1 && v.delayTicks === 0))) {
    throw new TypeError('遅延は正の整数tick、運休は遅延0tickで指定してください。');
  }
  return Object.freeze({ delayed: v.delayed, suspended: v.suspended, delayTicks: v.delayTicks });
}
export function makeInfo(mode, delayTicks = 0) {
  if (!['delayed', 'suspended'].includes(mode)) throw new TypeError('遅延または運休を選択してください。');
  return validateInfo(mode === 'suspended' ? { delayed: 0, suspended: 1, delayTicks: 0 }
    : { delayed: 1, suspended: 0, delayTicks });
}
export function formatDeparture(tick) {
  if (tick === null) return '時刻未設定';
  if (!Number.isInteger(tick) || tick < 0 || tick > DAY_TICKS) throw new RangeError('発車tick範囲外');
  return [Math.floor(tick / 3600), Math.floor(tick / 60) % 60, tick % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
}
export function createTrainCatalog(down, up) {
  const catalog = {};
  for (const [index, direction] of directions.entries()) {
    const json = [down, up][index];
    if (json?.version !== 'ver1.0' || json.kind !== 'trains' || !object(json.data))
      throw new TypeError(`${direction}: ver1.0 / trains形式のJSONが必要です。`);
    catalog[direction] = Object.freeze(Object.entries(json.data).map(([trainId, train]) => {
      if (!keyPattern.test(trainId) || !object(train) || !Array.isArray(train.timetable))
        throw new TypeError(`${direction}: 列車データが不正です。`);
      const timetable = train.timetable.map(stop => {
        if (!object(stop) || typeof stop.stationId !== 'string') throw new TypeError('駅IDが不正です。');
        if (stop.depTick !== null) formatDeparture(stop.depTick);
        return Object.freeze({ stationId: stop.stationId, depTick: stop.depTick });
      });
      return Object.freeze({ direction, trainId, trainNumber: String(train.trainNumber ?? ''),
        trainType: String(train.trainType ?? ''), destination: String(train.destination ?? ''),
        timetable: Object.freeze(timetable) });
    }));
  }
  return Object.freeze(catalog);
}
export async function loadTrainCatalog({ downURL = './trains_down.json', upURL = './trains_up.json', fetcher = globalThis.fetch } = {}) {
  const json = await Promise.all([downURL, upURL].map(async url => {
    const response = await fetcher(url);
    if (!response.ok) throw new Error(`列車JSONを取得できません: ${url} (${response.status})`);
    return response.json();
  }));
  return createTrainCatalog(...json);
}
/** Empty station means first defined departure. All trains remain selectable. */
export function selectTrains(catalog, direction, currentTick = null, stationId = '') {
  if (!directions.includes(direction)) throw new TypeError('上下方向が不正です。');
  if (currentTick !== null && (!Number.isInteger(currentTick) || currentTick < 0 || currentTick >= DAY_TICKS))
    throw new RangeError('現在tick範囲外');
  const rows = catalog[direction].map(train => ({ ...train,
    departureTick: (stationId ? train.timetable.find(s => s.stationId === stationId)
      : train.timetable.find(s => s.depTick !== null))?.depTick ?? null
  })).sort((a, b) => (a.departureTick ?? Infinity) - (b.departureTick ?? Infinity) || a.trainId.localeCompare(b.trainId));
  let nextIndex = currentTick === null ? -1 : rows.findIndex(r => r.departureTick !== null && r.departureTick > currentTick);
  if (nextIndex < 0 && currentTick !== null) nextIndex = rows.findIndex(r => r.departureTick !== null);
  return Object.freeze({ rows: Object.freeze(rows.map(Object.freeze)), nextIndex });
}
export function getStationKeys(catalog) {
  return [...new Set(directions.flatMap(d => (catalog?.[d] ?? []).flatMap(t => t.timetable.map(s => s.stationId))))].sort();
}
export function delayMinutesToTicks(minutes) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0)
    throw new TypeError('遅延時間は模型時計の正の分数で指定してください。');
  const ticks = Math.round(minutes * 60);
  if (!Number.isSafeInteger(ticks) || ticks < 1) throw new RangeError('遅延時間は1tick以上の安全な整数へ変換できる範囲で入力してください。');
  return ticks;
}
export function validateRecord(value) {
  if (!object(value) || Object.keys(value).length !== 4 || typeof value.stationKey !== 'string' || !keyPattern.test(value.stationKey))
    throw new TypeError('遅延・運休情報の形式が不正です。旧識別コード形式は管理画面で一括削除し、駅キーを選んで再登録してください。');
  const { stationKey, ...info } = value;
  return Object.freeze({ stationKey, ...validateInfo(info) });
}
function matches(a, b) {
  return a.stationKey === b.stationKey && a.delayed === b.delayed && a.suspended === b.suspended && a.delayTicks === b.delayTicks;
}
let appSequence = 0;
export async function connectDSFirebase({ firebaseConfig, emulator = null } = {}) {
  if (!firebaseConfig?.databaseURL) throw new TypeError('firebaseConfig.databaseURLが必要です。');
  const [appSDK, sdk] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-database.js')
  ]);
  const app = appSDK.initializeApp(firebaseConfig, `ds-${Date.now()}-${++appSequence}`);
  try {
    const db = sdk.getDatabase(app);
    if (emulator) sdk.connectDatabaseEmulator(db, emulator.host, emulator.port);
    const ref = path => sdk.ref(db, path);
    const watch = (path, next, error) => sdk.onValue(ref(path), s => next(s.val()), error);
    return Object.freeze({
      watchConnected: (next, error) => watch('.info/connected', v => next(v === true), error),
      watchOffset: (next, error) => watch('.info/serverTimeOffset', next, error),
      watchSettings: (next, error) => watch('tick/settings', next, error),
      watchInfo: (next, error) => watch(DS_PATH, next, error),
      transact: (direction, trainId, update) => sdk.runTransaction(ref(`${DS_PATH}/${direction}/${trainId}`), update, { applyLocally: false }),
      resetInfo: () => sdk.remove(ref(DS_PATH)),
      close: () => appSDK.deleteApp(app)
    });
  } catch (error) { await appSDK.deleteApp(app); throw error; }
}
export function connectDevelopmentDSFirebase() {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(globalThis.location?.hostname))
    throw new Error('開発用HTMLはlocalhostで開いてください。');
  return connectDSFirebase({ firebaseConfig: { projectId: 'demo-p-system',
    databaseURL: 'https://demo-p-system-default-rtdb.firebaseio.com' }, emulator: { host: '127.0.0.1', port: 9000 } });
}
/** Test roles restrict API capabilities; production needs authenticated rules. */
export function createDSInfo({ connection, catalog, role = 'reader', stationKey = '', onInfo = () => {}, onStatus = () => {}, onError = console.error } = {}) {
  if (!['station', 'dispatcher', 'admin', 'reader'].includes(role)) throw new TypeError('役割が不正です。');
  const stationKeys = new Set(getStationKeys(catalog));
  const checkStation = key => { if (!stationKeys.has(key)) throw new Error('列車JSONにある駅キーを選択してください。'); };
  if (role === 'station' && stationKey) checkStation(stationKey);
  let connected = false, ready = false, busy = false, disposed = false, records = Object.freeze([]);
  const stops = [];
  const status = () => Object.freeze({ connected, ready, busy, disposed, stationKey });
  const report = () => { if (!disposed) onStatus(status()); };
  const fail = error => { if (!disposed) onError(error); };
  const known = (direction, trainId) => {
    if (!directions.includes(direction) || !catalog?.[direction]?.some(t => t.trainId === trainId))
      throw new Error('列車JSONにない列車は登録・変更できません。');
  };
  const canEdit = r => role === 'dispatcher' || (role === 'station' && !!stationKey && r.stationKey === stationKey);
  const publish = () => {
    records = Object.freeze(records.map(r => Object.freeze({ ...r, editable: canEdit(r) })));
    onInfo(records);
  };
  const requireReady = () => {
    if (disposed || !connected || (!ready && role !== 'admin') || busy)
      throw new Error('接続・情報取得待ち、処理中、または終了済みです。');
  };
  try {
    stops.push(connection.watchConnected(v => { if (!disposed) { connected = v; report(); } },
      e => { connected = false; report(); fail(e); }));
    stops.push(connection.watchInfo(value => {
      if (disposed) return;
      try {
        const next = [];
        if (value !== null && !object(value)) throw new TypeError('遅延・運休データが不正です。');
        for (const [direction, trains] of Object.entries(value ?? {})) {
          if (!directions.includes(direction) || !object(trains)) throw new TypeError('上下方向のデータが不正です。');
          for (const [trainId, entry] of Object.entries(trains)) {
            const r = { direction, trainId, ...validateRecord(entry) };
            next.push({ ...r, known: !!catalog?.[direction]?.some(t => t.trainId === trainId) });
          }
        }
        records = next.sort((a, b) => a.direction.localeCompare(b.direction) || a.trainId.localeCompare(b.trainId));
        ready = true; publish(); report();
      } catch (e) { ready = false; report(); fail(e); }
    }, e => { ready = false; report(); fail(e); }));
  } catch (e) { stops.forEach(stop => stop()); throw e; }
  async function action(callback) {
    requireReady(); busy = true; report();
    try { return await callback(); } finally { busy = false; report(); }
  }
  function inputInfo(mode, minutes) {
    if (mode === 'suspended') return makeInfo(mode);
    if (mode !== 'delayed') throw new TypeError('遅延または運休を選択してください。');
    return makeInfo(mode, delayMinutesToTicks(minutes));
  }
  async function edit(expected, mode, minutes, remove = false) {
    if (!expected || !directions.includes(expected.direction) || !keyPattern.test(expected.trainId)) throw new TypeError('対象列車が不正です。');
    if (!canEdit(expected)) throw new Error('他の駅が登録した情報は変更・削除できません。');
    if (!remove) known(expected.direction, expected.trainId);
    return action(async () => {
      const info = remove ? null : inputInfo(mode, minutes);
      const result = await connection.transact(expected.direction, expected.trainId, value => {
        if (value === null) return undefined;
        const current = validateRecord(value);
        if (!canEdit(current) || !matches(current, expected)) return undefined;
        return info === null ? null : { stationKey: current.stationKey, ...info };
      });
      if (!result.committed) throw new Error('情報が変更・削除されました。最新の情報を選び直してください。');
    });
  }
  const common = { getStatus: status, getInfo: () => records, dispose() { disposed = true; stops.forEach(stop => stop()); } };
  if (role === 'admin') return Object.freeze({ ...common, resetAll: () => action(() => connection.resetInfo()) });
  if (role === 'reader') return Object.freeze(common);
  const editing = { ...common, update: (expected, mode, minutes) => edit(expected, mode, minutes), remove: expected => edit(expected, null, null, true) };
  if (role === 'dispatcher') return Object.freeze({ ...editing,
    async register(direction, trainId, mode, minutes) {
      known(direction, trainId);
      return action(async () => {
        const value = { stationKey: 'dispatcher', ...inputInfo(mode, minutes) };
        const result = await connection.transact(direction, trainId, current => current === null ? value : undefined);
        if (!result.committed) throw new Error('この列車は登録済みです。登録情報から変更してください。');
      });
    }
  });
  return Object.freeze({ ...editing,
    setStationKey(key) {
      if (disposed || busy) throw new Error('処理中または終了済みです。');
      checkStation(key); stationKey = key; publish(); report();
    },
    async register(direction, trainId, mode, minutes) {
      known(direction, trainId); checkStation(stationKey);
      return action(async () => {
        const value = { stationKey, ...inputInfo(mode, minutes) };
        const result = await connection.transact(direction, trainId, current => current === null ? value : undefined);
        if (!result.committed) throw new Error('この列車は登録済みです。登録情報から変更してください。');
      });
    }
  });
}

/** UI: dispatcher has records only; station has independently selectable direction panels. */
export async function mountDSTestPage(role, { loadCatalog = loadTrainCatalog, connect = connectDevelopmentDSFirebase, clockFactory = createTickClock } = {}) {
  const $ = id => document.getElementById(id);
  const isStation = role === 'station';
  const message = e => { $('message').textContent = e.message ?? String(e); };
  let connection, clock, service, catalog, state, records = [], currentTick = null, stationKey = '';
  let editing = null;
  const panels = Object.fromEntries(directions.map(d => [d, { selected: null, following: true, lastNext: null }]));
  const label = r => `${r.direction === 'down' ? '下り' : '上り'} ${r.trainNumber || r.trainId} ${r.trainType || ''} ${r.destination || ''}行`;
  const unavailable = () => !state?.connected || !state?.ready || state?.busy;
  const minuteText = ticks => `${Number((ticks / 60).toFixed(6))}模型分 / ${ticks} tick`;
  function controls() {
    if (isStation) {
      $('station').disabled = !service || !!state?.busy;
      for (const d of directions) {
        const selected = panels[d].selected;
        $(d + '-register').disabled = unavailable() || !stationKey || !selected ||
          records.some(r => r.direction === d && r.trainId === selected.trainId);
      }
    }
    $('edit-save').disabled = unavailable() || !editing?.known;
    $('edit-delete').disabled = unavailable() || !editing;
    for (const button of $('records').querySelectorAll('button')) button.disabled = unavailable();
    $('conversion').textContent = '遅延入力は模型時計の分です。1分＝60tickで保存します。';
  }
  async function act(callback, success) {
    message('処理中（サーバーの確認待ち）');
    try { await callback(); message(success); editing = null; $('edit-panel').hidden = true; }
    catch (e) { message(e); }
    controls();
  }
  function selectRow(d, row, manual) {
    const panel = panels[d]; panel.selected = row;
    if (manual) { panel.following = false; $(d + '-follow').checked = false; }
    $(d + '-selected').textContent = `${formatDeparture(row.departureTick)} ${label(row)} (${row.trainId})`;
    for (const tr of $(d + '-trains').querySelectorAll('tr[data-train]')) {
      const active = tr.dataset.train === row.trainId;
      tr.classList.toggle('selected', active); tr.setAttribute('aria-selected', String(active));
    }
    controls();
  }
  function trainTable(d, center = false) {
    const panel = panels[d], result = selectTrains(catalog, d, currentTick, stationKey);
    const next = result.rows[result.nextIndex], nextKey = next?.trainId ?? '';
    const tbody = $(d + '-trains'); tbody.replaceChildren();
    const spacer = () => {
      const tr = document.createElement('tr'), td = document.createElement('td');
      td.colSpan = 3; td.className = 'spacer'; tr.setAttribute('aria-hidden', 'true'); tr.append(td); return tr;
    };
    tbody.append(spacer());
    for (const row of result.rows) {
      const tr = document.createElement('tr'); tr.dataset.train = row.trainId;
      const time = document.createElement('td'), name = document.createElement('td'), action = document.createElement('td');
      time.textContent = formatDeparture(row.departureTick); name.textContent = `${label(row)} (${row.trainId})`;
      const button = document.createElement('button'); button.type = 'button'; button.textContent = '選択';
      button.addEventListener('click', () => selectRow(d, row, true)); action.append(button); tr.append(time, name, action); tbody.append(tr);
    }
    tbody.append(spacer());
    if (panel.following && next) selectRow(d, next, false);
    else if (panel.selected) selectRow(d, result.rows.find(r => r.trainId === panel.selected.trainId), false);
    if (!panel.selected) $(d + '-selected').textContent = '列車を選択してください。';
    if (panel.following && next && (center || nextKey !== panel.lastNext)) {
      const tr = [...tbody.querySelectorAll('tr[data-train]')].find(r => r.dataset.train === next.trainId);
      const box = $(d + '-scroll');
      box.scrollTop += tr.getBoundingClientRect().top - box.getBoundingClientRect().top - (box.clientHeight - tr.clientHeight) / 2;
    }
    panel.lastNext = nextKey; controls();
  }
  function fillEditMinutes() {
    if (!editing) return;
    $('edit-minutes').value = editing.suspended ? '1' : String(editing.delayTicks / 60);
  }
  function renderRecords() {
    $('records').replaceChildren();
    if (!records.length) $('records').textContent = '遅延・運休の登録はありません。';
    for (const r of records) {
      const article = document.createElement('article'), title = document.createElement('h3'), info = document.createElement('p');
      const train = catalog[r.direction].find(t => t.trainId === r.trainId);
      title.textContent = train ? label(train) : `${r.direction} ${r.trainId}（現在のJSONにありません）`;
      info.textContent = `${r.suspended ? '運休' : `遅延 ${minuteText(r.delayTicks)}`} ｜ 登録駅：${r.stationKey} ｜ ${r.editable ? '編集可能' : '閲覧のみ'} ｜ ${r.trainId}`;
      article.append(title, info);
      if (r.editable) {
        const button = document.createElement('button'); button.type = 'button'; button.textContent = '変更・削除';
        button.addEventListener('click', () => {
          editing = r; $('edit-title').textContent = title.textContent;
          $('edit-mode').value = r.suspended ? 'suspended' : 'delayed'; fillEditMinutes();
          $('edit-minutes').disabled = !!r.suspended; $('edit-panel').hidden = false;
          controls(); $('edit-panel').scrollIntoView({ block: 'nearest' });
        }); article.append(button);
      }
      $('records').append(article);
    }
    controls();
  }
  try {
    catalog = await loadCatalog();
    if (isStation) {
      for (const id of getStationKeys(catalog)) $('station').add(new Option(id, id));
    }
    connection = await connect();
    service = createDSInfo({ connection, catalog, role, onInfo: v => { records = v; renderRecords(); },
      onStatus: s => {
        state = s;
        $('status').textContent = `${s.connected ? 'Firebase接続中' : 'Firebase未接続／切断中'} · ${s.ready ? '情報取得済み' : '情報取得待ち'}${s.busy ? ' · 更新中' : ''}`;
        controls();
      }, onError: message });
    if (isStation) {
      clock = clockFactory({ connection, onTick: s => {
        currentTick = s.currentTick; $('clock').textContent = `${s.modelTime}（${s.currentTick} tick）`;
        if (!stationKey) return;
        for (const d of directions) if (panels[d].following) {
          const result = selectTrains(catalog, d, currentTick, stationKey), next = result.rows[result.nextIndex];
          if ((next?.trainId ?? '') !== panels[d].lastNext) trainTable(d, true);
        }
      }, onError: e => { $('clock').textContent = `時計設定待ち：${e.message}`; } });
      $('station').addEventListener('change', () => {
        try {
          service.setStationKey($('station').value); stationKey = $('station').value;
          editing = null; $('edit-panel').hidden = true; $('station-work').hidden = false;
          $('identity').textContent = `担当駅キー：${stationKey}`;
          for (const d of directions) {
            panels[d] = { selected: null, following: true, lastNext: null };
            $(d + '-follow').checked = true; trainTable(d, true);
          }
        } catch (e) { message(e); }
      });
      for (const d of directions) {
        $(d + '-follow').addEventListener('change', () => { panels[d].following = $(d + '-follow').checked; if (panels[d].following) trainTable(d, true); });
        $(d + '-center').addEventListener('click', () => { panels[d].following = true; $(d + '-follow').checked = true; trainTable(d, true); });
        $(d + '-mode').addEventListener('change', () => { $(d + '-minutes').disabled = $(d + '-mode').value === 'suspended'; controls(); });
        $(d + '-form').addEventListener('submit', e => {
          e.preventDefault(); const row = panels[d].selected; if (!row || unavailable()) return;
          act(() => service.register(d, row.trainId, $(d + '-mode').value, Number($(d + '-minutes').value)), '登録しました。');
        });
      }
    }
    $('edit-mode').addEventListener('change', () => { $('edit-minutes').disabled = $('edit-mode').value === 'suspended'; controls(); });
    $('edit-form').addEventListener('submit', e => {
      e.preventDefault(); if (!editing || unavailable()) return;
      act(() => service.update(editing, $('edit-mode').value, Number($('edit-minutes').value)), '変更しました。');
    });
    $('edit-delete').addEventListener('click', () => {
      if (editing && !unavailable() && confirm('この列車の遅延・運休登録を削除しますか？')) act(() => service.remove(editing), '削除しました。');
    });
    $('edit-cancel').addEventListener('click', () => { editing = null; $('edit-panel').hidden = true; });
    controls();
    window.addEventListener('pagehide', e => { if (!e.persisted) { clock?.dispose(); service.dispose(); connection.close(); } });
    return { service, clock, connection };
  } catch (e) { clock?.dispose(); service?.dispose(); await connection?.close(); $('status').textContent = '初期化失敗'; message(e); }
}

export async function mountDSAdmin({ connect = connectDevelopmentDSFirebase } = {}) {
  const status = document.getElementById('ds-status'), button = document.getElementById('ds-reset'), message = document.getElementById('ds-message');
  let connection, service;
  try {
    connection = await connect();
    service = createDSInfo({ connection, role: 'admin',
      onStatus: s => { status.textContent = `${s.connected ? 'Firebase接続中' : 'Firebase未接続／切断中'} · ${s.ready ? '情報取得済み' : '情報取得待ち'}`; button.disabled = !s.connected || s.busy; },
      onInfo: records => { document.getElementById('ds-count').textContent = `${records.length}件`; },
      onError: e => { message.textContent = e.message; } });
    button.addEventListener('click', async () => {
      if (button.disabled || !confirm('上下両方向の遅延・運休情報をすべて削除します。よろしいですか？')) return;
      message.textContent = '削除中（サーバーの確認待ち）';
      try { await service.resetAll(); message.textContent = '遅延・運休情報を全件削除しました。'; }
      catch (e) { message.textContent = e.message; }
    });
    window.addEventListener('pagehide', e => { if (!e.persisted) { service.dispose(); connection.close(); } });
  } catch (e) { service?.dispose(); await connection?.close(); status.textContent = '接続失敗'; message.textContent = e.message; }
}
