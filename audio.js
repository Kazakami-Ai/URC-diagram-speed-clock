/** MP3放送。order.subscribeと接続するES module。上下各4論理チャンネル。 */
const DIRECTIONS = ['down', 'up'];
const TYPES = ['approach', 'departure'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function createAudioCatalog({ audioDown, audioUp }) {
  const directions = {};
  const files = new Set();
  for (const [direction, json] of [['down', audioDown], ['up', audioUp]]) {
    if (json?.version !== 'ver1.0' || json.kind !== 'audio' || !object(json.data)) {
      throw new TypeError(`${direction}: kind=audio / ver1.0のdataが必要です。`);
    }
    directions[direction] = Object.freeze(Object.fromEntries(Object.entries(json.data).map(([stationId, trains]) => {
      if (!stationId || !object(trains)) throw new TypeError(`${direction}: 駅別音声が不正です。`);
      return [stationId, Object.freeze(Object.fromEntries(Object.entries(trains).map(([trainId, sounds]) => {
        if (!trainId || !object(sounds)) throw new TypeError(`${stationId}: 列車別音声が不正です。`);
        const entries = TYPES.filter(type => Object.hasOwn(sounds, type)).map(type => {
          const audio = sounds[type];
          if (!object(audio) || !Number.isSafeInteger(audio.tick) || audio.tick < 0 || audio.tick > 108000 ||
              !Array.isArray(audio.mp3) || audio.mp3.some(file => typeof file !== 'string' ||
                !/^[^/\\?#\x00-\x1f]+\.mp3$/i.test(file))) {
            throw new TypeError(`${direction}/${stationId}/${trainId}/${type}: tickまたはmp3配列が不正です。`);
          }
          audio.mp3.forEach(file => files.add(file));
          return [type, Object.freeze({ tick: audio.tick, mp3: Object.freeze([...audio.mp3]) })];
        });
        return [trainId, Object.freeze(Object.fromEntries(entries))];
      })))];
    })));
  }
  return Object.freeze({ ...directions, files: Object.freeze([...files]) });
}

export async function loadAudioCatalog({ audioDownURL = './audio_down.json',
  audioUpURL = './audio_up.json', fetcher = globalThis.fetch } = {}) {
  const [audioDown, audioUp] = await Promise.all([audioDownURL, audioUpURL].map(async url => {
    const response = await fetcher(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return response.json();
  }));
  return createAudioCatalog({ audioDown, audioUp });
}

/** context / fetcherは自動テストで差し替え可能。tickを再生速度・停止時刻に使わない。 */
export function createAudioPlayer({ catalog, stationId,
  soundsBaseURL = new URL('./sounds/', import.meta.url), context,
  fetcher = globalThis.fetch, loadTimeoutMs = 15000, onEvent = () => {}, onError = () => {} } = {}) {
  if (!catalog?.down || !catalog?.up || !Array.isArray(catalog.files)) throw new TypeError('音声カタログが必要です。');
  if (stationId !== undefined && (typeof stationId !== 'string' || !stationId)) throw new TypeError('駅IDが不正です。');
  if (!Number.isFinite(loadTimeoutMs) || loadTimeoutMs <= 0) throw new TypeError('loadTimeoutMsが不正です。');
  const ownsContext = !context;
  const AudioContextClass = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  const ctx = context ?? new AudioContextClass();
  const baseURL = new URL(soundsBaseURL, globalThis.document?.baseURI ?? import.meta.url);
  const gain = ctx.createGain();
  gain.gain.value = 1;
  gain.connect(ctx.destination);
  const channels = DIRECTIONS.flatMap(direction => Array.from({ length: 4 }, (_, index) =>
    ({ direction, index, group: null, job: null, file: null, cancel: null })));
  const groups = new Map();
  const waiting = { down: [], up: [] };
  const cursor = { down: 0, up: 0 };
  const buffers = new Map();
  const failed = new Map();
  const seen = new Set();
  const controllers = new Set();
  let ready = false, enabled = false, disposed = false, preparation, unsubscribe, pumpScheduled = false;

  function report(error, detail = {}) {
    try { onError(error, detail); } catch (callbackError) { console.error(callbackError); }
  }
  function emit(type, detail = {}) {
    try { onEvent(Object.freeze({ ...detail, type })); } catch (error) { report(error, { phase: 'callback' }); }
  }
  function assertAlive() { if (disposed) throw new Error('音声プレイヤーは破棄済みです。'); }
  function getState() {
    return { ready, enabled, disposed, contextState: ctx.state, volume: gain.gain.value,
      loadedFiles: buffers.size, failedFiles: [...failed.keys()],
      waiting: Object.fromEntries(DIRECTIONS.map(direction => [direction,
        waiting[direction].reduce((sum, group) => sum + group.jobs.length, 0)])),
      channels: channels.map(channel => ({ direction: channel.direction, index: channel.index,
        trainId: channel.group?.trainId ?? null, stationId: channel.group?.stationId ?? null,
        type: channel.job?.type ?? null, file: channel.file,
        queued: channel.group?.jobs.length ?? 0 })) };
  }
  function schedule() {
    if (pumpScheduled || disposed) return;
    pumpScheduled = true;
    queueMicrotask(() => { pumpScheduled = false; pump(); });
  }
  function pump() {
    if (!ready || !enabled || disposed || ctx.state !== 'running') return;
    for (const direction of DIRECTIONS) {
      const pool = channels.filter(channel => channel.direction === direction);
      while (waiting[direction].length) {
        let channel;
        for (let step = 0; step < 4; step++) {
          const index = (cursor[direction] + step) % 4;
          if (!pool[index].group) { channel = pool[index]; cursor[direction] = (index + 1) % 4; break; }
        }
        if (!channel) break;
        const group = waiting[direction].shift();
        channel.group = group;
        void run(channel, group).catch(error => report(error, { phase: 'channel' }));
      }
    }
  }
  function play(channel, buffer) {
    return new Promise((resolve, reject) => {
      const source = ctx.createBufferSource();
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        source.onended = null;
        source.disconnect();
        channel.cancel = null;
        if (error) reject(error); else resolve();
      };
      source.buffer = buffer;
      source.connect(gain);
      source.onended = () => finish();
      channel.cancel = () => { try { source.stop(); } finally { finish(); } };
      try { source.start(); } catch (error) { finish(error); }
    });
  }
  async function run(channel, group) {
    const detail = { direction: channel.direction, channel: channel.index };
    try {
      while (!disposed && channel.group === group && group.jobs.length) {
        const job = group.jobs.shift();
        channel.job = job;
        emit('announcement-start', { ...detail, command: job });
        for (const file of job.mp3) {
          if (disposed || channel.group !== group) return;
          if (!buffers.has(file)) {
            emit('file-skipped', { ...detail, command: job, file, reason: 'load-failed' });
            continue;
          }
          channel.file = file;
          emit('file-start', { ...detail, command: job, file });
          if (disposed || channel.group !== group) return;
          try { await play(channel, buffers.get(file)); }
          catch (error) { report(error, { ...detail, command: job, file }); }
          if (disposed || channel.group !== group) return;
          emit('file-end', { ...detail, command: job, file });
          channel.file = null;
        }
        if (disposed || channel.group !== group) return;
        channel.job = null;
        emit('announcement-end', { ...detail, command: job });
      }
    } finally {
      if (channel.group === group) {
        groups.delete(group.key);
        channel.group = null; channel.job = null; channel.file = null;
        emit('channel-idle', detail);
        schedule();
      }
    }
  }
  async function loadFile(file) {
    const controller = new AbortController();
    controllers.add(controller);
    let timeout;
    try {
      // decodeAudioDataにも期限を適用。終了後に遅れて完了してもMapを更新しない。
      const buffer = await Promise.race([
        (async () => {
          const response = await fetcher(new URL(encodeURIComponent(file), baseURL), { signal: controller.signal });
          if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
          return ctx.decodeAudioData(await response.arrayBuffer());
        })(),
        new Promise((_, reject) => { timeout = setTimeout(() => {
          controller.abort(); reject(new Error(`${file}: 音声読込がタイムアウトしました。`));
        }, loadTimeoutMs); })
      ]);
      if (!disposed) buffers.set(file, buffer);
    } catch (error) {
      if (!disposed) { failed.set(file, error); report(error, { phase: 'load', file }); }
    } finally { clearTimeout(timeout); controllers.delete(controller); }
  }
  function prepare() {
    assertAlive();
    if (!preparation) preparation = (async () => {
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, catalog.files.length) }, async () => {
        while (!disposed && next < catalog.files.length) await loadFile(catalog.files[next++]);
      }));
      if (!disposed) { ready = true; emit('ready', { loaded: buffers.size, failed: [...failed.keys()] }); schedule(); }
      return getState();
    })();
    return preparation;
  }
  async function enable() {
    assertAlive();
    // ユーザーのクリック処理内で、ほかのawaitより前に呼び出す。
    await ctx.resume();
    assertAlive();
    if (ctx.state !== 'running') throw new Error('音声を有効化できませんでした。もう一度ボタンを押してください。');
    enabled = true;
    emit('enabled'); schedule();
  }
  function handleOrder(command) {
    if (disposed) return false;
    if (!object(command) || !DIRECTIONS.includes(command.direction) || !TYPES.includes(command.type) ||
        typeof command.stationId !== 'string' || typeof command.trainId !== 'string') {
      report(new TypeError('接近・発車命令の形式が不正です。'), { command }); return false;
    }
    if (stationId !== undefined && command.stationId !== stationId) return false;
    const stations = catalog[command.direction];
    const trains = Object.hasOwn(stations, command.stationId) ? stations[command.stationId] : null;
    const sounds = trains && Object.hasOwn(trains, command.trainId) ? trains[command.trainId] : null;
    const audio = sounds?.[command.type];
    if (!audio?.mp3.length) { emit('ignored', { command, reason: 'missing-audio' }); return false; }
    if (typeof command.eventId === 'string' && command.eventId) {
      if (seen.has(command.eventId)) return false;
      seen.add(command.eventId);
      if (seen.size > 10000) seen.delete(seen.values().next().value);
    }
    const key = JSON.stringify([command.direction, command.stationId, command.trainId, command.serviceDayIndex ?? null]);
    let group = groups.get(key);
    if (!group) {
      group = { key, trainId: command.trainId, stationId: command.stationId, jobs: [] };
      groups.set(key, group); waiting[command.direction].push(group);
    }
    const job = Object.freeze({ ...command, mp3: audio.mp3 });
    group.jobs.push(job);
    emit('queued', { command: job }); schedule();
    return true;
  }
  function detachOrder() { unsubscribe?.(); unsubscribe = undefined; }
  function attachOrder(order) {
    assertAlive(); detachOrder();
    unsubscribe = order.subscribe(handleOrder, stationId === undefined ? {} : { stationId });
    return detachOrder;
  }
  function stopAll() {
    for (const channel of channels) {
      channel.group = null; channel.job = null; channel.file = null;
      channel.cancel?.();
    }
    groups.clear(); waiting.down.length = 0; waiting.up.length = 0;
    emit('stopped');
  }
  function setVolume(value) {
    assertAlive();
    if (!Number.isFinite(value) || value < 0 || value > 1) throw new TypeError('音量は0～1です。');
    gain.gain.value = value;
  }
  const stateChange = () => { emit('context-state', { state: ctx.state }); schedule(); };
  ctx.addEventListener('statechange', stateChange);
  async function dispose() {
    if (disposed) return;
    disposed = true; enabled = false; detachOrder(); stopAll();
    controllers.forEach(controller => controller.abort());
    ctx.removeEventListener('statechange', stateChange);
    buffers.clear(); failed.clear(); seen.clear(); gain.disconnect();
    if (ownsContext && ctx.state !== 'closed') await ctx.close();
  }
  return Object.freeze({ prepare, enable, handleOrder, attachOrder, detachOrder, getState,
    setVolume, stopAll, dispose });
}
