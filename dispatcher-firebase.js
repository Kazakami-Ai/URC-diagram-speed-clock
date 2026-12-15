import { SCHEDULE_PATH, validateScheduleFiles } from './schedule-files.js';

/** Shared subscriptions for the dispatcher page. */
export async function connectDispatcherFirebase(config, { authenticate } = {}) {
  if (!['emulator', 'firebase'].includes(config?.mode) || !config.firebaseConfig?.databaseURL) throw new Error('dispatcher-configの接続設定が不正です。');
  const [appSDK, sdk] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-database.js')
  ]);
  const app = appSDK.initializeApp(config.firebaseConfig, `dispatcher-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const watchers = new Map();
  try {
    const db = sdk.getDatabase(app);
    if (config.mode === 'emulator') {
      // Emulator-only identity: retain the existing rule requiring admin for radio=false.
      sdk.connectDatabaseEmulator(db, config.emulator?.host || location.hostname, config.emulator?.port ?? 9000,
        { mockUserToken: { sub: 'dispatcher-development', admin: true } });
    }
    // Production callers can attach their existing Firebase Authentication here.
    if (authenticate) await authenticate(app);
    const ref = path => sdk.ref(db, path);
    const watch = (path, next, fail = console.error) => {
      let entry = watchers.get(path);
      const listener = { next, fail };
      if (!entry) {
        entry = { listeners: new Set(), hasValue: false }; watchers.set(path, entry);
        entry.listeners.add(listener);
        entry.stop = sdk.onValue(ref(path), snapshot => {
          entry.value = snapshot.val(); entry.hasValue = true;
          for (const target of [...entry.listeners]) { try { target.next(entry.value); } catch (error) { target.fail(error); } }
        }, error => { for (const target of [...entry.listeners]) target.fail(error); });
      } else {
        entry.listeners.add(listener);
        if (entry.hasValue) { try { next(entry.value); } catch (error) { fail(error); } }
      }
      return () => { entry.listeners.delete(listener); if (!entry.listeners.size) { entry.stop?.(); watchers.delete(path); } };
    };
    return Object.freeze({
      watchConnected: (next, fail) => watch('.info/connected', value => next(value === true), fail),
      watchSettings: (next, fail) => watch('tick/settings', next, fail),
      watchOffset: (next, fail) => watch('.info/serverTimeOffset', next, fail),
      watchEnabled: (next, fail) => watch('board/enabled', next, fail),
      watchPosts: (next, fail) => watch('board/posts', next, fail),
      watchInfo: (next, fail) => watch('ds-info', next, fail),
      watchRadio: (next, fail) => watch('radio', next, fail),
      watchScheduleFiles: (next, fail) => watch(SCHEDULE_PATH, next, fail),
      readPostContext: async () => {
        const [enabled, settings] = await Promise.all([sdk.get(ref('board/enabled')), sdk.get(ref('tick/settings'))]);
        return { enabled: enabled.val(), settings: settings.val() };
      },
      appendPost: async value => { const target = sdk.push(ref('board/posts')); await sdk.set(target, value); return target.key; },
      transact: (direction, trainId, update) => sdk.runTransaction(ref(`ds-info/${direction}/${trainId}`), update, { applyLocally: false }),
      setRadio: value => {
        if (typeof value !== 'boolean') throw new TypeError('防護無線はtrue/falseで指定してください。');
        return sdk.set(ref('radio'), value);
      },
      saveScheduleFiles: value => sdk.set(ref(SCHEDULE_PATH), validateScheduleFiles(value)),
      close: async () => { for (const entry of watchers.values()) entry.stop?.(); watchers.clear(); await appSDK.deleteApp(app); }
    });
  } catch (error) { await appSDK.deleteApp(app); throw error; }
}
