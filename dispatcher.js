import { createTickClock, formatTick } from './tick.js';
import { createClockFace } from './display_clock.js';
import { createBoard } from './board.js';
import { createDSInfo, formatDeparture } from './ds-info.js';
import { connectDispatcherFirebase } from './dispatcher-firebase.js';
import { firebaseConnectionConfig } from './firebase-config.js';
import { createPositionCatalog, searchTrains } from './dispatcher-position.js';
import { formatScheduleFiles, loadScheduleJson, sameScheduleFiles, validateScheduleFiles } from './schedule-files.js';

async function loadData(scheduleFiles) {
  const names = ['stations', 'station_graph', 'color'];
  const [stations, stationGraph, colors, trainsDown, trainsUp] = await Promise.all([
    ...names.map(async name => {
    const response = await fetch(`./${name}.json`, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`${name}.json: HTTP ${response.status}`);
    return response.json();
    }),
    loadScheduleJson(scheduleFiles.trainsDown, 'trains'), loadScheduleJson(scheduleFiles.trainsUp, 'trains')
  ]);
  return createPositionCatalog({ stations, stationGraph, trainsDown, trainsUp, colors });
}

/** Sound hooks are ready for future audio; no audio files are played by this page yet. */
export function createSoundPreference(storage = globalThis.localStorage) {
  let enabled = false;
  try { enabled = storage?.getItem('p-system.dispatcher.sound') === 'on'; } catch {}
  const listeners = new Set();
  return {
    get enabled() { return enabled; },
    setEnabled(value) {
      enabled = value === true;
      let saved = true;
      try { storage?.setItem('p-system.dispatcher.sound', enabled ? 'on' : 'off'); } catch { saved = false; }
      for (const listener of listeners) listener(enabled);
      return saved;
    },
    subscribe(listener) { listeners.add(listener); listener(enabled); return () => listeners.delete(listener); },
    dispose() { listeners.clear(); }
  };
}

export async function mountDispatcherPage({ connect = connectDispatcherFirebase, loadCatalog = loadData } = {}) {
  const $ = id => document.getElementById(id);
  const el = (tag, text = '', className = '') => { const node = document.createElement(tag); node.textContent = text; node.className = className; return node; };
  const directionName = d => d === 'up' ? '上り' : '下り';
  const minuteText = ticks => Number((ticks / 60).toFixed(6));
  const errors = new Map(), unsubs = [], face = createClockFace($('analog-clock'));
  let storage; try { storage = window.localStorage; } catch { storage = null; }
  const sound = createSoundPreference(storage);
  let connection, clock, board, ds, catalog, state = null, records = [], posts = [];
  let disposed = false, connected = false, dsStatus = {}, boardStatus = {}, editing = null;
  let radio = false, radioReady = false, radioPending = false, radioAction = true, connectionTimeout;
  let resolveScheduleFiles, rejectScheduleFiles, scheduleReady = false, activeScheduleFiles = null, scheduleReloadPending = false;
  const scheduleFilesReady = new Promise((resolve, reject) => { resolveScheduleFiles = resolve; rejectScheduleFiles = reject; });
  function report(error, key) { if (!disposed) { errors.set(key, `${key}：${error.message ?? error}`); $('errors').textContent = [...errors.values()].join('\n'); } }
  function clearError(key) { errors.delete(key); $('errors').textContent = [...errors.values()].join('\n'); }
  function showConnection(status) {
    $('connection').dataset.state = status;
    $('connection-label').textContent = { connected:'接続済', connecting:'接続中', disconnected:'未接続' }[status];
  }
  function controls() {
    if (disposed) return;
    const writable = !!ds && dsStatus.connected && dsStatus.ready && !dsStatus.busy;
    $('new-info').disabled = !catalog || !writable;
    $('ds-save').disabled = !writable || (editing ? !editing.known : !$('ds-train').value);
    $('ds-remove').disabled = !writable || !editing;
    for (const id of ['ds-direction','ds-query','ds-train','ds-mode']) $(id).disabled = !!dsStatus.busy;
    $('ds-train').required = !editing;
    $('ds-minutes').disabled = !!dsStatus.busy || $('ds-mode').value === 'suspended';
    document.querySelectorAll('[data-edit-record]').forEach(b => { b.disabled = !writable; });
    $('ds-state').textContent = dsStatus.busy ? '保存中…' : !dsStatus.ready ? '情報取得待ち' : !dsStatus.connected ? '未接続・保存済み情報' : '全駅の情報を共有中';
    $('post-submit').disabled = !board || !boardStatus.canPost;
    $('post-text').disabled = !!boardStatus.posting;
    $('board-state').textContent = boardStatus.posting ? '送信中…' : boardStatus.remainingMs > 0 ? '投稿後3秒間お待ちください' : boardStatus.canPost ? '投稿できます' : !connected ? '未接続' : boardStatus.enabled === false ? '掲示板は運用停止中' : '時計・投稿設定の取得待ち';
    const radioWritable = connected && radioReady && !radioPending;
    $('radio-open-send').disabled = !radioWritable || radio;
    $('radio-open-stop').disabled = !radioWritable || !radio;
    $('radio-confirm').disabled = !radioWritable || radioAction === radio;
    $('radio-state').textContent = radioPending ? '送信中…' : !connected ? '未接続' : !radioReady ? '状態取得待ち' : radio ? '現在：防護無線 発信中' : '現在：発信していません';
    $('clock-status').textContent = state ? `${state.speed}倍速${connected ? '' : '・切断中は取得済み設定で継続'}` : '時計設定の取得待ち';
    $('search-open').disabled = !catalog;
  }
  function drawPosts() {
    for (const id of ['posts', 'all-posts']) {
      $(id).replaceChildren(...posts.slice().reverse().map(post => {
        const li = el('li'), meta = el('div', '', 'post-meta');
        meta.append(el('time', post.time), el('strong', post.stationKey, post.stationKey === '指令' ? 'dispatch-sender' : ''));
        li.append(meta, el('div', post.text, 'post-body')); return li;
      }));
      if (!posts.length) $(id).append(el('li', '投稿はありません。', 'empty'));
    }
    $('post-count').textContent = String(posts.length);
  }
  function findTrain(record) { return catalog?.trains.find(t => t.direction === record.direction && t.trainId === record.trainId); }
  function trainName(record) {
    const train = findTrain(record)?.train;
    return `${directionName(record.direction)} ${train?.trainNumber ?? record.trainId}列車 ${train?.trainType ?? ''} ${train?.destination ? `${train.destination}行` : ''}`;
  }
  const sourceName = key => key === 'dispatcher' ? '指令' : catalog?.names[key] ?? key;
  function openEdit(record = null) {
    if (dsStatus.busy) return;
    editing = record ? { ...record } : null;
    $('ds-title').textContent = editing ? '遅延・運休の変更・削除' : '遅延・運休の登録';
    $('ds-selection').hidden = !!editing; $('ds-selected').hidden = !editing;
    $('ds-selected').textContent = editing ? trainName(editing) : '';
    $('ds-source').textContent = `登録元：${sourceName(editing?.stationKey ?? 'dispatcher')}`;
    $('ds-mode').value = editing?.suspended ? 'suspended' : 'delayed';
    $('ds-minutes').value = editing?.delayed ? String(editing.delayTicks / 60) : '1';
    $('ds-save').textContent = editing ? '変更を保存' : '登録する'; $('ds-remove').hidden = !editing;
    $('ds-feedback').textContent = editing && !editing.known ? '現在の時刻表にない列車です。登録の削除のみ可能です。' : '';
    if (!editing) { $('ds-query').value = ''; fillTrains(); }
    controls(); $('ds-dialog').showModal();
  }
  function drawRecords() {
    $('ds-count').textContent = String(records.length);
    $('delay-count').textContent = String(records.filter(r => r.delayed).length);
    $('suspend-count').textContent = String(records.filter(r => r.suspended).length);
    $('ds-records').replaceChildren(...records.map(record => {
      const article = el('article', '', 'record'), identity = el('div'), name = el('div', '', 'record-name');
      const train = findTrain(record)?.train;
      name.append(el('span', directionName(record.direction), 'direction-badge'), el('span', `${train?.trainNumber ?? record.trainId} ${train?.trainType ?? ''} ${train?.destination ?? ''}`));
      identity.append(name, el('div', `登録元：${sourceName(record.stationKey)}`, 'record-source'));
      const status = el('span', record.suspended ? '運休' : `＋${minuteText(record.delayTicks)} 分`, `status-pill${record.suspended ? ' suspended' : ''}`);
      const edit = el('button', '変更・削除', 'subtle'); edit.dataset.editRecord = ''; edit.addEventListener('click', () => openEdit(record));
      article.append(identity, status, edit); return article;
    }));
    if (!records.length) $('ds-records').append(el('p', dsStatus.ready ? '遅延・運休の登録はありません。' : '運行情報を読み込んでいます。', 'empty'));
    controls();
  }
  function fillTrains() {
    if (!catalog) return;
    const direction = $('ds-direction').value, query = $('ds-query').value.trim();
    const trains = (query ? searchTrains(catalog.trains, query) : catalog.trains).filter(t => t.direction === direction);
    const previous = $('ds-train').value;
    $('ds-train').replaceChildren(...trains.map(t => {
      const option = el('option', `${t.train.trainNumber} ${t.train.trainType ?? ''} ${t.train.destination ?? ''}行`); option.value = t.trainId; return option;
    }));
    if (trains.some(t => t.trainId === previous)) $('ds-train').value = previous;
    controls();
  }
  function drawSearch(results) {
    $('search-count').textContent = `${results.length}件の列車が見つかりました。`;
    $('search-results').replaceChildren(...results.map(entry => {
      const { train, trainId } = entry, article = el('article'); article.append(el('h3', trainName(entry)));
      const name = [train.trainName, train.trainNo !== '' && train.trainNo != null ? `${train.trainNo}号` : ''].filter(Boolean).join(' ');
      article.append(el('p', `${name ? name + ' / ' : ''}${train.carCount ?? '―'}両 / 運用 ${train.operationNumber || '―'} / 内部ID ${trainId}`, 'hint'));
      article.append(el('p', `前列車 ${train.prevTrainId || '―'} / 次列車 ${train.nextTrainId || '―'}`, 'hint'));
      const wrap = el('div', '', 'table-scroll'), table = el('table'), head = el('tr');
      ['駅','番線','到着','発車','備考'].forEach(text => head.append(el('th', text))); table.append(head);
      train.timetable.forEach(stop => {
        const row = el('tr');
        [catalog.names[stop.stationId] ?? stop.stationId, stop.trackNum ?? '―', stop.arrTick == null ? '―' : formatDeparture(stop.arrTick), stop.depTick == null ? '―' : formatDeparture(stop.depTick), [stop.isPass ? '通過' : '', stop.isfirst ? '始発' : '', stop.isPassingWait || stop.isPassWait ? '待避' : ''].filter(Boolean).join('・')].forEach(value => row.append(el('td', value)));
        table.append(row);
      }); wrap.append(table); article.append(wrap); return article;
    }));
  }
  for (const button of document.querySelectorAll('[data-open]')) button.addEventListener('click', () => $(button.dataset.open).showModal());
  for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => button.closest('dialog').close());
  $('new-info').addEventListener('click', () => openEdit());
  $('ds-query').addEventListener('input', fillTrains); $('ds-direction').addEventListener('change', fillTrains); $('ds-train').addEventListener('change', controls); $('ds-mode').addEventListener('change', controls);
  async function saveInfo(remove) {
    if (!ds || dsStatus.busy) return;
    const expected = editing;
    $('ds-feedback').textContent = '保存中…';
    try {
      if (remove) await ds.remove(expected);
      else if (expected) await ds.update(expected, $('ds-mode').value, Number($('ds-minutes').value));
      else await ds.register($('ds-direction').value, $('ds-train').value, $('ds-mode').value, Number($('ds-minutes').value));
      $('ds-feedback').textContent = remove ? '登録を削除しました。' : expected ? '変更を保存しました。' : '登録しました。';
      $('ds-dialog').close(); editing = null;
    } catch (error) { $('ds-feedback').textContent = error.message; }
    controls();
  }
  $('ds-form').addEventListener('submit', event => { event.preventDefault(); void saveInfo(false); });
  $('ds-remove').addEventListener('click', () => void saveInfo(true));
  $('post-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!board || !boardStatus.canPost) return;
    $('board-feedback').textContent = '送信中…';
    try { await board.post($('post-text').value, '指令'); $('post-text').value = ''; $('board-feedback').textContent = '投稿しました。'; }
    catch (error) { $('board-feedback').textContent = error.message; }
  });
  $('search-form').addEventListener('submit', event => { event.preventDefault(); if (catalog) drawSearch(searchTrains(catalog.trains, $('train-query').value)); });
  function openRadio(value) {
    radioAction = value; $('radio-title').textContent = value ? '防護無線を発信' : '防護無線を停止';
    $('radio-description').textContent = value ? '全駅に防護無線を発信します。各画面に停止の通知が表示されます。' : '防護無線の発信を停止し、各画面の赤い点滅を解除します。';
    $('radio-confirm').textContent = value ? '発信する' : '停止する'; $('radio-feedback').textContent = ''; controls(); $('radio-dialog').showModal();
  }
  $('radio-open-send').addEventListener('click', () => openRadio(true)); $('radio-open-stop').addEventListener('click', () => openRadio(false));
  $('radio-confirm').addEventListener('click', async () => {
    if (!connected || !radioReady || radioPending || radio === radioAction) return;
    radioPending = true; controls(); $('radio-feedback').textContent = '送信中…';
    try { await connection.setRadio(radioAction); $('radio-feedback').textContent = ''; $('radio-dialog').close(); }
    catch (error) { $('radio-feedback').textContent = error.message; }
    finally { radioPending = false; controls(); }
  });
  $('sound-enabled').checked = sound.enabled;
  $('sound-enabled').addEventListener('change', event => {
    const saved = sound.setEnabled(event.target.checked);
    $('sound-feedback').textContent = saved ? '設定を保存しました。' : 'この画面に設定を反映しました。端末への保存は利用できません。';
  });
  const onPageHide = () => { void dispose(); }, onPageShow = event => { if (event.persisted) location.reload(); };
  window.addEventListener('pagehide', onPageHide, { once:true }); window.addEventListener('pageshow', onPageShow);
  const readyData = (async () => {
    const files = await scheduleFilesReady;
    const value = await loadCatalog(files);
    if (disposed) return;
    catalog = value;
    fillTrains(); controls();
  })().catch(error => { report(error, 'データ読込'); });
  const readyConnection = (async () => {
    connectionTimeout = setTimeout(() => { if (!connected) showConnection('disconnected'); }, 10000);
    try {
      const value = await connect(firebaseConnectionConfig);
      if (disposed) { await value.close(); return; } connection = value;
      unsubs.push(connection.watchScheduleFiles(value => {
        if (value === null) { $('schedule-files').textContent = 'ダイヤ設定未登録（admin.htmlで選択してください）'; return; }
        try {
          const files = validateScheduleFiles(value);
          $('schedule-files').textContent = formatScheduleFiles(files);
          if (!activeScheduleFiles) {
            activeScheduleFiles = files;
            if (!scheduleReady) { scheduleReady = true; resolveScheduleFiles(files); }
          } else if (!sameScheduleFiles(activeScheduleFiles, files) && !scheduleReloadPending) {
            scheduleReloadPending = true;
            window.setTimeout(() => location.reload(), 250);
          }
          clearError('ダイヤ設定');
        } catch (error) {
          report(error, 'ダイヤ設定');
        }
      }, error => {
        report(error, 'ダイヤ設定');
        if (!scheduleReady) { scheduleReady = true; rejectScheduleFiles(error); }
      }));
      unsubs.push(connection.watchConnected(value => {
        connected = value; if (value) clearTimeout(connectionTimeout);
        showConnection(value ? 'connected' : 'disconnected'); controls();
      }, error => { connected = false; showConnection('disconnected'); controls(); report(error, '接続'); }));
      unsubs.push(connection.watchRadio(value => {
        if (value !== null && typeof value !== 'boolean') { radioReady = false; controls(); report(new Error('防護無線の値が不正です。'), '防護無線'); return; }
        radioReady = true; if (typeof value === 'boolean') radio = value;
        document.body.classList.toggle('radio-active', radio); $('radio-banner').hidden = !radio; clearError('防護無線'); controls();
      }, error => { radioReady = false; controls(); report(error, '防護無線'); }));
      clock = createTickClock({ connection, onTick(value) { state = value; face.render(value); $('clock').textContent = formatTick(value.currentTick); controls(); },
        onStatus(status) { if (status.configured && !status.error) clearError('時計'); }, onError:error => report(error, '時計') });
      board = createBoard({ connection, onPosts(value) { posts = value; drawPosts(); }, onStatus(status) { boardStatus = status; controls(); }, onError:error => report(error, '掲示板') });
      await readyData;
      if (disposed || !catalog) return;
      ds = createDSInfo({ connection, catalog:catalog.dsCatalog, role:'dispatcher',
        onInfo(value) { records = value; drawRecords(); },
        onStatus(status) { dsStatus = status; if (status.ready) clearError('遅延・運休'); drawRecords(); }, onError:error => report(error, '遅延・運休') });
      controls();
    } catch (error) {
      clearTimeout(connectionTimeout); showConnection('disconnected');
      if (!scheduleReady) { scheduleReady = true; rejectScheduleFiles(error); }
      report(error, '接続'); controls();
    }
  })();
  async function dispose() {
    if (disposed) return; disposed = true; clearTimeout(connectionTimeout);
    window.removeEventListener('pagehide', onPageHide); window.removeEventListener('pageshow', onPageShow);
    clock?.dispose(); face.dispose(); board?.dispose(); ds?.dispose(); sound.dispose(); unsubs.splice(0).forEach(stop => stop());
    await connection?.close(); document.body.classList.remove('radio-active');
  }
  await Promise.all([readyData, readyConnection]);
  return { dispose, sound };
}

if (typeof document !== 'undefined') void mountDispatcherPage().catch(error => { document.getElementById('errors').textContent = error.message; });
