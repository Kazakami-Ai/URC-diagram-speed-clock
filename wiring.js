/** P-System 配線図・番線点灯表示。Firebaseと時計は呼出側で共有する。 */
import { SPEEDS, DAY_TICKS } from './tick.js';
export const HIGHLIGHT_SECONDS = 5;
export const BLINK_PERIOD_MS = 500;
const keyOf = (stationId, trackNum) => JSON.stringify([stationId, trackNum]);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const point = value => value && Number.isFinite(value.x) && Number.isFinite(value.y);
function check(condition, message) { if (!condition) throw new TypeError(message); }
function freezeTree(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freezeTree); Object.freeze(value); }
  return value;
}

/** 全駅を検証し、入力を変更せず不変データを返す。 */
export function createWiringCatalog(json) {
  check(json?.version === 'ver1.0' && json.kind === 'wiring', '配線JSONはversion=ver1.0、kind=wiringが必要です。');
  check(json.data?.coordinateUnit === 'grid' && Array.isArray(json.data.stations) && json.data.stations.length > 0, 'grid座標と駅配列が必要です。');
  const ids = new Set();
  const stations = json.data.stations.map(station => {
    check(station && nonempty(station.id) && !ids.has(station.id) && nonempty(station.name), '駅ID・駅名が不正または重複しています。');
    ids.add(station.id);
    const fail = message => station.id + ': ' + message;
    check(Number.isInteger(station.D) && station.D >= 1 && station.D <= 30 && typeof station.flip === 'boolean', fail('D・flipが不正です。'));
    check(Array.isArray(station.nodes) && Array.isArray(station.tracks) && Array.isArray(station.stationTracks) && station.stationTracks.length > 0, fail('ノード・線路・番線配列が必要です。'));
    check(station.nodes.length <= 255 && station.tracks.length + station.stationTracks.length <= 255, fail('ノード・Track数の上限255を超えています。'));
    const nodes = new Map();
    for (const node of station.nodes) {
      check(node && nonempty(node.id) && !nodes.has(node.id) && point(node) && ['station_endpoint', 'junction', 'external'].includes(node.type), fail('ノードのID・座標・種別が不正です。'));
      nodes.set(node.id, { id: node.id, x: node.x, y: node.y, type: node.type });
    }
    const trackIds = new Set(), names = new Set();
    function track(value, isStation, index) {
      check(value && nonempty(value.id) && !trackIds.has(value.id) && value.type === (isStation ? 'station_track' : 'track'), fail('TrackのID・種別が不正です。'));
      trackIds.add(value.id);
      const a = nodes.get(value.from), b = nodes.get(value.to), cps = value.controlPoints ?? [];
      check(a && b && value.from !== value.to && Array.isArray(cps) && [0, 2].includes(cps.length) && cps.every(point), fail('線路端点・制御点が不正です。'));
      const result = { id: value.id, type: value.type, from: value.from, to: value.to, controlPoints: cps.map(p => ({ x: p.x, y: p.y })) };
      if (isStation) {
        check(nonempty(value.name) && value.name === value.trackNum && !names.has(value.trackNum) && value.platformIndex === index + 1, fail('番線名・trackNum・platformIndexが不正または重複しています。'));
        check(a.y === b.y && a.x !== b.x && cps.length === 0 && Number.isFinite(value.length) && value.length >= 2, fail('station_trackは水平直線で指定してください。'));
        names.add(value.trackNum);
        Object.assign(result, { name: value.name, trackNum: value.trackNum, platformIndex: value.platformIndex, length: value.length });
      }
      return result;
    }
    const stationTracks = station.stationTracks.map((value, i) => track(value, true, i));
    const tracks = station.tracks.map(value => track(value, false));
    // 生成GUIと同様、homeOptionsがある場合はそれを正本とする。
    const sourceHomes = station.homeOptions ?? station.homes ?? [];
    check(Array.isArray(sourceHomes), fail('ホーム配列が不正です。'));
    const positions = new Set();
    const homes = sourceHomes.map(home => {
      check(home && Number.isInteger(home.position) && home.position >= 0 && home.position <= stationTracks.length && !positions.has(home.position) && typeof home.enabled === 'boolean' && Number.isFinite(home.length) && home.length >= 2, fail('ホーム位置・長さ・有効設定が不正です。'));
      positions.add(home.position);
      return { position: home.position, length: home.length, enabled: home.enabled };
    }).filter(home => home.enabled);
    return { id: station.id, name: station.name, D: station.D, flip: station.flip, nodes: [...nodes.values()], stationTracks, tracks, homes };
  });
  return freezeTree({ stations });
}
export async function loadWiringCatalog({ url = './wiring.json', fetcher = globalThis.fetch } = {}) {
  const response = await fetcher(url);
  if (!response.ok) throw new Error(url + ': HTTP ' + response.status);
  return createWiringCatalog(await response.json());
}

/** DOM・タイマー非依存。受信絶対tick + speed*5で終了。 */
export function createWiringHighlights({ catalog, onChange = () => {} }) {
  const known = new Set(catalog.stations.flatMap(station => station.stationTracks.map(track => keyOf(station.id, track.trackNum))));
  const active = new Map();
  let previous = null;
  const clear = () => { if (active.size) { active.clear(); onChange(); } };
  return Object.freeze({
    onOrder(event) {
      if (!event || !['approach', 'departure'].includes(event.type) || !known.has(keyOf(event.stationId, event.trackNum))) return false;
      check(SPEEDS.includes(event.speed) && Number.isSafeInteger(event.emittedAbsoluteTick) && Number.isSafeInteger(event.emittedAbsoluteTick + event.speed * HIGHLIGHT_SECONDS), '命令に有効なspeed・emittedAbsoluteTickが必要です。');
      const key = keyOf(event.stationId, event.trackNum), old = active.get(key);
      if (old && ((event.eventId && event.eventId === old.eventId) || event.emittedAbsoluteTick < old.startTick)) return false;
      active.set(key, Object.freeze({ stationId: event.stationId, trackNum: event.trackNum, eventId: event.eventId,
        startTick: event.emittedAbsoluteTick, endTick: event.emittedAbsoluteTick + event.speed * HIGHLIGHT_SECONDS }));
      onChange(); return true;
    },
    onTick(state) {
      check(state && SPEEDS.includes(state.speed) && Number.isSafeInteger(state.absoluteTick) && Number.isSafeInteger(state.anchorRealTime) && Number.isSafeInteger(state.dayIndex) && Number.isInteger(state.currentTick) && state.currentTick >= 0 && state.currentTick < DAY_TICKS && state.absoluteTick === state.dayIndex * DAY_TICKS + state.currentTick, 'tick.jsのstate全体が必要です。');
      if (previous && (previous.speed !== state.speed || previous.anchorRealTime !== state.anchorRealTime)) clear();
      previous = state;
      let changed = false;
      for (const [key, entry] of active) if (state.absoluteTick >= entry.endTick) { active.delete(key); changed = true; }
      if (changed) onChange();
    },
    onReset(event) { if (['initial', 'settings-changed'].includes(event?.reason)) { clear(); previous = null; } },
    getActive: () => [...active.values()], clear,
    expire(stationId, trackNum, entry) {
      const key = keyOf(stationId, trackNum);
      if (active.get(key) === entry) { active.delete(key); onChange(); }
    }
  });
}

/** 曲線はJSONの三次Bezier。ノード自体は描かない。 */
export function layoutWiringStation(station) {
  const sx = 26, sy = Math.max(14, 32 / station.D);
  const nodes = new Map(station.nodes.map(node => [node.id, { x: node.x * sx, y: node.y * sy }]));
  const bounds = [];
  const include = (x, y) => bounds.push({ x, y });
  const lines = [...station.tracks, ...station.stationTracks].map(track => {
    const a = nodes.get(track.from), b = nodes.get(track.to);
    const cps = track.controlPoints.map(p => ({ x: p.x * sx, y: p.y * sy }));
    [a, b, ...cps].forEach(p => include(p.x, p.y));
    return { id: track.id, d: 'M ' + a.x + ' ' + a.y + (cps.length ? ' C ' + cps[0].x + ' ' + cps[0].y + ' ' + cps[1].x + ' ' + cps[1].y + ' ' + b.x + ' ' + b.y : ' L ' + b.x + ' ' + b.y) };
  });
  const labels = station.stationTracks.map(track => {
    const a = nodes.get(track.from), b = nodes.get(track.to), x = (a.x + b.x) / 2;
    const width = Math.max(24, [...track.name].reduce((sum, ch) => sum + (/[^\x00-\x7f]/.test(ch) ? 17 : 10), 14));
    const left = Math.min(a.x, b.x, x - width / 2) - 7, right = Math.max(a.x, b.x, x + width / 2) + 7;
    include(left, a.y - 18); include(right, a.y + 18);
    return { trackNum: track.trackNum, name: track.name, x, y: a.y, width, left, right };
  });
  const homes = station.homes.map(home => {
    const n = station.stationTracks.length, pos = home.position, direction = station.flip ? -1 : 1;
    const yAt = i => nodes.get(station.stationTracks[i].from).y;
    const y = pos === 0 ? yAt(0) - direction * station.D * sy / 2 : pos === n ? yAt(n - 1) + direction * station.D * sy / 2 : (yAt(pos - 1) + yAt(pos)) / 2;
    const height = station.D * sy * .44, width = home.length * sx;
    include(0, y - height / 2); include(width, y + height / 2);
    return { x: 0, y: y - height / 2, width, height };
  });
  const minX = Math.min(...bounds.map(p => p.x)), maxX = Math.max(...bounds.map(p => p.x));
  const minY = Math.min(...bounds.map(p => p.y)), maxY = Math.max(...bounds.map(p => p.y));
  const width = Math.max(850, maxX - minX + 58), height = Math.max(152, maxY - minY + 32);
  return { lines, labels, homes, width, height, viewBox: [(minX + maxX - width) / 2, (minY + maxY - height) / 2, width, height].join(' ') };
}

const CSS = `
.ps-wiring{position:relative;background:#fff;color:#111;border-top:3px solid #00a6f4;font-family:Arial,'Yu Gothic',Meiryo,sans-serif;padding:0 0 10px;isolation:isolate}
.ps-wiring .ps-wiring-status{display:flex;justify-content:flex-end;align-items:center;gap:3px;height:29px;padding:3px 8px;font-size:15px;line-height:20px;box-sizing:border-box}
.ps-wiring .ps-wiring-lamp{width:19px;height:19px;border-radius:50%;display:inline-block;background:radial-gradient(circle at 35% 25%,#ff8b8b 0%,#ed1111 45%,#c00000 100%);box-shadow:inset 0 0 1px #888}
.ps-wiring .ps-wiring-status[data-connected="true"] .ps-wiring-lamp{background:radial-gradient(circle at 35% 25%,#65ff46 0%,#00c000 45%,#009900 100%)}
.ps-wiring .ps-wiring-scroll{overflow:auto}
.ps-wiring svg{display:block;width:100%;min-width:640px;height:auto}
.ps-wiring .ps-wiring-rail{fill:none;stroke:#494949;stroke-width:3.5;stroke-linecap:butt}
.ps-wiring .ps-wiring-home{fill:#d6d6d6}
.ps-wiring .ps-wiring-badge{fill:#005580}
.ps-wiring .ps-wiring-label{fill:white;font-size:17px;text-anchor:middle;dominant-baseline:central}
.ps-wiring .ps-wiring-highlight{fill:none;stroke:#f77b00;stroke-width:3;visibility:hidden;pointer-events:none}
.ps-wiring .ps-wiring-highlight[data-active="true"]{visibility:visible;animation:ps-wiring-blink 500ms steps(1,end) infinite}
@keyframes ps-wiring-blink{0%,100%{opacity:1}50%{opacity:0}}
`;

/** orderを渡すと全駅・上下を購読。containerは配線図専用要素。 */
export function createWiringDisplay({ container, catalog, stationId = catalog.stations[0]?.id, order } = {}) {
  check(container?.ownerDocument && typeof container.replaceChildren === 'function', '配線図のcontainer要素が必要です。');
  const doc = container.ownerDocument;
  const stations = new Map(catalog.stations.map(station => [station.id, station]));
  check(stations.has(stationId), '表示対象の駅IDが見つかりません。');
  const root = doc.createElement('section'); root.className = 'ps-wiring';
  const style = doc.createElement('style'); style.textContent = CSS;
  const status = doc.createElement('div'); status.className = 'ps-wiring-status'; status.setAttribute('role', 'status');
  const lamp = doc.createElement('span'); lamp.className = 'ps-wiring-lamp'; lamp.setAttribute('aria-hidden', 'true');
  const statusText = doc.createElement('span'); status.append(lamp, statusText);
  const scroll = doc.createElement('div'); scroll.className = 'ps-wiring-scroll';
  root.append(style, status, scroll); container.replaceChildren(root);
  const frames = new Map(), timers = new Map(), win = doc.defaultView;
  let disposed = false, unsubscribe = () => {}, selected = stationId, visibleTracks = null;
  function svgElement(tag, attrs, text) {
    const element = doc.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
    if (text !== undefined) element.textContent = text;
    return element;
  }
  const highlights = createWiringHighlights({ catalog, onChange: refresh });
  function refresh() {
    if (disposed) return;
    const active = new Map(highlights.getActive().map(entry => [keyOf(entry.stationId, entry.trackNum), entry]));
    for (const [key, pending] of timers) if (active.get(key) !== pending.entry) { win.clearTimeout(pending.timer); timers.delete(key); }
    // 時計通知の停止・逆行時にも現実の5秒を超えて点灯を残さない。
    for (const [key, entry] of active) if (!timers.has(key)) timers.set(key, { entry, timer: win.setTimeout(() => highlights.expire(entry.stationId, entry.trackNum, entry), HIGHLIGHT_SECONDS * 1000) });
    for (const [trackNum, frame] of frames) {
      const entry = visibleTracks === null || visibleTracks.has(trackNum) ? active.get(keyOf(selected, trackNum)) : null;
      frame.setAttribute('data-active', String(Boolean(entry)));
      frame.parentNode.setAttribute('aria-label', trackNum + (entry ? '・命令受信、強調表示中' : ''));
    }
  }
  function render() {
    const station = stations.get(selected), layout = layoutWiringStation(station);
    const svg = svgElement('svg', { viewBox: layout.viewBox, width: layout.width, height: layout.height, role: 'img', 'aria-label': station.name + ' 配線図', 'data-station-id': selected });
    for (const home of layout.homes) svg.append(svgElement('rect', { ...home, class: 'ps-wiring-home' }));
    for (const line of layout.lines) svg.append(svgElement('path', { d: line.d, class: 'ps-wiring-rail' }));
    frames.clear();
    for (const label of layout.labels) {
      const group = svgElement('g', { 'data-track-num': label.trackNum });
      const frame = svgElement('rect', { x: label.left, y: label.y - 17, width: label.right - label.left, height: 34, class: 'ps-wiring-highlight', 'data-active': 'false' });
      group.append(frame, svgElement('rect', { x: label.x - label.width / 2, y: label.y - 12, width: label.width, height: 24, rx: 6, class: 'ps-wiring-badge' }),
        svgElement('text', { x: label.x, y: label.y, class: 'ps-wiring-label' }, label.name));
      frames.set(label.trackNum, frame); svg.append(group);
    }
    scroll.replaceChildren(svg); refresh();
  }
  function onStatus(value) {
    if (disposed) return;
    const connected = value?.connected === true;
    status.dataset.connected = String(connected); statusText.textContent = connected ? '接続済み' : '未接続';
  }
  const api = Object.freeze({
    setStation(id) { if (disposed) return; check(stations.has(id), '表示対象の駅IDが見つかりません。'); selected = id; visibleTracks = null; render(); },
    setTracks(trackNums) {
      if (disposed) return;
      const available = new Set(stations.get(selected).stationTracks.map(track => track.trackNum));
      check(Array.isArray(trackNums) && trackNums.every(trackNum => typeof trackNum === 'string' && available.has(trackNum)) && new Set(trackNums).size === trackNums.length, '表示対象の番線が不正です。');
      visibleTracks = new Set(trackNums); refresh();
    },
    onOrder(event) { return disposed ? false : highlights.onOrder(event); },
    onTick(state) { if (!disposed) highlights.onTick(state); },
    onReset(event) { if (!disposed) highlights.onReset(event); },
    onStatus, getActive: highlights.getActive,
    dispose() {
      if (disposed) return;
      disposed = true; unsubscribe();
      for (const pending of timers.values()) win.clearTimeout(pending.timer);
      timers.clear(); highlights.clear(); root.remove();
    }
  });
  onStatus({ connected: false }); render();
  try { if (order) unsubscribe = order.subscribe(api.onOrder); }
  catch (error) { api.dispose(); throw error; }
  return api;
}
