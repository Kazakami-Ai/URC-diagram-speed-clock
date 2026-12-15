/** 着発命令。DOM・Firebase・タイマーに依存しないES module。 */
import { DAY_TICKS, SPEEDS, mod } from './tick.js';
import { createStationGraph, resolveTrainRoute } from './station-graph.js';
import { validateRecord } from './ds-info.js';

const DIRECTIONS = ['down', 'up'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validTick = value => Number.isSafeInteger(value) && value >= 0 && value <= DAY_TICKS;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function unwrap(json, kind, array = false) {
  if (json?.version !== 'ver1.0' || json.kind !== kind ||
      !(array ? Array.isArray(json.data) : isObject(json.data))) {
    throw new TypeError(`${kind}: ver1.0形式のdataが必要です。`);
  }
  return json.data;
}

function freezeTree(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freezeTree);
    Object.freeze(value);
  }
  return value;
}

function trainRoute(graph, train, direction, trainId) {
  try { return resolveTrainRoute(graph, train.timetable); }
  catch (error) { throw new TypeError(`${direction}/${trainId}: ${error.message}`, { cause: error }); }
}

/** 元JSONとstopIndexを保持し、別途グラフ上の実経路を作成する。 */
export function createOrderCatalog({ stations, stationGraph, trainsDown, trainsUp, audioDown, audioUp }) {
  const stationList = unwrap(stations, 'stations', true).map(station => {
    if (!isObject(station) || typeof station.id !== 'string' || !station.id ||
        typeof station.name !== 'string') throw new TypeError('駅ID・駅名が不正です。');
    return { id: station.id, name: station.name };
  });
  const stationIds = new Set(stationList.map(station => station.id));
  if (stationIds.size !== stationList.length) throw new TypeError('駅IDが重複しています。');
  const graph = createStationGraph(stationGraph, stationList);
  for (const station of stationList) station.stationType = graph.stationTypes[station.id];
  const catalog = { stations: stationList, graph, trains: {}, audio: {} };
  for (const [direction, trainJSON, audioJSON] of [
    ['down', trainsDown, audioDown], ['up', trainsUp, audioUp]
  ]) {
    const trains = unwrap(trainJSON, 'trains');
    catalog.trains[direction] = Object.entries(trains).map(([trainId, train]) => {
      if (!trainId || !isObject(train) || !Array.isArray(train.timetable)) {
        throw new TypeError(`${direction}/${trainId}: timetableが不正です。`);
      }
      return { trainId, trainNumber: String(train.trainNumber ?? trainId),
        timetable: train.timetable.map((stop, index) => {
          if (!isObject(stop) || !stationIds.has(stop.stationId)) {
            throw new TypeError(`${direction}/${trainId}/${index}: 未知の駅です。`);
          }
          return { stationId: stop.stationId, trackNum: stop.trackNum ?? null,
            depTick: stop.depTick ?? null };
        }), route: trainRoute(graph, train, direction, trainId) };
    });
    const audio = unwrap(audioJSON, 'audio');
    const entries = [];
    for (const [stationId, byTrain] of Object.entries(audio)) {
      if (!stationIds.has(stationId) || !isObject(byTrain)) {
        throw new TypeError(`${direction}/${stationId}: 音声の駅参照が不正です。`);
      }
      const trainEntries = [];
      for (const [trainId, sounds] of Object.entries(byTrain)) {
        if (!Object.hasOwn(trains, trainId) || !isObject(sounds)) {
          throw new TypeError(`${direction}/${stationId}/${trainId}: 音声の列車参照が不正です。`);
        }
        const lengths = {};
        for (const type of ['approach', 'departure']) {
          if (!Object.hasOwn(sounds, type)) continue;
          const tick = sounds[type]?.tick;
          if (!Number.isSafeInteger(tick) || tick < 0 || tick > DAY_TICKS) {
            throw new TypeError(`${direction}/${stationId}/${trainId}/${type}: 音源長tickが不正です。`);
          }
          lengths[type] = tick;
        }
        trainEntries.push([trainId, lengths]);
      }
      entries.push([stationId, Object.fromEntries(trainEntries)]);
    }
    catalog.audio[direction] = Object.fromEntries(entries);
  }
  return freezeTree(catalog);
}

export async function loadOrderCatalog({ stationURL = './stations.json', graphURL = './station_graph.json',
  downURL = './trains_down.json', upURL = './trains_up.json',
  audioDownURL = './audio_down.json', audioUpURL = './audio_up.json',
  fetcher = globalThis.fetch } = {}) {
  const values = await Promise.all([stationURL, downURL, upURL, audioDownURL, audioUpURL, graphURL].map(async url => {
    const response = await fetcher(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return response.json();
  }));
  const [stations, trainsDown, trainsUp, audioDown, audioUp, stationGraph] = values;
  return createOrderCatalog({ stations, stationGraph, trainsDown, trainsUp, audioDown, audioUp });
}

/** 200tickの比較はspeedで換算しない。音声tickもそのまま使用する。 */
export function calculateOrderTiming({ depTick, previousDepTick = null,
  departureTicks, approachTicks, speed }) {
  if (!validTick(depTick) || !SPEEDS.includes(speed) ||
      ![departureTicks, approachTicks].every(value => Number.isSafeInteger(value) && value >= 0 && value <= DAY_TICKS)) {
    throw new TypeError('着発時刻・音源長・speedが不正です。');
  }
  const departureTick = depTick - departureTicks;
  let approachTick = null, approachRule = 'no-previous-departure';
  if (validTick(previousDepTick)) {
    const end = previousDepTick + approachTicks;
    if (end > departureTick) {
      approachTick = depTick - departureTicks - approachTicks;
      approachRule = 'overlap-limit';
    } else if (departureTick - end >= 200) {
      approachTick = depTick - departureTicks - approachTicks - 10 * speed;
      approachRule = 'early-limit';
    } else {
      approachTick = previousDepTick;
      approachRule = 'previous-departure';
    }
  }
  return Object.freeze({ departureTick, approachTick, approachRule });
}

/** 全駅・上下別の1運行日分の予約。負の開始tickも前運行日の命令として保持。 */
export function buildOrderSchedule(catalog, speed, records = []) {
  const changes = new Map();
  for (const record of records) {
    if (!DIRECTIONS.includes(record.direction) || typeof record.trainId !== 'string' || !record.trainId) {
      throw new TypeError('運行情報の方向・列車IDが不正です。');
    }
    changes.set(`${record.direction}/${record.trainId}`, validateRecord({ stationKey: record.stationKey,
      delayed: record.delayed, suspended: record.suspended, delayTicks: record.delayTicks }));
  }
  if (!SPEEDS.includes(speed)) throw new TypeError('speedが不正です。');
  const commands = [], diagnostics = [];
  for (const direction of DIRECTIONS) {
    for (const train of catalog.trains[direction]) {
      const change = changes.get(`${direction}/${train.trainId}`);
      if (change?.suspended === 1) {
        diagnostics.push({ direction, trainId: train.trainId, code: 'suspended', message: '運休により未実行命令を省略。' });
        continue;
      }
      const delayTicks = change?.delayed === 1 ? change.delayTicks : 0;
      const timetable = train.timetable;
      train.route.forEach((routeStop, routeIndex, route) => {
        const stopIndex = routeStop.stopIndex;
        if (stopIndex === null) return; // 実経路上の未収録駅の時刻は補完しない。
        const stop = timetable[stopIndex];
        // 終着判定をdepTick検証より先に行う。1駅列車も終着。
        if (routeIndex === route.length - 1) return;
        const context = { direction, trainId: train.trainId, stationId: stop.stationId, stopIndex };
        if (!validTick(stop.depTick)) {
          diagnostics.push({ ...context, code: 'invalid-departure', message: '有効なdepTickがないため着発命令を省略。' });
          return;
        }
        const lengths = catalog.audio[direction][stop.stationId]?.[train.trainId] ?? {};
        const departureTicks = lengths.departure ?? 0, approachTicks = lengths.approach ?? 0;
        const previous = route[routeIndex - 1];
        const previousStationId = previous?.stationId ?? null;
        const nextStationId = route[routeIndex + 1]?.stationId ?? null;
        const previousDepTick = previous?.stopIndex != null ? timetable[previous.stopIndex].depTick : null;
        const timing = calculateOrderTiming({ depTick: stop.depTick, previousDepTick,
          departureTicks, approachTicks, speed });
        const add = (type, scheduledTick, timingRule, audioTicks) => {
          const audioAvailable = Object.hasOwn(lengths, type);
          const plannedScheduledTick = scheduledTick;
          scheduledTick += delayTicks;
          if (!Number.isSafeInteger(scheduledTick)) throw new RangeError('遅延後の命令tickが安全整数範囲外です。');
          commands.push({ ...context, type, trainNumber: train.trainNumber, trackNum: stop.trackNum,
            plannedScheduledTick, delayTicks, depTick: stop.depTick, previousStationId, nextStationId, previousDepTick, scheduledTick,
            triggerTick: mod(scheduledTick, DAY_TICKS), dayOffset: Math.floor(scheduledTick / DAY_TICKS),
            audioTicks, audioAvailable, timingRule });
          if (!audioAvailable) diagnostics.push({ ...context, type, code: 'missing-audio',
            message: '音声未設定のため音源長0tickで通知。' });
        };
        add('departure', timing.departureTick, 'departure-minus-audio', departureTicks);
        if (routeIndex === 0) return;
        if (timing.approachTick === null) {
          diagnostics.push({ ...context, code: 'missing-previous-departure',
            message: '直前駅の有効なdepTickがないため接近命令を省略。' });
        } else add('approach', timing.approachTick, timing.approachRule, approachTicks);
      });
    }
  }
  commands.sort((a, b) => a.triggerTick - b.triggerTick || compare(a.stationId, b.stationId) ||
    compare(a.direction, b.direction) || compare(a.trainId, b.trainId) ||
    a.stopIndex - b.stopIndex || compare(a.type, b.type));
  return freezeTree({ speed, commands, diagnostics });
}

/** 同じインスタンスを共有してsubscribeする。Firebaseへの命令送受信は行わない。 */
export function createOrderEngine({ catalog, onOrder, onError = console.error } = {}) {
  let schedule = null, previous = null, highWater = null, disposed = false;
  const listeners = new Set(), executed = new Set();
  let info = [], infoKey = '[]';
  function setInfo(records) {
    if (disposed) return;
    if (!Array.isArray(records)) throw new TypeError('運行情報は配列で指定してください。');
    const next = records.map(r => ({ direction: r.direction, trainId: r.trainId,
      stationKey: r.stationKey, delayed: r.delayed, suspended: r.suspended, delayTicks: r.delayTicks }))
      .sort((a, b) => compare(`${a.direction}/${a.trainId}`, `${b.direction}/${b.trainId}`));
    const key = JSON.stringify(next);
    if (key === infoKey) return;
    // 完全な検証・再計算が成功してから差し替え、処理済み位置と命令IDは維持する。
    const updated = buildOrderSchedule(catalog, schedule?.speed ?? SPEEDS[0], next);
    info = next; infoKey = key;
    if (schedule) schedule = updated;
  }
  function subscribe(callback, { stationId, direction } = {}) {
    if (disposed) throw new Error('orderは破棄済みです。');
    if (typeof callback !== 'function' ||
        (stationId !== undefined && !catalog.stations.some(station => station.id === stationId)) ||
        (direction !== undefined && !DIRECTIONS.includes(direction))) {
      throw new TypeError('購読関数・駅ID・方向が不正です。');
    }
    const listener = { callback, stationId, direction };
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  if (onOrder) subscribe(onOrder);

  function onTick(state) {
    if (disposed) return [];
    if (!state || !validTick(state.currentTick) || state.currentTick === DAY_TICKS ||
        !Number.isSafeInteger(state.dayIndex) || !Number.isSafeInteger(state.absoluteTick) ||
        state.absoluteTick !== state.dayIndex * DAY_TICKS + state.currentTick ||
        !SPEEDS.includes(state.speed) || !Number.isSafeInteger(state.anchorRealTime)) {
      throw new TypeError('tick.jsの有効なstateが必要です。');
    }
    const changed = !previous || previous.speed !== state.speed || previous.anchorRealTime !== state.anchorRealTime;
    if (!schedule || schedule.speed !== state.speed) schedule = buildOrderSchedule(catalog, state.speed, info);
    if (changed) { highWater = null; executed.clear(); }
    const current = state.absoluteTick;
    // 初回は現在tickだけ。通常は通過区間、長時間休止後は直近1実秒分だけ。
    const lower = highWater === null ? current - 1 : Math.max(highWater, current - state.speed);
    previous = state;
    highWater = highWater === null ? current : Math.max(highWater, current);
    const due = [];
    if (current > lower) {
      for (const command of schedule.commands) {
        const occurrenceDay = Math.floor((current - command.triggerTick) / DAY_TICKS);
        const scheduledAbsoluteTick = occurrenceDay * DAY_TICKS + command.triggerTick;
        if (scheduledAbsoluteTick <= lower || scheduledAbsoluteTick > current) continue;
        const serviceDayIndex = occurrenceDay - command.dayOffset;
        const eventId = JSON.stringify([state.anchorRealTime, state.speed, serviceDayIndex,
          command.direction, command.trainId, command.stopIndex, command.type]);
        if (executed.has(eventId)) continue;
        executed.add(eventId);
        due.push(Object.freeze({ ...command, serviceDayIndex, scheduledAbsoluteTick,
          emittedTick: state.currentTick, emittedAbsoluteTick: current, dayIndex: state.dayIndex,
          speed: state.speed, lateTicks: current - scheduledAbsoluteTick,
          eventId }));
      }
    }
    due.sort((a, b) => a.scheduledAbsoluteTick - b.scheduledAbsoluteTick || compare(a.type, b.type));
    for (const event of due) {
      if (disposed) break;
      for (const listener of [...listeners]) {
        if (disposed) break;
        if (!listeners.has(listener) || (listener.stationId !== undefined && listener.stationId !== event.stationId) ||
            (listener.direction !== undefined && listener.direction !== event.direction)) continue;
        try { listener.callback(event); } catch (error) {
          // 1つの利用先の失敗で他の駅や利用先への命令を止めない。
          try { onError(error); } catch { /* エラー通知側の例外も配信を妨げない */ }
        }
      }
    }
    return due;
  }
  return Object.freeze({ subscribe, onTick, setInfo,
    onReset(event) {
      if (disposed) return;
      // 日越境はabsoluteTickで連続処理。時計補正による逆行でも二重通知しない。
      if (event?.reason === 'initial' || event?.reason === 'settings-changed') {
        previous = null; highWater = null; executed.clear();
      }
    },
    getSchedule: () => schedule,
    dispose() { disposed = true; listeners.clear(); executed.clear(); previous = null; highWater = null; }
  });
}
