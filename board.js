/** P-System bulletin board. HTML uses only this module; tick.js stays unchanged. */
import { calculateTick, validateSettings, SPEEDS, SETTINGS_PATH } from './tick.js';
export { validateSettings, SPEEDS };
export const COOLDOWN_MS = 3000;
export const BOARD_PATH = 'board';

export function formatBoardTick(tick) {
  if (!Number.isInteger(tick) || tick < 0 || tick >= 108000) throw new RangeError('tick範囲外');
  const seconds = tick % 86400;
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

/** SDK and all database paths are confined to board.js. */
export async function connectBoardFirebase({ firebaseConfig, emulator = null } = {}) {
  if (!firebaseConfig?.databaseURL) throw new TypeError('firebaseConfig.databaseURLが必要です');
  const [appSDK, sdk] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-database.js')
  ]);
  const app = appSDK.initializeApp(firebaseConfig, `board-${globalThis.crypto.randomUUID()}`);
  try {
    const db = sdk.getDatabase(app);
    if (emulator) sdk.connectDatabaseEmulator(db, emulator.host, emulator.port);
    const ref = path => sdk.ref(db, path);
    const watch = (path, next, error) => sdk.onValue(ref(path), snapshot => next(snapshot.val()), error);
    return Object.freeze({
      watchConnected: (next, error) => watch('.info/connected', value => next(value === true), error),
      watchOffset: (next, error) => watch('.info/serverTimeOffset', next, error),
      watchSettings: (next, error) => watch(SETTINGS_PATH, next, error),
      saveSettings: value => sdk.set(ref(SETTINGS_PATH), validateSettings(value)),
      watchEnabled: (next, error) => watch(`${BOARD_PATH}/enabled`, next, error),
      watchPosts: (next, error) => watch(`${BOARD_PATH}/posts`, next, error),
      readPostContext: async () => {
        const [enabled, settings] = await Promise.all([
          sdk.get(ref(`${BOARD_PATH}/enabled`)), sdk.get(ref(SETTINGS_PATH))
        ]);
        return { enabled: enabled.val(), settings: settings.val() };
      },
      appendPost: async value => {
        const target = sdk.push(ref(`${BOARD_PATH}/posts`));
        await sdk.set(target, value);
        return target.key;
      },
      setEnabled: value => sdk.set(ref(`${BOARD_PATH}/enabled`), value),
      deletePost: id => sdk.remove(ref(`${BOARD_PATH}/posts/${id}`)),
      resetPosts: () => sdk.remove(ref(`${BOARD_PATH}/posts`)),
      close: () => appSDK.deleteApp(app)
    });
  } catch (error) { await appSDK.deleteApp(app); throw error; }
}

export function connectDevelopmentFirebase() {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(globalThis.location?.hostname)) {
    throw new Error('開発用HTMLはlocalhostで開いてください。');
  }
  return connectBoardFirebase({
    firebaseConfig: { projectId: 'demo-p-system', databaseURL: 'https://demo-p-system-default-rtdb.firebaseio.com' },
    emulator: { host: '127.0.0.1', port: 9000 }
  });
}

/** Owns subscriptions, permission, current tick sampling, and the three-second gate.
 * role limits the exposed page API; production authorization belongs in Firebase rules.
 */
export function createBoard({ connection, role = 'reader', onStatus = () => {},
  onPosts = () => {}, onError = console.error, now = Date.now,
  cooldownNow = () => performance.now() } = {}) {
  if (!['reader', 'admin'].includes(role)) throw new TypeError('roleが不正です');
  let connected = false, enabled = false, permissionReady = false, configured = false;
  let synchronized = false, offset = 0, posting = false, disposed = false, nextPostAt = 0, timer;
  const stops = [];
  const status = () => {
    const remainingMs = Math.max(0, nextPostAt - cooldownNow());
    return Object.freeze({ connected, enabled, permissionReady, configured, synchronized, posting, remainingMs,
      canPost: !disposed && connected && permissionReady && enabled && configured && synchronized && !posting && remainingMs === 0 });
  };
  const report = () => { if (!disposed) onStatus(status()); };
  const fail = error => { if (!disposed) onError(error); };
  const active = callback => value => { if (!disposed) callback(value); };
  const requireConnected = () => {
    if (disposed) throw new Error('掲示板の接続は終了しています。');
    if (!connected) throw new Error('Firebaseに接続してから操作してください。');
  };
  function cooldownPulse() {
    if (disposed) return;
    report();
    if (status().remainingMs > 0) timer = setTimeout(cooldownPulse, Math.min(100, status().remainingMs));
  }
  try {
    stops.push(connection.watchConnected(active(value => { connected = value; report(); }), error => {
      connected = false; report(); fail(error);
    }));
    stops.push(connection.watchEnabled(active(value => {
      enabled = value === true; permissionReady = true; report();
    }), error => { enabled = false; permissionReady = false; report(); fail(error); }));
    stops.push(connection.watchSettings(active(value => {
      try { validateSettings(value); configured = true; }
      catch (error) { configured = false; fail(error); }
      report();
    }), error => { configured = false; report(); fail(error); }));
    stops.push(connection.watchOffset(active(value => {
      synchronized = Number.isFinite(value);
      if (synchronized) offset = value;
      else fail(new Error('Firebaseの時刻補正を取得できません。'));
      report();
    }), error => { synchronized = false; report(); fail(error); }));
    stops.push(connection.watchPosts(active(value => {
      try {
        const posts = Object.entries(value ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
          .map(([id, post]) => {
            if (!post || typeof post.text !== 'string' || typeof post.stationKey !== 'string') {
              throw new TypeError('保存済み投稿の形式が不正です。');
            }
            return Object.freeze({ id, text: post.text, tick: post.tick, stationKey: post.stationKey,
              time: formatBoardTick(post.tick) });
          });
        onPosts(Object.freeze(posts));
      } catch (error) { fail(error); }
    }), fail));
  } catch (error) { stops.forEach(stop => stop()); throw error; }
  const common = {
    getStatus: status,
    dispose() { disposed = true; clearTimeout(timer); stops.forEach(stop => stop()); }
  };
  if (role === 'admin') return Object.freeze({ ...common,
    async setEnabled(value) {
      requireConnected();
      if (typeof value !== 'boolean') throw new TypeError('運用状態はtrue/falseで指定してください。');
      await connection.setEnabled(value);
    },
    async deletePost(id) {
      requireConnected();
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw new TypeError('投稿IDが不正です');
      await connection.deletePost(id);
    },
    async resetPosts() { requireConnected(); await connection.resetPosts(); }
  });
  return Object.freeze({ ...common,
    async post(text, stationKey) {
      requireConnected();
      if (typeof stationKey !== 'string' || !stationKey.trim()) throw new TypeError('駅キーを入力してください。');
      if (typeof text !== 'string') throw new TypeError('投稿文は文字列で指定してください。');
      if (!status().canPost) throw new Error(posting ? '投稿の送信中です。' : status().remainingMs > 0
        ? '投稿後3秒間は投稿できません。' : '掲示板は停止中、または設定・時刻補正の取得待ちです。');
      posting = true; report();
      try {
        // Sample at submission, never reuse the previous one-second UI clock sample.
        const context = await connection.readPostContext();
        requireConnected();
        if (context.enabled !== true) throw new Error('掲示板は運用停止中です。');
        const tick = calculateTick(context.settings, now() + offset).currentTick;
        const id = await connection.appendPost({ text, tick, stationKey });
        // Keep the gate closed for a full three seconds after server acknowledgement.
        nextPostAt = cooldownNow() + COOLDOWN_MS;
        clearTimeout(timer); cooldownPulse();
        return id;
      } finally { posting = false; report(); }
    }
  });
}
