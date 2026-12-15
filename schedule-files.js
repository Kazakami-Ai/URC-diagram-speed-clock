export const SCHEDULE_PATH = 'schedule/files';

export const SCHEDULE_CATEGORIES = Object.freeze([
  Object.freeze({ key: 'trainsDown', label: '下り列車', kind: 'trains' }),
  Object.freeze({ key: 'trainsUp', label: '上り列車', kind: 'trains' }),
  Object.freeze({ key: 'audioDown', label: '下り音声', kind: 'audio' }),
  Object.freeze({ key: 'audioUp', label: '上り音声', kind: 'audio' })
]);

export const DEFAULT_SCHEDULE_FILES = Object.freeze({
  trainsDown: 'trains_down1.json',
  trainsUp: 'trains_up1.json',
  audioDown: 'audio_down1.json',
  audioUp: 'audio_up1.json'
});

const validFileName = value => typeof value === 'string' && /^[A-Za-z0-9_-]+\.json$/.test(value);

export function validateScheduleFiles(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Firebaseのschedule/filesが不正です。');
  const result = {};
  for (const { key } of SCHEDULE_CATEGORIES) {
    if (!validFileName(value[key])) throw new TypeError(`Firebaseのschedule/files/${key}はJSONファイル名で指定してください。`);
    result[key] = value[key];
  }
  if (Object.keys(value).some(key => !SCHEDULE_CATEGORIES.some(category => category.key === key))) {
    throw new TypeError('Firebaseのschedule/filesに未対応の項目があります。');
  }
  return Object.freeze(result);
}

export function sameScheduleFiles(a, b) {
  return !!a && !!b && SCHEDULE_CATEGORIES.every(({ key }) => a[key] === b[key]);
}

export function formatScheduleFiles(value) {
  const files = validateScheduleFiles(value);
  return SCHEDULE_CATEGORIES.map(({ key, label }) => `${label}：${files[key]}`).join(' ／ ');
}

async function readJson(url, fetcher) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(20000), cache: 'no-store' });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

export async function loadScheduleChoices({ fetcher = globalThis.fetch } = {}) {
  const manifest = await readJson('./schedule-manifest.json', fetcher);
  if (manifest?.version !== 1 || !manifest.categories || typeof manifest.categories !== 'object') {
    throw new TypeError('schedule-manifest.jsonの形式が不正です。');
  }
  const filenames = new Set();
  for (const { key } of SCHEDULE_CATEGORIES) {
    const list = manifest.categories[key];
    if (!Array.isArray(list) || !list.length || list.some(file => !validFileName(file))) {
      throw new TypeError(`schedule-manifest.jsonの${key}にはJSONファイル名の一覧が必要です。`);
    }
    list.forEach(file => filenames.add(file));
  }
  const documents = new Map(await Promise.all([...filenames].map(async file => [file, await readJson(`./${encodeURIComponent(file)}`, fetcher)])));
  const choices = {};
  for (const { key, kind } of SCHEDULE_CATEGORIES) {
    const list = manifest.categories[key];
    for (const file of list) {
      const json = documents.get(file);
      if (json?.version !== 'ver1.0' || json.kind !== kind) {
        throw new TypeError(`${file}はversion=ver1.0、kind=${kind}のJSONではありません。`);
      }
    }
    choices[key] = Object.freeze([...new Set(list)]);
  }
  return Object.freeze(choices);
}

export async function loadScheduleJson(filename, expectedKind, { fetcher = globalThis.fetch } = {}) {
  if (!validFileName(filename)) throw new TypeError('Firebaseのschedule/filesに不正なファイル名があります。');
  const json = await readJson(`./${encodeURIComponent(filename)}`, fetcher);
  if (json?.version !== 'ver1.0' || json.kind !== expectedKind) {
    throw new TypeError(`${filename}はversion=ver1.0、kind=${expectedKind}のJSONではありません。`);
  }
  return json;
}
