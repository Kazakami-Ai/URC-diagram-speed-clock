/** Planned positions only. DS records never change the timetable or position. */
import { createStationGraph, resolveTrainRoute, stationPath } from './station-graph.js';
import { createTrainCatalog } from './ds-info.js';

const edgeKey = (a, b) => [a, b].sort().join('/');
const isWaiting = stop => stop?.isPassWait === true || stop?.isPassingWait === true;
const includesPath = (whole, part) => whole.some((_, i) => part.every((id, j) => whole[i + j] === id));

export function createPositionCatalog({ stations, stationGraph, trainsDown, trainsUp, colors }) {
  if (stations?.version !== 'ver1.0' || stations.kind !== 'stations' || !Array.isArray(stations.data)) throw new TypeError('stations.jsonの形式が不正です。');
  if (colors?.version !== 'ver1.0' || colors.kind !== 'colors' || !colors.data || Array.isArray(colors.data) || typeof colors.data !== 'object' || Object.entries(colors.data).some(([name, color]) => !name || !/^#[0-9a-f]{6}$/i.test(color))) throw new TypeError('color.jsonの形式が不正です。');
  const dsCatalog = createTrainCatalog(trainsDown, trainsUp);
  const graph = createStationGraph(stationGraph, stations.data);
  const names = Object.fromEntries(stations.data.map(s => [s.id, s.name]));
  const types = Object.keys(colors.data), trains = [], paths = [];
  for (const direction of ['down', 'up']) {
    const data = (direction === 'down' ? trainsDown : trainsUp).data;
    for (const [trainId, train] of Object.entries(data)) {
      for (const stop of train.timetable) {
        for (const tick of [stop.arrTick, stop.depTick]) if (tick != null && (!Number.isInteger(tick) || tick < 0 || tick > 108000)) throw new TypeError(`${trainId}: 時刻が不正です。`);
      }
      const route = resolveTrainRoute(graph, train.timetable).map(r => ({ ...r, stop: r.stopIndex === null ? null : train.timetable[r.stopIndex] }));
      const intervals = [], events = [];
      let lastTime = -1;
      route.forEach((r, i) => {
        const stop = r.stop;
        if (!stop) return;
        for (const time of [stop.arrTick, stop.depTick]) if (time != null) {
          if (time < lastTime) throw new TypeError(`${trainId}: 時刻が逆行しています。`);
          lastTime = time;
        }
        const arrival = stop.arrTick ?? stop.depTick, departure = stop.depTick ?? stop.arrTick;
        if (arrival != null) events.push({ start: arrival, end: departure, index: i, waiting: isWaiting(stop) });
        const leave = stop.depTick ?? (stop.isPass ? stop.arrTick : null);
        if (leave == null) return;
        for (let j = i + 1; j < route.length; j++) {
          const next = route[j].stop;
          if (!next || (next.isPass && next.arrTick == null && next.depTick == null)) continue;
          const arrive = next.arrTick ?? (next.isPass ? next.depTick : null);
          if (arrive != null && arrive > leave) intervals.push({ start: leave, end: arrive, from: i, to: j, waiting: isWaiting(stop) || isWaiting(next) });
          break;
        }
      });
      const path = route.map(r => r.stationId);
      paths.push(direction === 'down' ? path : path.slice().reverse());
      trains.push({ direction, trainId, train, route, events, intervals, priority: types.indexOf(train.trainType), color: colors.data[train.trainType] ?? '#52677f', initial: Array.from(train.trainType || '列')[0] });
    }
  }
  // The graph has no named-line field. Use maximal actual routes, merging short workings.
  const unique = [];
  for (const path of paths.sort((a, b) => b.length - a.length)) if (path.length > 1 && !unique.some(p => includesPath(p, path) || includesPath(p, path.slice().reverse()))) unique.push(path);
  const covered = new Set(unique.flatMap(p => p.slice(1).map((id, i) => edgeKey(p[i], id))));
  // Preserve graph branches even when the current timetable has no service on them.
  for (const { from, to } of stationGraph.data.edges) {
    if (covered.has(edgeKey(from, to))) continue;
    const path = [from, to]; covered.add(edgeKey(from, to));
    for (const reverse of [false, true]) {
      if (reverse) path.reverse();
      while (graph.neighbors[path.at(-1)].length === 2) {
        const next = graph.neighbors[path.at(-1)].find(id => id !== path.at(-2));
        if (path.includes(next) || covered.has(edgeKey(path.at(-1), next))) break;
        covered.add(edgeKey(path.at(-1), next)); path.push(next);
      }
      if (reverse) path.reverse();
    }
    unique.push(path);
  }
  const lines = unique.map((stationIds, i) => ({ id: `line-${i}`, stationIds, name: `${names[stationIds[0]]} — ${names[stationIds.at(-1)]}` }));
  return { trains, lines, names, colors: colors.data, dsCatalog, stations: stations.data };
}

/** Build one trunk and branch-only rows from the station graph. */
export function createMonitorRoutes(catalog, stationGraph, configuredOrders = new Map()) {
  const stationList = catalog.stations;
  const graph = createStationGraph(stationGraph, stationList);
  const stationIds = stationGraph.data.stationIds;
  const terminals = stationIds.filter(id => graph.neighbors[id].length === 1);
  const candidates = [];
  for (let i = 0; i < terminals.length; i++) {
    for (let j = i + 1; j < terminals.length; j++) {
      try {
        const path = stationPath(graph, terminals[i], terminals[j]);
        candidates.push({ stationIds: path, length: path.length });
      } catch {}
    }
  }
  const routeName = path => (catalog.names[path[0]] || path[0]) + ' → ' + (catalog.names[path.at(-1)] || path.at(-1));
  candidates.sort((a, b) => b.length - a.length);
  const configuredTrunk = candidates.find(candidate => configuredOrders.get(routeName(candidate.stationIds)) === 0);
  let trunkPath = configuredTrunk?.stationIds ?? candidates[0]?.stationIds ?? catalog.lines[0]?.stationIds ?? stationIds;
  const hasDownPath = path => catalog.trains.some(train => train.direction === 'down' && includesPath(train.route.map(stop => stop.stationId), path));
  const hasDownReverse = path => catalog.trains.some(train => train.direction === 'down' && includesPath(train.route.map(stop => stop.stationId), path.slice().reverse()));
  if (!hasDownPath(trunkPath) && hasDownReverse(trunkPath)) trunkPath = trunkPath.slice().reverse();
  const trunkSet = new Set(trunkPath);
  const routes = [{ id: 'main', stationIds: trunkPath, name: routeName(trunkPath), label: '本線 ' + routeName(trunkPath), main: true,
    order: configuredOrders.get(routeName(trunkPath)) ?? 0 }];
  const stationById = new Map(stationList.map(station => [station.id, station]));
  for (const terminal of terminals) {
    if (trunkSet.has(terminal)) continue;
    const approaches = trunkPath.map(anchor => {
      try { return stationPath(graph, terminal, anchor); } catch { return null; }
    }).filter(Boolean).sort((a, b) => a.length - b.length);
    const approach = approaches[0];
    if (!approach || approach.length < 2) continue;
    const path = approach.slice().reverse();
    const name = routeName(path);
    routes.push({ id: 'branch-' + terminal, stationIds: path, name, label: '支線 ' + name, main: false,
      junctionId: path[0], order: configuredOrders.get(name) ?? 1 });
  }
  routes.sort((a, b) => b.order - a.order || Number(a.main) - Number(b.main) || a.name.localeCompare(b.name, 'ja'));
  return routes.map(route => ({ ...route,
    maxTracks: Math.max(1, ...route.stationIds.map(id => stationById.get(id)?.tracks?.length ?? 1)) }));
}

export function locateTrain(train, tick) {
  if (!Number.isInteger(tick) || tick < 0 || tick >= 108000) return null;
  const event = train.events.find(e => tick >= e.start && tick <= e.end);
  if (event) return { stationId: train.route[event.index].stationId, waiting: event.waiting };
  const interval = train.intervals.find(s => tick > s.start && tick < s.end);
  if (!interval) return null;
  const position = interval.from + (tick - interval.start) / (interval.end - interval.start) * (interval.to - interval.from);
  const index = Math.min(Math.floor(position), interval.to - 1);
  return { from: train.route[index].stationId, to: train.route[index + 1].stationId, fraction: position - index, waiting: interval.waiting };
}

/** Locate trains on the graph-derived trunk/branch rows for the horizontal monitor. */
export function getMonitorPositions(catalog, routes, tick, records = []) {
  const info = new Map(records.map(record => [record.direction + '/' + record.trainId, record]));
  const isEdgeOn = (route, from, to) => {
    const i = route.stationIds.indexOf(from);
    return i >= 0 && route.stationIds[i + 1] === to || i > 0 && route.stationIds[i - 1] === to;
  };
  const positions = [];
  for (const train of catalog.trains) {
    const point = locateTrain(train, tick);
    if (!point) continue;
    let route, position, stationId = '', trackNum = '';
    if (point.stationId) {
      const stopIndex = train.route.findIndex(stop => stop.stationId === point.stationId);
      const next = train.route[stopIndex + 1]?.stationId;
      const previous = train.route[stopIndex - 1]?.stationId;
      route = routes.find(candidate => next && isEdgeOn(candidate, point.stationId, next))
        ?? routes.find(candidate => previous && isEdgeOn(candidate, point.stationId, previous))
        ?? routes.find(candidate => candidate.stationIds.includes(point.stationId));
      if (!route) continue;
      position = route.stationIds.indexOf(point.stationId);
      stationId = point.stationId;
      trackNum = train.route[stopIndex]?.stop?.trackNum ?? '';
    } else {
      route = routes.find(candidate => isEdgeOn(candidate, point.from, point.to));
      if (!route) continue;
      const fromIndex = route.stationIds.indexOf(point.from);
      const toIndex = route.stationIds.indexOf(point.to);
      position = fromIndex + point.fraction * (toIndex - fromIndex);
    }
    const record = info.get(train.direction + '/' + train.trainId);
    positions.push({ ...train, routeId: route.id, route, position, stationId, trackNum,
      segmentKey: stationId ? '' : edgeKey(point.from, point.to), waiting: point.waiting,
      record, suspended: !!record?.suspended,
      annotation: record?.suspended ? '運休' : record?.delayed ? '+' + Number((record.delayTicks / 60).toFixed(6)) + '分' : '' });
  }
  return positions;
}

export function getLinePositions(catalog, line, tick, records = []) {
  const info = new Map(records.map(r => [`${r.direction}/${r.trainId}`, r]));
  const positions = [];
  for (const train of catalog.trains) {
    const point = locateTrain(train, tick);
    if (!point) continue;
    let position, group, increasing;
    if (point.stationId) {
      position = line.stationIds.indexOf(point.stationId);
      if (position < 0) continue;
      const r = train.route.findIndex(s => s.stationId === point.stationId);
      const next = train.route[r + 1]?.stationId, previous = train.route[r - 1]?.stationId;
      const nextIndex = line.stationIds.indexOf(next), previousIndex = line.stationIds.indexOf(previous);
      increasing = nextIndex >= 0 ? nextIndex > position : previousIndex >= 0 ? position > previousIndex : train.direction === 'down';
      group = `station/${point.stationId}`;
    } else {
      const from = line.stationIds.indexOf(point.from), to = line.stationIds.indexOf(point.to);
      if (from < 0 || to < 0 || Math.abs(from - to) !== 1) continue;
      position = from + point.fraction * (to - from); increasing = to > from;
      group = `edge/${edgeKey(point.from, point.to)}`;
    }
    const record = info.get(`${train.direction}/${train.trainId}`);
    positions.push({ ...train, position, group, increasing, waiting: point.waiting,
      annotation: record?.suspended ? '見合わせ' : record?.delayed ? `+${Number((record.delayTicks / 60).toFixed(6))}` : '', suspended: !!record?.suspended });
  }
  return positions;
}

/** Stable priority lanes for stations and blocks, with extra separation at boundaries. */
export function layoutPositions(positions, gap = 72) {
  const groups = new Map();
  for (const p of positions) {
    const key = `${p.direction}/${p.group}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const result = [];
  for (const group of [...groups.values()].sort((a, b) => a[0].position - b[0].position)) {
    group.sort((a, b) => Number(a.waiting) - Number(b.waiting) || b.priority - a.priority || a.trainId.localeCompare(b.trainId));
    let lane = 0;
    for (const p of group) {
      while (result.some(q => q.direction === p.direction && q.lane === lane && Math.abs(q.position - p.position) * gap < 52)) lane++;
      result.push({ ...p, lane }); lane++;
    }
  }
  return result;
}

export function searchTrains(trains, query) {
  const number = String(query).trim().normalize('NFKC').toUpperCase();
  return number ? trains.filter(({ train }) => String(train.trainNumber ?? '').normalize('NFKC').toUpperCase().includes(number)) : [];
}
