/** tick.jsの通知をそのまま表示する、12時間文字盤の模型時計。 */
import { createTickClock, DAY_TICKS, SPEEDS } from './tick.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * 任意のHTML要素に文字盤を作成する。
 * createTickClockのonTickからrender(state)を呼んで利用できる。
 * dispose()はこの文字盤だけを削除する。
 */
export function createClockFace(container) {
  const doc = container.ownerDocument;
  function element(name, attributes, text) {
    const node = doc.createElementNS(SVG_NS, name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const svg = element('svg', {
    viewBox: '0 0 400 400', role: 'img', 'aria-label': '模型時計：設定待ち',
    width: '100%', height: '100%',
    style: 'display:block;max-width:100%;max-height:100%;aspect-ratio:1',
  });
  svg.append(element('circle', {
    cx: 200, cy: 200, r: 194, fill: '#fff', stroke: '#253448', 'stroke-width': 3,
  }));

  // 1分ごとの60目盛り。5分ごとの目盛りを太く長くする。
  const marks = element('g', { stroke: '#253448' });
  for (let index = 0; index < 60; index++) {
    const major = index % 5 === 0;
    marks.append(element('line', {
      x1: 200, y1: major ? 17 : 19, x2: 200, y2: major ? 35 : 27,
      'stroke-width': major ? 3 : 1, transform: `rotate(${index * 6} 200 200)`,
    }));
  }
  svg.append(marks);

  const numbers = element('g', {
    fill: '#18253a', 'font-family': 'system-ui, sans-serif', 'font-size': 29,
    'font-weight': 600, 'text-anchor': 'middle', 'dominant-baseline': 'central',
  });
  for (let hour = 1; hour <= 12; hour++) {
    const angle = hour * Math.PI / 6;
    numbers.append(element('text', {
      x: 200 + Math.sin(angle) * 145, y: 200 - Math.cos(angle) * 145,
    }, hour));
  }
  svg.append(numbers);

  const hands = element('g', { visibility: 'hidden', 'stroke-linecap': 'round' });
  const hourHand = element('line', {
    'data-hand': 'hour', x1: 200, y1: 212, x2: 200, y2: 103,
    stroke: '#18253a', 'stroke-width': 9,
  });
  const minuteHand = element('line', {
    'data-hand': 'minute', x1: 200, y1: 216, x2: 200, y2: 61,
    stroke: '#253448', 'stroke-width': 6,
  });
  const secondHand = element('line', {
    'data-hand': 'second', x1: 200, y1: 228, x2: 200, y2: 45,
    stroke: '#cf3445', 'stroke-width': 2, visibility: 'hidden',
  });
  hands.append(hourHand, minuteHand, secondHand,
    element('circle', { cx: 200, cy: 200, r: 6, fill: '#18253a' }));
  svg.append(hands);
  container.append(svg);
  let disposed = false;

  return Object.freeze({
    render(state) {
      if (disposed) return;
      const { currentTick, speed, modelTime } = state;
      if (!Number.isInteger(currentTick) || currentTick < 0 || currentTick >= DAY_TICKS ||
          !SPEEDS.includes(speed)) throw new RangeError('模型時計のtickまたはspeedが不正です。');
      // 時針には分・秒、分針には秒の端数も反映。通知間の補間はしない。
      hourHand.setAttribute('transform', `rotate(${(currentTick % 43200) / 120} 200 200)`);
      minuteHand.setAttribute('transform', `rotate(${(currentTick % 3600) / 10} 200 200)`);
      secondHand.setAttribute('transform', `rotate(${(currentTick % 60) * 6} 200 200)`);
      secondHand.setAttribute('visibility', speed <= 5 ? 'visible' : 'hidden');
      hands.setAttribute('visibility', 'visible');
      svg.setAttribute('aria-label', `模型時計 ${modelTime}、速度${speed}倍`);
    },
    dispose() { disposed = true; svg.remove(); },
  });
}

/**
 * 接続済みFirebase connectionから模型時計を表示する。
 * const display = createDisplayClock({ container, connection, onStatus, onError });
 * display.dispose()で購読と文字盤を解放。connectionのclose()は呼び出し側が行う。
 */
export function createDisplayClock({ container, connection, onTick = () => {}, ...options } = {}) {
  const face = createClockFace(container);
  let clock;
  try {
    clock = createTickClock({ ...options, connection,
      onTick(state) { face.render(state); onTick(state); },
    });
  } catch (error) {
    face.dispose();
    throw error;
  }
  return Object.freeze({
    getState: clock.getState,
    dispose() { clock.dispose(); face.dispose(); },
  });
}
