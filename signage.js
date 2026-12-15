/** 汎用電光掲示板。表示は予定ダイヤ順、共有時計と運行情報は既存モジュールから受信する。 */
import { createTickClock, DAY_TICKS, formatTick } from './tick.js';
import { createTrainCatalog, createDSInfo, validateRecord } from './ds-info.js';

const DIRECTIONS = ['up', 'down'];
const text = value => String(value ?? '').trim();
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const directionName = direction => direction === 'up' ? '上り' : '下り';
function envelope(json, kind) {
  if (json?.version !== 'ver1.0' || json.kind !== kind) throw new TypeError(`ver1.0 / ${kind}形式が必要です。`);
  return json.data;
}
export function createSignageData({ stations, trainsUp, trainsDown, colors }) {
  const master = envelope(stations, 'stations');
  if (!Array.isArray(master) || !master.length) throw new TypeError('駅マスターが空か不正です。');
  const ids = new Set();
  const stationList = master.map(station => {
    if (!text(station.id) || ids.has(station.id) || !text(station.name) || !Array.isArray(station.tracks) ||
        !station.tracks.length || station.tracks.some(t => typeof t !== 'string' || !t.trim()) ||
        new Set(station.tracks).size !== station.tracks.length) throw new TypeError('駅ID・駅名・番線配列が不正です。');
    ids.add(station.id);
    return Object.freeze({ ...station, tracks: Object.freeze([...station.tracks]) });
  });
  const colorMap = envelope(colors, 'colors');
  if (!object(colorMap) || Object.values(colorMap).some(c => !/^#[0-9a-f]{6}$/i.test(c)))
    throw new TypeError('種別色は#RRGGBBで指定してください。');
  // ds-infoと同じ契約で時刻・内部IDを検証し、購読用カタログも共有する。
  const dsCatalog = createTrainCatalog(trainsDown, trainsUp);
  const stationMap = new Map(stationList.map(s => [s.id, s]));
  const trains = Object.fromEntries(DIRECTIONS.map(direction => {
    const json = direction === 'up' ? trainsUp : trainsDown;
    return [direction, Object.freeze(Object.entries(json.data).map(([trainId, train]) => {
      const timetable = train.timetable.map(stop => {
        const station = stationMap.get(stop.stationId);
        if (!station || (stop.trackNum !== null && !station.tracks.includes(stop.trackNum)))
          throw new TypeError(`${direction}/${trainId}: 駅・番線参照が不正です。`);
        return Object.freeze({ ...stop });
      });
      return Object.freeze({ ...train, direction, trainId, timetable: Object.freeze(timetable) });
    }))];
  }));
  return Object.freeze({ stations: Object.freeze(stationList), trains: Object.freeze(trains),
    colors: Object.freeze({ ...colorMap }), dsCatalog });
}

/** UTF-8: up/down=方面。[駅ID/番線名] > [駅ID] > 共通値の順で優先。 */
export function parseSignageSettings(source = '') {
  const result = { up: '', down: '', stations: Object.create(null) };
  let section = result;
  for (const [index, raw] of source.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const heading = /^\[([A-Za-z0-9_-]+)(?:\/([^\]\r\n]+))?\]$/.exec(line);
    if (heading) {
      const station = result.stations[heading[1]] ??= Object.create(null);
      if (heading[2] !== undefined) {
        const track = heading[2].trim();
        if (!track) throw new TypeError(`setting.txt ${index + 1}行目: 番線名が空です。`);
        station.tracks ??= Object.create(null);
        section = station.tracks[track] ??= Object.create(null);
      } else section = station;
      continue;
    }
    const entry = /^(up|down)\s*[:=]\s*(.*)$/.exec(line);
    if (!entry) throw new TypeError(`setting.txt ${index + 1}行目: up=方面 または down=方面で指定してください。`);
    section[entry[1]] = entry[2].trim();
  }
  return result;
}
export function getSignageHeading(settings, stationId, track, directions) {
  const station = settings.stations?.[stationId];
  return directions.map(direction => {
    const destination = station?.tracks?.[track]?.[direction] ?? station?.[direction] ?? settings[direction] ?? '';
    return directionName(direction) + (destination ? `　${destination}` : '');
  }).join(' ／ ');
}
export async function loadSignageData({ baseURL = './', fetcher = globalThis.fetch, onWarning = console.warn } = {}) {
  const url = name => `${baseURL.replace(/\/?$/, '/')}${name}`;
  const json = async name => {
    const response = await fetcher(url(name));
    if (!response.ok) throw new Error(`${name}を取得できません (${response.status})。`);
    return response.json();
  };
  const [stations, trainsUp, trainsDown, colors, settings] = await Promise.all([
    json('stations.json'), json('trains_up.json'), json('trains_down.json'), json('color.json'),
    (async () => {
      const response = await fetcher(url('setting.txt'));
      if (response.status === 404) return parseSignageSettings();
      if (!response.ok) throw new Error(`setting.txtを取得できません (${response.status})。`);
      try { return parseSignageSettings(await response.text()); }
      catch (error) { onWarning(error); return parseSignageSettings(); }
    })()
  ]);
  return { data: createSignageData({ stations, trainsUp, trainsDown, colors }), settings };
}
export function getStationChoices(data) {
  return data.stations.flatMap(station => {
    const choices = [];
    for (let index = 0; index < station.tracks.length; index += 2) {
      const tracks = station.tracks.slice(index, index + 2);
      choices.push({ key: `${station.id}:${index / 2}`, stationId: station.id, stationName: station.name,
        tracks, label: `${station.name}　${tracks.join('・')}` });
    }
    return choices;
  });
}
export function formatSignageDeparture(tick) {
  if (tick === null) return '―';
  if (!Number.isInteger(tick) || tick < 0 || tick > DAY_TICKS) throw new RangeError('発車tick範囲外');
  return `${String(Math.floor(tick / 3600)).padStart(2, '0')}:${String(Math.floor(tick / 60) % 60).padStart(2, '0')}`;
}
export function getTypePresentation(train, stop, colors) {
  if (stop.isPass === true) return { label: '通過', foreground: '#ff402c', background: '#000000' };
  const color = colors[text(train.trainType)] ?? '#000000';
  const rgb = color.slice(1).match(/../g).map(c => parseInt(c, 16));
  // 明色は元の色を文字に回して黒地にする。暗色は指定色の背景＋白文字。
  const bright = (rgb[0] + rgb[1] + rgb[2]) / 3 >= 160;
  return { label: text(train.trainType), foreground: bright ? color : '#ffffff', background: bright ? '#000000' : color };
}
export function getRemarks(stop, info) {
  const remarks = [];
  if (info?.suspended === 1) remarks.push({ text: '見合わせ', color: '#ff402c' });
  else if (info?.delayed === 1) remarks.push({ text: `${Number((info.delayTicks / 60).toFixed(2))}分遅れ`, color: '#ffad26' });
  if (stop.isPassingWait === true) remarks.push({ text: '待避', color: '#ffffff' });
  if (stop.isfirst === true) remarks.push({ text: '始発', color: '#ffffff' });
  return remarks;
}
export function selectSignageRows(data, stationId, tracks, direction = null) {
  const stationName = data.stations.find(station => station.id === stationId)?.name;
  // stationType=TERMINALは駅の形状。列車の終点はdestinationで判定し、中間駅止まりも除外する。
  return (direction ? [direction] : DIRECTIONS).flatMap(d => data.trains[d]
    .filter(train => !stationName || text(train.destination) !== text(stationName)).flatMap(train =>
    train.timetable.flatMap((stop, stopIndex) => stop.stationId === stationId && tracks.includes(stop.trackNum)
      ? [{ train, stop, direction: d, trainId: train.trainId, stopIndex, departureTick: stop.depTick }] : [])))
    .sort((a, b) => (a.departureTick ?? Infinity) - (b.departureTick ?? Infinity) ||
      a.direction.localeCompare(b.direction) || a.trainId.localeCompare(b.trainId) || a.stopIndex - b.stopIndex);
}
export function findNextDeparture(rows, currentTick) {
  if (currentTick === null) return -1;
  if (!Number.isInteger(currentTick) || currentTick < 0 || currentTick >= DAY_TICKS) throw new RangeError('現在tick範囲外');
  return rows.findIndex(row => row.departureTick !== null && row.departureTick > currentTick);
}

const CSS = `
.ps-signage{font-family:Arial,"BIZ UDPGothic","Yu Gothic",Meiryo,sans-serif;color:#080808;--row-height:28px;box-sizing:border-box;width:100%;padding:12px clamp(12px,3.1vw,50px) 20px;background:#fff}
.ps-signage *{box-sizing:border-box}.ps-signage button,.ps-signage select{font:inherit}.ps-signage button{cursor:pointer;border:0}.ps-signage button:focus-visible,.ps-signage select:focus-visible,.ps-signage .sg-scroll:focus-visible{outline:3px solid #169dff;outline-offset:2px}
.ps-signage .sg-header{display:grid;grid-template-columns:1fr auto 1fr;gap:18px;align-items:center;border-bottom:3px solid #16a5f4;padding:0 8px 5px}
.ps-signage .sg-station{font-weight:400;font-size:clamp(24px,4.8vw,68px);line-height:1.1;margin:0;overflow-wrap:anywhere}.ps-signage .sg-subtitle{font-size:clamp(12px,1.65vw,22px);margin:3px 0 0}.ps-signage .sg-clock{font-size:clamp(30px,7vw,110px);font-weight:400;font-variant-numeric:tabular-nums;white-space:nowrap;line-height:1}
.ps-signage .sg-select-button{justify-self:end;background:#dac9ff;border-radius:30px;padding:6px 13px;font-size:clamp(14px,1.65vw,24px);white-space:nowrap}.ps-signage .sg-status{margin:6px 0 12px;text-align:right;font-size:13px;min-height:18px}.ps-signage .sg-status::before{content:'';display:inline-block;width:12px;height:12px;border-radius:50%;background:#aaa;margin-right:5px;vertical-align:-1px}.ps-signage .sg-status[data-ready=true]::before{background:linear-gradient(#31ff22,#009300);box-shadow:0 0 1px #008500}
.ps-signage .sg-boards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:clamp(16px,3.1vw,50px)}.ps-signage .sg-boards[data-single=true]{grid-template-columns:minmax(0,1fr)}
.ps-signage .sg-panel{min-width:0;background:#333;border-radius:6px;overflow:hidden;padding-bottom:5px;--row-height:28px;--font-size:15px;font-size:var(--font-size)}
.ps-signage .sg-panel-heading{display:flex;align-items:center;gap:8px;min-height:calc(var(--row-height) + 4px);color:#fff}.ps-signage .sg-track{align-self:stretch;display:flex;align-items:center;padding:3px 8px;background:#ff7900;border-radius:5px;white-space:nowrap;font-size:1.25em}.ps-signage .sg-direction{flex:1;min-width:0;font-size:1.15em;line-height:1.25;overflow-wrap:anywhere}.ps-signage .sg-set{background:#d5d5d5;color:#000;border-radius:6px;padding:2px 9px;margin-right:4px;font-size:1.1em}
.ps-signage .sg-columns,.ps-signage .sg-row{display:grid;grid-template-columns:15fr 23fr 21fr 12fr 8fr 21fr;align-items:stretch}.ps-signage .sg-columns{color:#c8c8c8;background:#222;font-size:.76em;line-height:1.6;text-align:center}.ps-signage .sg-columns span{white-space:nowrap}
.ps-signage .sg-scroll{height:calc(var(--row-height) * var(--visible-rows));overflow-y:auto;overflow-x:hidden;background:#000;touch-action:pan-y;overscroll-behavior:contain;cursor:grab;scrollbar-width:none;overflow-anchor:none}.ps-signage .sg-scroll::-webkit-scrollbar{display:none}.ps-signage .sg-scroll[data-dragging=true]{cursor:grabbing;user-select:none}
.ps-signage .sg-row{position:relative;height:var(--row-height);color:#fff;background:#000;border-bottom:2px solid #303030;font-variant-numeric:tabular-nums}.ps-signage .sg-cell{display:flex;align-items:center;justify-content:center;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 2px}.ps-signage .sg-cell:first-child{justify-content:flex-start;padding-left:7px}.ps-signage .sg-cell span{overflow:hidden;text-overflow:ellipsis}.ps-signage[data-overflow=allow] .sg-cell{position:relative;z-index:1;overflow:visible}.ps-signage[data-overflow=allow] .sg-cell span{position:relative;z-index:1;overflow:visible;text-overflow:clip}.ps-signage .sg-row::after{content:'';position:absolute;inset:0;z-index:0;pointer-events:none}.ps-signage .sg-row[data-past=true]::after{background:rgba(150,150,150,.23)}.ps-signage .sg-row[data-next=true]::after{background:rgba(255,125,27,.23)}.ps-signage .sg-remark{font-size:1em}.ps-signage .sg-empty{height:var(--row-height);color:#aaa;display:flex;align-items:center;justify-content:center;font-size:.9em}.ps-signage .sg-note{font-size:12px;color:#666;margin:8px 0 0}.ps-signage .sg-error{color:#b00020;white-space:pre-wrap}
.ps-signage dialog{max-width:min(560px,calc(100vw - 28px));width:100%;border:0;border-radius:12px;padding:24px;box-shadow:0 8px 50px #0004}.ps-signage dialog::backdrop{background:#0006}.ps-signage dialog h2{margin-top:0;font-size:22px}.ps-signage dialog select{width:100%;padding:10px;margin:10px 0 20px}.ps-signage .sg-dialog-actions{display:flex;gap:12px;justify-content:flex-end}.ps-signage .sg-dialog-actions button{padding:8px 16px;border-radius:20px;background:#eee}.ps-signage .sg-dialog-actions button[type=submit]{background:#dac9ff}
@media(max-width:700px){.ps-signage .sg-header{grid-template-columns:1fr auto;gap:10px}.ps-signage .sg-clock{grid-row:2;grid-column:1 / -1;text-align:center;font-size:52px}.ps-signage .sg-boards{grid-template-columns:minmax(0,1fr);gap:18px}.ps-signage .sg-station{font-size:30px}.ps-signage .sg-status{font-size:12px}.ps-signage .sg-direction{font-size:1.05em}.ps-signage .sg-track{font-size:1.1em}}
`;

/** 通信なしでも使える表示部。左・右に1番線ずつ、両方向の列車を混在表示。 */
export function mountSignage({ root, data, settings = parseSignageSettings(), visibleRows = 6, nextRow = 3,
  initialChoice = null, onSelectionChange = () => {}, fontScale = 1, allowOverflow = false } = {}) {
  if (!root?.ownerDocument) throw new TypeError('描画先rootが必要です。');
  if (!Number.isInteger(visibleRows) || !Number.isInteger(nextRow) || nextRow < 1 || visibleRows < nextRow)
    throw new RangeError('表示行数と次発の行番号が不正です。');
  const doc = root.ownerDocument, win = doc.defaultView;
  const el = (tag, className = '', content = '') => { const n = doc.createElement(tag); n.className = className; n.textContent = content; return n; };
  const shell = el('section', 'ps-signage');
  shell.style.setProperty('--visible-rows', visibleRows);
  const style = el('style', '', CSS), header = el('header', 'sg-header'), identity = el('div');
  const stationTitle = el('h1', 'sg-station', '駅を選択'), subtitle = el('p', 'sg-subtitle', '汎用電光掲示板');
  identity.append(stationTitle, subtitle);
  const clockFace = el('time', 'sg-clock', '--:--:--'), choose = el('button', 'sg-select-button', '駅選択');
  choose.type = 'button'; header.append(identity, clockFace, choose);
  const status = el('p', 'sg-status', '模型時計・運行情報 待ち'), boards = el('div', 'sg-boards');
  const note = el('p', 'sg-note', 'ドラッグ・スクロールで移動 ／ SETで次発を3行目へ');
  note.textContent = `ドラッグ・スクロールで移動 ／ SETで次発を${nextRow}行目へ`;
  const errorBox = el('p', 'sg-error'); errorBox.setAttribute('role', 'alert');
  const dialog = el('dialog'), form = el('form'), dialogTitle = el('h2', '', '駅・番線を選択');
  form.method = 'dialog'; const label = el('label', '', '表示する駅と番線');
  const select = el('select'); select.setAttribute('aria-label', '表示する駅と番線'); label.append(select);
  const choices = getStationChoices(data);
  for (const choice of choices) { const option = el('option', '', choice.label); option.value = choice.key; select.append(option); }
  const actions = el('div', 'sg-dialog-actions'), cancel = el('button', '', '閉じる'), apply = el('button', '', '表示する');
  cancel.type = 'button'; apply.type = 'submit'; actions.append(cancel, apply); form.append(dialogTitle, label, actions); dialog.append(form);
  shell.append(style, header, status, boards, note, errorBox, dialog); root.append(shell);
  let panels = [], currentTick = null, info = new Map(), selected = null, disposed = false, phase = 0, timer;
  let displayFontScale = 1, textOverflowAllowed = false;
  function setDisplayOptions({ fontScale = displayFontScale, allowOverflow = textOverflowAllowed } = {}) {
    if (!Number.isFinite(fontScale) || fontScale < .75 || fontScale > 1.5)
      throw new RangeError('サイネージの文字サイズは75～150%で指定してください。');
    if (typeof allowOverflow !== 'boolean') throw new TypeError('サイネージのはみ出し設定が不正です。');
    displayFontScale = fontScale; textOverflowAllowed = allowOverflow;
    panels.forEach(panel => sizePanel(panel, panel.element.getBoundingClientRect().width));
    shell.dataset.overflow = allowOverflow ? 'allow' : 'clip';
  }
  setDisplayOptions({ fontScale, allowOverflow });
  function restartRemarks() {
    phase = 0; win.clearInterval(timer);
    timer = win.setInterval(() => { phase++; panels.forEach(remarkUpdate); }, 2000);
    panels.forEach(remarkUpdate);
  }
  function align(panel) {
    const next = findNextDeparture(panel.rows, currentTick);
    // 先頭2行・末尾3行の空きにより、先頭・最終の列車も必ず3行目になる。
    panel.scroll.scrollTop = (next >= 0 ? next : currentTick === null ? 0 : Math.max(0, panel.rows.length - 1)) * panel.rowHeight;
  }
  function remarkUpdate(panel) {
    panel.cells.forEach(({ row, remark }) => {
      const remarks = getRemarks(row.stop, info.get(`${row.direction}/${row.trainId}`));
      const value = remarks.length ? remarks[phase % remarks.length] : null;
      remark.firstChild.textContent = value?.text ?? ''; remark.style.color = value?.color ?? '#fff';
      remark.title = remarks.map(r => r.text).join(' / ');
    });
  }
  function tickUpdate(panel, force = false) {
    const next = findNextDeparture(panel.rows, currentTick);
    panel.cells.forEach(({ row, element }, index) => {
      element.dataset.next = String(index === next);
      element.dataset.past = String(currentTick !== null && row.departureTick !== null && row.departureTick <= currentTick);
      if (index === next) element.setAttribute('aria-current', 'true'); else element.removeAttribute('aria-current');
    });
    if (panel.following && (next !== panel.lastNext || force)) align(panel);
    panel.lastNext = next;
    panel.set.title = currentTick === null ? '模型時計の取得待ち' : next < 0 ? 'この運行日の次発はありません' : `次発を${nextRow}行目へ`;
  }
  function sizePanel(panel, width) {
    const oldHeight = panel.rowHeight, logicalTop = panel.scroll.scrollTop / oldHeight;
    const mobile = win.innerWidth <= 700;
    const heightLimit = Math.max(30, (win.innerHeight - panel.element.getBoundingClientRect().top - 36) / (visibleRows + 1));
    const desired = mobile ? Math.min(42, Math.max(30, width / 9.5))
      : Math.min(88, width / 8, Math.max(width / 9.5, (win.innerHeight - 180) / (visibleRows + 2)));
    panel.rowHeight = Math.max(30, Math.min(desired, mobile ? Infinity : heightLimit));
    panel.element.style.setProperty('--row-height', `${panel.rowHeight}px`);
    const fontSize = (mobile ? Math.max(11, Math.min(19, width / 25)) : Math.max(16, Math.min(32, width / 23))) * displayFontScale;
    panel.element.style.setProperty('--font-size', fontSize + 'px');
    panel.before.style.height = `${(nextRow - 1) * panel.rowHeight}px`;
    panel.after.style.height = `${(visibleRows - nextRow) * panel.rowHeight}px`;
    if (panel.following) align(panel); else panel.scroll.scrollTop = logicalTop * panel.rowHeight;
  }
  const resizeObserver = new win.ResizeObserver(entries => {
    for (const entry of entries) {
      const panel = panels.find(p => p.element === entry.target);
      if (panel) sizePanel(panel, entry.contentRect.width);
    }
  });
  const onWindowResize = () => panels.forEach(panel => sizePanel(panel, panel.element.getBoundingClientRect().width));
  win.addEventListener('resize', onWindowResize);
  function buildPanel(tracks, direction = null) {
    const rows = selectSignageRows(data, selected.stationId, tracks, direction);
    const directions = direction ? [direction] : DIRECTIONS.filter(d => rows.some(r => r.direction === d));
    const panel = { rows, cells: [], following: true, lastNext: null, rowHeight: 28 };
    panel.element = el('section', 'sg-panel');
    const title = el('div', 'sg-panel-heading'), track = el('span', 'sg-track', tracks.join('・'));
    const destination = el('span', 'sg-direction', getSignageHeading(settings, selected.stationId, tracks[0], directions.length ? directions : DIRECTIONS));
    panel.set = el('button', 'sg-set', 'SET'); panel.set.type = 'button';
    panel.set.setAttribute('aria-label', `${tracks.join('・')} ${directions.map(directionName).join('・')} 次発へ戻す`);
    title.append(track, destination, panel.set);
    const table = el('div'); table.setAttribute('role', 'table'); table.setAttribute('aria-label', `${selected.stationName} ${tracks.join('・')} 発車案内`);
    const columns = el('div', 'sg-columns'); columns.setAttribute('role', 'row');
    for (const title of ['列車番号', '種別', '行き先', '発車時刻', '両数', '備考']) {
      const cell = el('span', '', title); cell.setAttribute('role', 'columnheader'); columns.append(cell);
    }
    panel.scroll = el('div', 'sg-scroll'); panel.scroll.tabIndex = 0; panel.scroll.setAttribute('role', 'rowgroup');
    panel.scroll.setAttribute('aria-label', '列車一覧。上下キーまたはスクロールで移動、SETで次発に戻ります');
    panel.before = el('div'); panel.after = el('div');
    panel.before.setAttribute('aria-hidden', 'true'); panel.after.setAttribute('aria-hidden', 'true');
    panel.before.style.height = `${(nextRow - 1) * panel.rowHeight}px`;
    panel.after.style.height = `${(visibleRows - nextRow) * panel.rowHeight}px`;
    panel.scroll.append(panel.before);
    for (const row of rows) {
      const element = el('div', 'sg-row'); element.setAttribute('role', 'row');
      element.dataset.trainId = row.trainId; element.dataset.direction = row.direction;
      const type = getTypePresentation(row.train, row.stop, data.colors);
      const values = [text(row.train.trainNumber) || row.trainId, type.label, text(row.train.destination),
        formatSignageDeparture(row.departureTick), row.train.carCount == null ? '―' : `${row.train.carCount}両`, ''];
      const cells = values.map(value => { const cell = el('div', 'sg-cell'); cell.setAttribute('role', 'cell');
        cell.append(el('span', '', value)); cell.title = value; element.append(cell); return cell; });
      cells[1].style.color = type.foreground; cells[1].style.backgroundColor = type.background;
      cells[2].title = `${directionName(row.direction)} ${text(row.train.destination)}`;
      cells[5].classList.add('sg-remark');
      panel.cells.push({ row, element, remark: cells[5] }); panel.scroll.append(element);
    }
    if (!rows.length) panel.scroll.append(el('div', 'sg-empty', '該当する列車はありません'));
    panel.scroll.append(panel.after); table.append(columns, panel.scroll); panel.element.append(title, table);
    panel.set.addEventListener('click', () => { panel.following = true; tickUpdate(panel, true); });
    const manual = () => { panel.following = false; };
    panel.scroll.addEventListener('wheel', manual, { passive: true });
    panel.scroll.addEventListener('touchstart', manual, { passive: true });
    panel.scroll.addEventListener('keydown', event => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) manual(); });
    let drag = null;
    panel.scroll.addEventListener('pointerdown', event => {
      manual(); if (event.pointerType !== 'mouse' || event.button !== 0) return;
      drag = { y: event.clientY, top: panel.scroll.scrollTop, id: event.pointerId };
      panel.scroll.setPointerCapture(event.pointerId); panel.scroll.dataset.dragging = 'true'; event.preventDefault();
      panel.scroll.focus({ preventScroll: true });
    });
    panel.scroll.addEventListener('pointermove', event => { if (drag) panel.scroll.scrollTop = drag.top + drag.y - event.clientY; });
    const endDrag = () => { drag = null; panel.scroll.dataset.dragging = 'false'; };
    panel.scroll.addEventListener('pointerup', endDrag); panel.scroll.addEventListener('pointercancel', endDrag);
    panel.scroll.addEventListener('lostpointercapture', endDrag);
    return panel;
  }
  function setSelection(key) {
    if (disposed) return;
    const choice = choices.find(c => c.key === key); if (!choice) throw new RangeError('駅・番線の候補がありません。');
    resizeObserver.disconnect(); selected = choice; select.value = key;
    stationTitle.textContent = choice.stationName; subtitle.textContent = `${choice.tracks.join('・')}ホーム画面`;
    panels = choice.tracks.map(t => buildPanel([t]));
    boards.dataset.single = String(panels.length === 1); boards.replaceChildren(...panels.map(p => p.element));
    restartRemarks();
    for (const panel of panels) { tickUpdate(panel, true); resizeObserver.observe(panel.element); }
    onSelectionChange({ ...choice, tracks: [...choice.tracks] });
  }
  choose.addEventListener('click', () => dialog.showModal()); cancel.addEventListener('click', () => dialog.close());
  form.addEventListener('submit', event => { event.preventDefault(); setSelection(select.value); dialog.close(); });
  if (initialChoice !== null) setSelection(initialChoice);
  return Object.freeze({
    setSelection, setDisplayOptions,
    getSelection: () => selected ? { ...selected, tracks: [...selected.tracks] } : null,
    setTick(state) {
      if (disposed) return;
      const tick = typeof state === 'number' ? state : state?.currentTick ?? null;
      findNextDeparture([], tick); currentTick = tick;
      clockFace.textContent = tick === null ? '--:--:--' : formatTick(tick);
      panels.forEach(p => tickUpdate(p));
    },
    setInfo(records) {
      if (disposed) return;
      const next = new Map();
      for (const record of records) {
        if (!DIRECTIONS.includes(record.direction) || !text(record.trainId)) throw new TypeError('運行情報の方向・列車IDが不正です。');
        const valid = validateRecord({ stationKey: record.stationKey, delayed: record.delayed, suspended: record.suspended, delayTicks: record.delayTicks });
        next.set(`${record.direction}/${record.trainId}`, valid);
      }
      info = next; restartRemarks();
    },
    setStatus(message, ready = false) { if (!disposed) { status.textContent = message; status.dataset.ready = String(ready); } },
    setError(error) { if (!disposed) errorBox.textContent = error ? error.message ?? String(error) : ''; },
    reset() { if (!disposed) panels.forEach(p => { p.following = true; tickUpdate(p, true); }); },
    dispose() { if (disposed) return; disposed = true; win.clearInterval(timer); resizeObserver.disconnect(); win.removeEventListener('resize', onWindowResize); dialog.close(); shell.remove(); }
  });
}

/** 接続を共有して時計とds-infoを購読。読込・描画のみでFirebaseには書き込まない。 */
export function connectSignage({ view, data, connection, clockFactory = createTickClock, infoFactory = createDSInfo } = {}) {
  let clock, service, clockStatus = {}, infoStatus = {};
  const report = () => {
    const ready = clockStatus.connected && clockStatus.configured && infoStatus.connected && infoStatus.ready;
    const message = ready ? '接続済み' : !clockStatus.connected || !infoStatus.connected ? '未接続・再接続待ち'
      : !clockStatus.configured ? '模型時計の設定待ち' : '運行情報の取得待ち';
    view.setStatus(message, !!ready);
  };
  try {
    service = infoFactory({ connection, catalog: data.dsCatalog, role: 'reader', onInfo: records => view.setInfo(records),
      onStatus: status => { infoStatus = status; report(); }, onError: error => view.setError(error) });
    clock = clockFactory({ connection, onTick: state => view.setTick(state), onReset: () => view.reset(),
      onStatus: status => { clockStatus = status; report(); }, onError: error => view.setError(error) });
  } catch (error) { clock?.dispose(); service?.dispose(); throw error; }
  return Object.freeze({ dispose() { clock.dispose(); service.dispose(); } });
}
