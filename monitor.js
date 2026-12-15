import { createTickClock, formatTick } from './tick.js';
import { createDSInfo } from './ds-info.js';
import { connectDispatcherFirebase } from './dispatcher-firebase.js';
import { firebaseConnectionConfig } from './firebase-config.js';
import { createPositionCatalog, createMonitorRoutes, getMonitorPositions } from './dispatcher-position.js';
import { formatScheduleFiles, loadScheduleJson, sameScheduleFiles, validateScheduleFiles } from './schedule-files.js';

const DEFAULT_LAYOUT = Object.freeze({
  cellMinWidth: 150,
  trackGap: 48,
  infoCardWidth: 106,
  infoFontSize: 12,
  infoLineHeight: 12,
  fontScale: 1,
  directionGap: 48,
  routeGap: 200,
  routeTop: 20,
  routeBottom: 20,
  overlapGap: 156
});
const TRAIN_ICON_WIDTH = 108;
const TRAIN_ICON_HEIGHT = 64;
const LAYOUT_LIMITS = Object.freeze({
  cellMinWidth: [100, 320],
  trackGap: [48, 180],
  infoCardWidth: [100, 240],
  infoFontSize: [7, 16],
  infoLineHeight: [8, 20],
  fontScale: [.7, 1.5],
  directionGap: [40, 240],
  routeGap: [100, 1200],
  routeTop: [0, 300],
  routeBottom: [0, 300],
  overlapGap: [100, 280]
});

async function loadMonitorData(scheduleFiles) {
  const names = ['stations', 'station_graph', 'color'];
  const [stations, stationGraph, colors, trainsDown, trainsUp, settingsText] = await Promise.all([
    ...names.map(async name => {
      const response = await fetch('./' + name + '.json', { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error(name + '.json: HTTP ' + response.status);
      return response.json();
    }),
    loadScheduleJson(scheduleFiles.trainsDown, 'trains'), loadScheduleJson(scheduleFiles.trainsUp, 'trains'),
    fetch('./monitor_setting.txt', { signal: AbortSignal.timeout(20000) }).then(response => {
      if (!response.ok) throw new Error('monitor_setting.txt: HTTP ' + response.status);
      return response.text();
    })
  ]);
  return { catalog: createPositionCatalog({ stations, stationGraph, trainsDown, trainsUp, colors }), stationGraph, settingsText };
}

function parseMonitorSettings(text) {
  const orders = new Map();
  const layout = {};
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const split = line.lastIndexOf('=');
    if (split < 1) throw new TypeError('monitor_setting.txt ' + (index + 1) + '行目: 「駅名 → 駅名=数字」で指定してください。');
    const name = line.slice(0, split).trim();
    const order = Number(line.slice(split + 1).trim());
    if (name.startsWith('@')) {
      const key = name.slice(1);
      const limits = LAYOUT_LIMITS[key];
      if (!limits || !Number.isFinite(order) || order < limits[0] || order > limits[1]) {
        throw new TypeError('monitor_setting.txt ' + (index + 1) + '行目: レイアウト値が範囲外か、未対応の項目です。');
      }
      layout[key] = order;
    } else {
      if (!name || !Number.isInteger(order)) throw new TypeError('monitor_setting.txt ' + (index + 1) + '行目: 路線名と整数の並び順が必要です。');
      orders.set(name, order);
    }
  }
  return { orders, layout: { ...DEFAULT_LAYOUT, ...layout } };
}

function normalizeTrack(value) {
  return String(value ?? '').normalize('NFKC').replace(/ホーム/g, '').replace(/番線/g, '番').replace(/[\s　]/g, '');
}

function trackIndex(station, trackNum) {
  const tracks = Array.isArray(station?.tracks) && station.tracks.length ? station.tracks : ['―'];
  const wanted = normalizeTrack(trackNum);
  let index = tracks.findIndex(track => normalizeTrack(track) === wanted);
  if (index >= 0) return index;
  const wantedNumber = wanted.match(/\d+(?:・\d+)?/);
  if (wantedNumber) {
    index = tracks.findIndex(track => normalizeTrack(track).match(/\d+(?:・\d+)?/)?.[0] === wantedNumber[0]);
    if (index >= 0) return index;
  }
  index = tracks.findIndex(track => wanted && (wanted.includes(normalizeTrack(track)) || normalizeTrack(track).includes(wanted)));
  return index >= 0 ? index : Math.floor((tracks.length - 1) / 2);
}

export async function mountMonitorPage({ connect = connectDispatcherFirebase, loadData = loadMonitorData } = {}) {
  const $ = id => document.getElementById(id);
  const el = (tag, text = '', className = '') => {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
  };
  const svgEl = (tag, attrs = {}, text) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const errors = new Map(), unsubs = [];
  let catalog, stationGraph, routes = [], connection, clock, ds, currentTick = null, records = [];
  let layout = { ...DEFAULT_LAYOUT };
  let connected = false, disposed = false, downRight = true, connectionTimeout;
  let resolveScheduleFiles, rejectScheduleFiles, scheduleReady = false, activeScheduleFiles = null, scheduleReloadPending = false;
  const scheduleFilesReady = new Promise((resolve, reject) => { resolveScheduleFiles = resolve; rejectScheduleFiles = reject; });
  try {
    const storedDirection = window.localStorage.getItem('p-system.monitor.downRight');
    if (storedDirection === 'false') downRight = false;
  } catch {}
  $('down-right').checked = downRight;
  $('down-right').setAttribute('aria-label', downRight ? '下りを左から右へ表示' : '下りを右から左へ表示');

  function applyFontScale() {
    const style = document.documentElement.style;
    const font = value => (value * layout.fontScale) + 'px';
    style.setProperty('--station-font-size', font(12));
    style.setProperty('--track-font-size', font(9));
    style.setProperty('--route-font-size', font(11));
    style.setProperty('--direction-font-size', font(10));
    style.setProperty('--marker-font-size', font(15));
    style.setProperty('--number-font-size', font(12));
    style.setProperty('--destination-font-size', font(11));
    style.setProperty('--group-font-size', font(10));
    style.setProperty('--meta-font-size', font(8));
  }
  applyFontScale();

  function report(error, key) {
    if (disposed) return;
    errors.set(key, key + '：' + (error?.message ?? error));
    $('errors').textContent = [...errors.values()].join('\n');
  }
  function clearError(key) {
    errors.delete(key);
    $('errors').textContent = [...errors.values()].join('\n');
  }
  function showConnection(state) {
    $('connection').dataset.state = state;
    $('connection-label').textContent = { connected: '接続済', connecting: '接続中', disconnected: '未接続' }[state];
  }
  function displayName(train) {
    const number = train.trainNumber || '列車番号未設定';
    const type = train.trainType || '';
    const destination = train.destination ? train.destination + '行' : '';
    return [number, type, destination].filter(Boolean).join(' ');
  }
  function groupChoiceName(position, index) {
    const train = position.train;
    const parts = ['列車 ' + (index + 1)];
    if (train.destination) parts.push(train.destination + '行');
    if (train.trainType) parts.push(train.trainType);
    if (train.operationNumber) parts.push('運用 ' + train.operationNumber);
    return parts.join(' / ');
  }
  function openTrain(position) {
    const train = position.train;
    const nameParts = [];
    if (String(train.trainName ?? '').trim()) nameParts.push(String(train.trainName).trim());
    if (String(train.trainNo ?? '').trim()) nameParts.push(String(train.trainNo).trim() + '号');
    const status = position.record?.suspended ? '運休' : position.record?.delayed
      ? '遅延 +' + Number((position.record.delayTicks / 60).toFixed(6)) + '分' : 'なし';
    const values = [
      ['列車番号', train.trainNumber || '―'],
      ['行き先', train.destination || '―'],
      ['運用', train.operationNumber || '―'],
      ['種別', train.trainType || '―'],
      ['列車名・号数', nameParts.join(' ') || '―'],
      ['両数', train.carCount == null || train.carCount === '' ? '―' : String(train.carCount) + '両'],
      ['遅延・運休', status]
    ];
    const list = $('train-details');
    list.replaceChildren(...values.map(([label, value]) => {
      const row = document.createElement('div'), term = el('dt', label), description = el('dd', value);
      row.append(term, description);
      return row;
    }));
    $('train-title').textContent = displayName(train);
    $('train-dialog').showModal();
  }
  function openGroup(group) {
    const choices = $('group-options');
    choices.replaceChildren(...group.map((position, index) => {
      const button = el('button', groupChoiceName(position, index), 'train-choice');
      button.type = 'button';
      button.addEventListener('click', () => {
        $('group-dialog').close();
        openTrain(position);
      });
      return button;
    }));
    $('group-dialog').showModal();
  }
  function trainLabel(position) {
    const train = position.train;
    const parts = [train.destination ? train.destination + '行' : '行き先未設定', train.trainType || '種別未設定'];
    if (position.annotation) parts.push(position.suspended ? '運休' : '遅延');
    return parts.join('・') + '・詳細を表示';
  }
  function infoLines(position) {
    const lines = [];
    if (position.record?.suspended) lines.push('運休');
    else if (position.record?.delayed) lines.push('遅延 +' + Number((position.record.delayTicks / 60).toFixed(6)) + '分');
    return lines;
  }
  function addTrainInfo(svg, position, x, y) {
    const lines = infoLines(position);
    if (!lines.length) return;
    const infoTop = y + TRAIN_ICON_HEIGHT / 2 + 10;
    const boxHeight = lines.length * layout.infoLineHeight + 5;
    svg.append(svgEl('rect', {
      x: x - layout.infoCardWidth / 2, y: infoTop - 8,
      width: layout.infoCardWidth, height: boxHeight, rx: 4, class: 'train-info-card'
    }));
    lines.forEach((text, index) => {
      const line = svgEl('text', {
        x, y: infoTop + index * layout.infoLineHeight,
        class: 'train-info' + (index === lines.length - 1 && position.annotation ? (position.suspended ? ' suspended' : ' delayed') : '')
      }, text);
      line.setAttribute('font-size', layout.infoFontSize * layout.fontScale);
      if (Array.from(text).length * layout.infoFontSize * layout.fontScale > layout.infoCardWidth - 10) {
        line.setAttribute('textLength', layout.infoCardWidth - 10);
        line.setAttribute('lengthAdjust', 'spacingAndGlyphs');
      }
      svg.append(line);
    });
  }
  function addTrainMarker(svg, position, x, y, grouped = null, stackOffset = 0) {
    const trains = grouped || [position];
    const centerY = y + stackOffset;
    const group = svgEl('g', {
      transform: 'translate(' + x + ' ' + centerY + ')',
      class: 'train-marker',
      tabindex: 0,
      role: 'button',
      'aria-label': grouped ? trains.length + '本の列車。選択して詳細を表示' : trainLabel(position),
      'data-train': grouped ? 'multiple' : position.direction + '/' + position.trainId
    });
    if (grouped) {
      group.append(svgEl('rect', { x: -13, y: -10, width: 28, height: 18, rx: 4, class: 'multiple-body', opacity: '.65' }));
      group.append(svgEl('rect', { x: -16, y: -12, width: 32, height: 20, rx: 4, class: 'multiple-body' }));
      group.append(svgEl('text', { x: 0, y: -2, class: 'multiple-count' }, '×' + trains.length));
      group.append(svgEl('text', { x: 0, y: 23, class: 'train-meta' }, '複数列車'));
      group.append(svgEl('title', {}, trains.length + '本の列車'));
    } else {
      const color = position.color || '#52677f';
      const hex = color.slice(1).match(/../g);
      const rgb = hex?.map(value => parseInt(value, 16)) ?? [82, 103, 127];
      const ink = rgb[0] * .299 + rgb[1] * .587 + rgb[2] * .114 > 155 ? '#17283e' : '#fff';
      group.append(svgEl('rect', {
        x: -TRAIN_ICON_WIDTH / 2, y: -TRAIN_ICON_HEIGHT / 2,
        width: TRAIN_ICON_WIDTH, height: TRAIN_ICON_HEIGHT, rx: 8, class: 'train-body', fill: color
      }));
      group.append(svgEl('text', { x: 0, y: -17, fill: ink, class: 'train-letter' }, position.initial || '列'));
      const trainNumber = String(position.train.trainNumber ?? '').trim() || '―';
      const number = svgEl('text', { x: 0, y: 3, fill: ink, class: 'train-number' }, trainNumber);
      if (Array.from(trainNumber).length > 8) {
        number.setAttribute('textLength', TRAIN_ICON_WIDTH - 14);
        number.setAttribute('lengthAdjust', 'spacingAndGlyphs');
      }
      group.append(number);
      const destination = String(position.train.destination ?? '').trim() || '―';
      const destinationLabel = svgEl('text', { x: 0, y: 23, fill: ink, class: 'train-destination' }, destination);
      if (Array.from(destination).length > 9) {
        destinationLabel.setAttribute('textLength', TRAIN_ICON_WIDTH - 12);
        destinationLabel.setAttribute('lengthAdjust', 'spacingAndGlyphs');
      }
      group.append(destinationLabel);
      group.append(svgEl('title', {}, trainLabel(position)));
    }
    const open = () => grouped ? openGroup(trains) : openTrain(position);
    group.addEventListener('click', open);
    group.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open();
      }
    });
    svg.append(group);
    if (!grouped) addTrainInfo(svg, position, x, centerY);
  }
  function setVisualSlots() {
    const trunk = routes.find(route => route.main) || routes[0];
    if (!trunk) return 0;
    trunk.visualSlots = trunk.stationIds.map((_, index) => downRight ? index : trunk.stationIds.length - 1 - index);
    for (const route of routes) {
      if (route === trunk) continue;
      const junction = trunk.stationIds.indexOf(route.junctionId);
      const start = junction < 0 ? trunk.visualSlots.at(-1) : trunk.visualSlots[junction];
      route.visualSlots = route.stationIds.map((_, index) => start + (downRight ? index : -index));
    }
    const values = routes.flatMap(route => route.visualSlots);
    const min = Math.min(...values), max = Math.max(...values);
    for (const route of routes) route.visualSlots = route.visualSlots.map(slot => slot - min);
    return max - min + 1;
  }
  function stationTrackPitch(trackCount) {
    const minimum = TRAIN_ICON_HEIGHT + layout.infoLineHeight + 11;
    return trackCount === 2 ? layout.directionGap * 2 : Math.max(layout.trackGap, minimum);
  }
  function stationX(route, index, cellWidth) {
    return 150 + route.visualSlots[index] * cellWidth + cellWidth / 2;
  }
  function routeX(route, position, cellWidth) {
    const bounded = Math.max(0, Math.min(route.stationIds.length - 1, position));
    const index = Math.floor(bounded), fraction = bounded - index;
    const left = stationX(route, index, cellWidth);
    const right = stationX(route, Math.min(index + 1, route.stationIds.length - 1), cellWidth);
    return left + (right - left) * fraction;
  }
  function renderPositions() {
    if (disposed || !catalog || !routes.length) return;
    const panel = $('monitor-panel'), svg = $('monitor-map');
    const slotCount = setVisualSlots();
    const cellWidth = Math.max(layout.cellMinWidth, Math.floor((panel.clientWidth - 198) / Math.max(1, slotCount)));
    const width = 150 + slotCount * cellWidth + 34;
    const rowLayout = new Map();
    let top = 18;
    const detailExtent = TRAIN_ICON_HEIGHT / 2 + 10 - 8 + layout.infoLineHeight + 5;
    const stackGap = (TRAIN_ICON_HEIGHT / 2 + detailExtent + 8) / 2;
    for (const route of routes) {
      const maxTracks = Math.max(1, route.maxTracks);
      const trackSpan = Math.max(0, ...route.stationIds.map(id => {
        const station = catalog.stations.find(item => item.id === id);
        const count = station?.tracks?.length || 1;
        return (count - 1) * stationTrackPitch(count) / 2;
      }));
      const topSpace = Math.max(trackSpan, layout.directionGap + stackGap) + layout.routeTop;
      const bottomSpace = Math.max(trackSpan + detailExtent, layout.directionGap + stackGap + detailExtent) + layout.routeBottom;
      const baseY = top + topSpace;
      const rowHeight = Math.max(layout.routeGap, topSpace + bottomSpace + 20);
      rowLayout.set(route.id, { top, rowHeight, baseY, trackSpan });
      top += rowHeight;
    }
    const height = top + 18;
    svg.setAttribute('width', width);
    svg.setAttribute('height', height);
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    svg.replaceChildren();

    for (const route of routes) {
      const row = rowLayout.get(route.id);
      const downY = row.baseY - layout.directionGap;
      const upY = row.baseY + layout.directionGap;
      svg.append(svgEl('line', {
        x1: stationX(route, 0, cellWidth), y1: downY,
        x2: stationX(route, route.stationIds.length - 1, cellWidth), y2: downY,
        class: 'direction-line'
      }));
      svg.append(svgEl('text', {
        x: 10, y: downY + 4, class: 'direction-label'
      }, '下り ' + (downRight ? '→' : '←')));
      svg.append(svgEl('text', {
        x: 10, y: upY + 4, class: 'direction-label'
      }, '上り ' + (downRight ? '←' : '→')));
      svg.append(svgEl('line', {
        x1: stationX(route, 0, cellWidth), y1: upY,
        x2: stationX(route, route.stationIds.length - 1, cellWidth), y2: upY,
        class: 'direction-line'
      }));
      const line = svgEl('line', {
        x1: stationX(route, 0, cellWidth), y1: row.baseY,
        x2: stationX(route, route.stationIds.length - 1, cellWidth), y2: row.baseY,
        class: 'route-line'
      });
      svg.append(line);
      const title = svgEl('text', { x: 10, y: row.baseY + 4, class: 'route-name' }, route.label || route.name);
      if ((route.label || route.name).length > 13) {
        title.setAttribute('textLength', 132);
        title.setAttribute('lengthAdjust', 'spacingAndGlyphs');
      }
      svg.append(title);
      for (let i = 0; i < route.stationIds.length; i++) {
        const id = route.stationIds[i];
        const station = catalog.stations.find(item => item.id === id) || { name: catalog.names[id] || id, tracks: ['―'] };
        const x = stationX(route, i, cellWidth);
        const stationName = svgEl('text', { x, y: row.baseY - row.trackSpan - 22, class: 'station-name' }, station.name || id);
        if (Array.from(station.name || id).length > 8) {
          stationName.setAttribute('textLength', Math.min(118, cellWidth - 8));
          stationName.setAttribute('lengthAdjust', 'spacingAndGlyphs');
        }
        svg.append(stationName);
        const tracks = Array.isArray(station.tracks) && station.tracks.length ? station.tracks : ['―'];
        const offset = stationTrackPitch(tracks.length);
        tracks.forEach((track, trackNo) => {
          const y = row.baseY + (trackNo - (tracks.length - 1) / 2) * offset;
          svg.append(svgEl('line', { x1: x - 3, y1: y, x2: x + 24, y2: y, class: 'track-line' }));
          const label = svgEl('text', { x: x - 7, y: y + 3, class: 'track-name' }, track);
          label.setAttribute('textLength', Math.min(58, Math.max(25, cellWidth * .44)));
          label.setAttribute('lengthAdjust', 'spacingAndGlyphs');
          svg.append(label);
        });
        svg.append(svgEl('circle', { cx: x, cy: row.baseY, r: 3.2, fill: '#fff', stroke: '#64798d', 'stroke-width': 1.5 }));
      }
    }

    const trunk = routes.find(route => route.main) || routes[0];
    if (trunk) {
      for (const route of routes.filter(item => !item.main && item.junctionId)) {
        const trunkIndex = trunk.stationIds.indexOf(route.junctionId);
        const branchIndex = route.stationIds.indexOf(route.junctionId);
        if (trunkIndex < 0 || branchIndex < 0) continue;
        const x = stationX(trunk, trunkIndex, cellWidth);
        const from = rowLayout.get(trunk.id).baseY;
        const to = rowLayout.get(route.id).baseY;
        svg.append(svgEl('line', { x1: x, y1: from, x2: x, y2: to, class: 'junction-connector' }));
      }
    }

    const positions = currentTick == null ? [] : getMonitorPositions(catalog, routes, currentTick, records);
    const trackByStation = new Map(catalog.stations.map(station => [station.id, station]));
    for (const position of positions.filter(item => item.stationId)) {
      const route = position.route;
      const index = route.stationIds.indexOf(position.stationId);
      const row = rowLayout.get(route.id);
      const station = trackByStation.get(position.stationId);
      const tracks = station?.tracks?.length ? station.tracks : ['―'];
      const selectedTrack = trackIndex(station, position.trackNum);
      const y = row.baseY + (selectedTrack - (tracks.length - 1) / 2) * stationTrackPitch(tracks.length);
      addTrainMarker(svg, position, stationX(route, index, cellWidth), y);
    }

    const blocks = new Map();
    for (const position of positions.filter(item => !item.stationId)) {
      const key = position.routeId + '/' + position.direction + '/' + position.segmentKey;
      if (!blocks.has(key)) blocks.set(key, []);
      blocks.get(key).push({ position, slot: routeX(position.route, position.position, cellWidth) });
    }
    for (const members of blocks.values()) {
      members.sort((a, b) => a.slot - b.slot);
      const clusters = [];
      for (const member of members) {
        const cluster = clusters.at(-1);
        if (cluster && Math.abs(member.slot - cluster.at(-1).slot) < layout.overlapGap) cluster.push(member);
        else clusters.push([member]);
      }
      for (const cluster of clusters) {
        const route = cluster[0].position.route;
        const row = rowLayout.get(route.id);
        const directionY = row.baseY + (cluster[0].position.direction === 'down' ? -layout.directionGap : layout.directionGap);
        if (cluster.length >= 3) {
          const middle = cluster.reduce((sum, item) => sum + item.slot, 0) / cluster.length;
          addTrainMarker(svg, cluster[0].position, middle, directionY, cluster.map(item => item.position));
        } else if (cluster.length === 2) {
          const centerX = (cluster[0].slot + cluster[1].slot) / 2;
          for (const [index, item] of cluster.entries()) {
            addTrainMarker(svg, item.position, centerX, directionY + (index === 0 ? -stackGap : stackGap));
          }
        } else {
          addTrainMarker(svg, cluster[0].position, cluster[0].slot, directionY);
        }
      }
    }
    $('position-count').textContent = currentTick == null ? '時刻取得待ち' : positions.length + '列車を表示';
    $('empty').hidden = currentTick != null && positions.length > 0;
    $('empty').textContent = currentTick == null ? '時計設定の取得待ち' : '現在の時刻に表示する列車はありません。';
  }
  function drawLegend() {
    $('legend').replaceChildren(...Object.entries(catalog.colors).map(([name, color]) => {
      const label = el('span', name), swatch = document.createElement('i');
      swatch.style.backgroundColor = color;
      label.prepend(swatch);
      return label;
    }));
  }
  for (const button of document.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => button.closest('dialog').close());
  }
  $('down-right').addEventListener('change', event => {
    downRight = event.target.checked;
    event.target.setAttribute('aria-label', downRight ? '下りを左から右へ表示' : '下りを右から左へ表示');
    try { window.localStorage.setItem('p-system.monitor.downRight', String(downRight)); } catch {}
    renderPositions();
  });
  const observer = new ResizeObserver(renderPositions);
  observer.observe($('monitor-panel'));
  const onPageHide = () => { void dispose(); };
  const onPageShow = event => { if (event.persisted) location.reload(); };
  window.addEventListener('pagehide', onPageHide, { once: true });
  window.addEventListener('pageshow', onPageShow);

  const readyData = (async () => {
    const files = await scheduleFilesReady;
    return loadData(files);
  })().then(value => {
    if (disposed) return;
    catalog = value.catalog;
    stationGraph = value.stationGraph;
    const settings = parseMonitorSettings(value.settingsText);
    layout = settings.layout;
    applyFontScale();
    routes = createMonitorRoutes(catalog, stationGraph, settings.orders);
    $('route-count').textContent = routes.length + '路線を同時表示';
    drawLegend();
    clearError('データ読込');
    renderPositions();
  }).catch(error => {
    report(error, 'データ読込');
    $('empty').textContent = '路線データを読み込めませんでした。';
  });
  const readyConnection = (async () => {
    connectionTimeout = setTimeout(() => { if (!connected) showConnection('disconnected'); }, 10000);
    try {
      connection = await connect(firebaseConnectionConfig);
      if (disposed) { await connection.close(); return; }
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
        connected = value;
        if (value) clearTimeout(connectionTimeout);
        showConnection(value ? 'connected' : 'disconnected');
      }, error => { connected = false; showConnection('disconnected'); report(error, '接続'); }));
      clock = createTickClock({
        connection,
        onTick(value) {
          currentTick = value.currentTick;
          $('clock').textContent = formatTick(value.currentTick);
          $('clock-speed').textContent = value.speed + '倍速';
          renderPositions();
        },
        onStatus(status) { if (status.configured && !status.error) clearError('時計'); },
        onError: error => report(error, '時計')
      });
      await readyData;
      if (disposed || !catalog) return;
      ds = createDSInfo({
        connection,
        catalog: catalog.dsCatalog,
        role: 'reader',
        onInfo(value) { records = value; renderPositions(); },
        onStatus(status) { if (status.ready) clearError('遅延・運休'); },
        onError: error => report(error, '遅延・運休')
      });
    } catch (error) {
      clearTimeout(connectionTimeout);
      showConnection('disconnected');
      if (!scheduleReady) { scheduleReady = true; rejectScheduleFiles(error); }
      report(error, '接続');
    }
  })();
  async function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(connectionTimeout);
    observer.disconnect();
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    clock?.dispose();
    ds?.dispose();
    unsubs.splice(0).forEach(stop => stop());
    await connection?.close();
  }
  await Promise.all([readyData, readyConnection]);
  return { dispose };
}

if (typeof document !== 'undefined') {
  void mountMonitorPage().catch(error => {
    const errors = document.getElementById('errors');
    if (errors) errors.textContent = error.message;
  });
}
