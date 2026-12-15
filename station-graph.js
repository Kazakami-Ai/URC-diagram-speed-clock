/** 駅間の無向グラフ。駅マスター順・上下方向から接続を推測しない。 */
export function createStationGraph(json, stations) {
  const data = json?.data;
  if (json?.version !== 'ver1.0' || json.kind !== 'stationGraph' || !data ||
      !Array.isArray(data.stationIds) || !Array.isArray(data.edges)) {
    throw new TypeError('stationGraph: station_graph.json（ver1.0）が必要です。駅JSONタブで作成してください。');
  }
  const ids = new Set(stations.map(s => s.id));
  if (ids.size < 2 || data.stationIds.length !== ids.size || new Set(data.stationIds).size !== ids.size ||
      data.stationIds.some(id => !ids.has(id))) throw new TypeError('stationGraph: 全駅のIDを重複なく指定してください（2駅以上）。');
  const neighbors = Object.fromEntries([...ids].map(id => [id, []]));
  for (const edge of data.edges) {
    if (!edge || !ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to || neighbors[edge.from].includes(edge.to)) {
      throw new TypeError('stationGraph: 未知の駅・自己接続・重複接続は指定できません。');
    }
    neighbors[edge.from].push(edge.to); neighbors[edge.to].push(edge.from);
  }
  const seen = new Set(), pending = [data.stationIds[0]];
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id); pending.push(...neighbors[id].filter(n => !seen.has(n)));
  }
  if (seen.size !== ids.size) throw new TypeError('stationGraph: 孤立駅・分裂したグラフは保存・使用できません。');
  const stationTypes = Object.fromEntries([...ids].map(id => [id,
    neighbors[id].length === 1 ? 'TERMINAL' : neighbors[id].length === 2 ? 'REGULAR' : 'JUNCTION']));
  Object.values(neighbors).forEach(Object.freeze);
  return Object.freeze({ neighbors: Object.freeze(neighbors), stationTypes: Object.freeze(stationTypes) });
}

/** 直接接続を優先。省略駅を含む区間は経路が一意のときだけ補う。 */
export function stationPath(graph, from, to) {
  if (!Object.hasOwn(graph.neighbors, from) || !Object.hasOwn(graph.neighbors, to)) throw new TypeError('stationGraph: 未知の駅です。');
  if (from === to) return [from];
  if (graph.neighbors[from].includes(to)) return [from, to];
  // 一つの経路を探索し、その各辺を除いた代替経路があれば曖昧とする。
  const find = blocked => {
    const parents = new Map([[from, null]]), queue = [from];
    for (let i = 0; i < queue.length; i++) {
      const a = queue[i];
      for (const b of graph.neighbors[a]) {
        if (blocked && ((a === blocked[0] && b === blocked[1]) || (b === blocked[0] && a === blocked[1]))) continue;
        if (parents.has(b)) continue;
        parents.set(b, a); queue.push(b);
      }
    }
    if (!parents.has(to)) return null;
    const path = [];
    for (let id = to; id !== null; id = parents.get(id)) path.push(id);
    return path.reverse();
  };
  const path = find();
  if (!path) throw new TypeError(`stationGraph: ${from} → ${to} は未接続です。`);
  for (let i = 1; i < path.length; i++) if (find([path[i - 1], path[i]])) {
    throw new TypeError(`stationGraph: ${from} → ${to} の経路が複数あります。列車時刻表に経由駅を指定してください。`);
  }
  return path;
}

/** 時刻のある駅・停車駅を経由点とし、時刻なし通過行を実グラフに合わせる。 */
export function resolveTrainRoute(graph, timetable) {
  if (!timetable.length) return [];
  const byId = new Map();
  timetable.forEach((stop, index) => {
    if (!Object.hasOwn(graph.neighbors, stop.stationId) || byId.has(stop.stationId)) {
      throw new TypeError('stationGraph: 列車時刻表に未知の駅または重複駅があります。');
    }
    byId.set(stop.stationId, index);
  });
  const anchors = timetable.filter((s, i) => i === 0 || i === timetable.length - 1 ||
    s.isPass !== true || s.arrTick != null || s.depTick != null);
  const ids = [anchors[0].stationId];
  for (let i = 1; i < anchors.length; i++) {
    // 明示された時刻なし通過駅で有効な連続経路なら、それを保持（環状路線にも対応）。
    const start = byId.get(anchors[i - 1].stationId), end = byId.get(anchors[i].stationId);
    const given = timetable.slice(start, end + 1).map(s => s.stationId);
    const path = given.every((id, j) => j === 0 || graph.neighbors[given[j - 1]].includes(id))
      ? given : stationPath(graph, anchors[i - 1].stationId, anchors[i].stationId);
    ids.push(...path.slice(1));
  }
  if (new Set(ids).size !== ids.length) throw new TypeError('stationGraph: 列車経路が同じ駅を再訪します。折返し区間は列車を分けてください。');
  return ids.map(stationId => ({ stationId, stopIndex: byId.get(stationId) ?? null }));
}
