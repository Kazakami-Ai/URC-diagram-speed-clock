/** P-System clock. Browser ES module; no DOM dependency. */
export const SPEEDS = Object.freeze([1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60]);
export const DAY_TICKS = 108000;
export const ANCHOR_TICK = 14400;
export const SETTINGS_PATH = 'tick/settings';
export const mod = (value, divisor) => ((value % divisor) + divisor) % divisor;

export function validateSettings(value) {
  if (!value || !SPEEDS.includes(value.speed) ||
      !Number.isSafeInteger(value.anchorRealTime) || value.anchorRealTime % 1000 !== 0 ||
      Math.abs(value.anchorRealTime) > 8640000000000000 ||
      Object.keys(value).some(key => !['speed', 'anchorRealTime'].includes(key))) {
    throw new TypeError('設定は許可されたspeedと秒精度のanchorRealTime（Unixミリ秒）のみです。');
  }
  return Object.freeze({ speed: value.speed, anchorRealTime: value.anchorRealTime });
}

export function formatTick(tick) {
  if (!Number.isInteger(tick) || tick < 0 || tick >= DAY_TICKS) throw new RangeError('tick範囲外');
  return [Math.floor(tick / 3600), Math.floor(tick / 60) % 60, tick % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

export function calculateTick(settings, currentRealTime = Date.now()) {
  const { speed, anchorRealTime } = validateSettings(settings);
  if (!Number.isFinite(currentRealTime)) throw new TypeError('実時間が不正です');
  const elapsedSeconds = Math.floor((currentRealTime - anchorRealTime) / 1000);
  const absoluteTick = ANCHOR_TICK + elapsedSeconds * speed;
  if (!Number.isSafeInteger(absoluteTick)) throw new RangeError('計算可能な時刻範囲外');
  const currentTick = mod(absoluteTick, DAY_TICKS);
  return Object.freeze({ currentTick, anchorTick: ANCHOR_TICK, currentRealTime,
    anchorRealTime, speed, absoluteTick, dayIndex: Math.floor(absoluteTick / DAY_TICKS),
    modelTime: formatTick(currentTick) });
}

/** Pure state machine, also usable in tests without Firebase. */
export function createTickEngine({ onTick = () => {}, onReset = () => {} } = {}) {
  let settings = null;
  let previous = null;
  let changed = false;
  return {
    setSettings(value) {
      const next = validateSettings(value);
      if (!settings || next.speed !== settings.speed || next.anchorRealTime !== settings.anchorRealTime) {
        settings = next;
        changed = true;
      }
    },
    sample(now) {
      if (!settings) return null;
      const state = calculateTick(settings, now);
      if (!previous || changed || state.dayIndex !== previous.dayIndex) {
        onReset(Object.freeze({ reason: !previous ? 'initial' : changed ? 'settings-changed' : 'day-changed',
          previousDayIndex: previous?.dayIndex ?? null, dayIndex: state.dayIndex,
          crossedDays: previous && !changed ? state.dayIndex - previous.dayIndex : 0, state }));
      }
      previous = state;
      changed = false;
      onTick(state);
      return state;
    },
    getState: () => previous
  };
}

/** SDK loaded only when connecting; emulator must be explicitly enabled. */
export async function connectTickFirebase({ firebaseConfig, emulator = null } = {}) {
  if (!firebaseConfig?.databaseURL) throw new TypeError('firebaseConfig.databaseURLが必要です');
  const [appSDK, dbSDK] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-database.js')
  ]);
  const app = appSDK.initializeApp(firebaseConfig, `tick-${globalThis.crypto.randomUUID()}`);
  const db = dbSDK.getDatabase(app);
  if (emulator) dbSDK.connectDatabaseEmulator(db, emulator.host, emulator.port);
  return Object.freeze({
    watchSettings: (next, error) => dbSDK.onValue(dbSDK.ref(db, SETTINGS_PATH), s => next(s.val()), error),
    watchConnected: (next, error) => dbSDK.onValue(dbSDK.ref(db, '.info/connected'), s => next(s.val() === true), error),
    watchOffset: (next, error) => dbSDK.onValue(dbSDK.ref(db, '.info/serverTimeOffset'), s => next(s.val() ?? 0), error),
    saveSettings: value => dbSDK.set(dbSDK.ref(db, SETTINGS_PATH), validateSettings(value)),
    close: () => appSDK.deleteApp(app)
  });
}

/** No pause/resume: dispose releases a page's subscriptions, not the shared clock. */
export function createTickClock({ connection, onTick = () => {}, onReset = () => {},
  onStatus = () => {}, onError = console.error, now = Date.now } = {}) {
  let offset = 0;
  let timer;
  let disposed = false;
  const status = { connected: false, configured: false, synchronized: false, error: null };
  const report = () => { if (!disposed) onStatus(Object.freeze({ ...status })); };
  const fail = error => { status.error = error.message; report(); onError(error); };
  const safe = callback => value => { try { callback(value); } catch (error) { fail(error); } };
  const engine = createTickEngine({ onTick: safe(onTick), onReset: safe(onReset) });
  const unsubscribe = [
    connection.watchSettings(safe(value => {
      engine.setSettings(value); status.configured = true; status.error = null; report();
    }), fail),
    connection.watchConnected(safe(value => { status.connected = value; report(); }), fail),
    connection.watchOffset(safe(value => {
      if (!Number.isFinite(value)) throw new TypeError('時刻補正値が不正です');
      offset = value; status.synchronized = true; report();
    }), fail)
  ];
  function pulse() {
    if (disposed) return;
    try { engine.sample(now() + offset); } catch (error) { fail(error); }
    // Recalculate from absolute time after throttling; never count callbacks.
    timer = setTimeout(pulse, 1000 - mod(now() + offset, 1000));
  }
  report();
  timer = setTimeout(pulse, 1000 - mod(now() + offset, 1000));
  return Object.freeze({ getState: engine.getState,
    dispose() { disposed = true; clearTimeout(timer); unsubscribe.forEach(stop => stop()); } });
}

/** Development pages only. Reject non-loopback origins to prevent accidental production use. */
export function connectDevelopmentFirebase() {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(globalThis.location?.hostname)) {
    throw new Error('開発用HTMLはlocalhostで開いてください。');
  }
  return connectTickFirebase({
    firebaseConfig: { projectId: 'demo-p-system', databaseURL: 'https://demo-p-system-default-rtdb.firebaseio.com' },
    emulator: { host: '127.0.0.1', port: 9000 }
  });
}
