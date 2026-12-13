import { readFile, writeFile } from 'node:fs/promises';

const { TMDB_KEY, NTFY_TOPIC, SITE_URL } = process.env;
if (!TMDB_KEY || !NTFY_TOPIC) throw new Error('TMDB_KEY ve NTFY_TOPIC tanımlı olmalı');

const PLATFORMS = {
  Netflix: /^netflix$/i,
  'Disney+': /^disney (plus|\+)$/i,
  'Prime Video': /^amazon prime video$/i,
  'HBO Max': /^(hbo )?max$/i,
};
const TYPES = {
  movie: { genres: '28|12|878|9648', date: 'primary_release_date' },
  tv: { genres: '10759|10765|9648', date: 'first_air_date' },
};

async function tmdb(path, params = {}) {
  const url = new URL('https://api.themoviedb.org/3' + path);
  Object.entries({ api_key: TMDB_KEY, language: 'tr-TR', ...params })
    .forEach(([k, v]) => url.searchParams.set(k, v));
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url);
    if (r.ok) return r.json();
    await new Promise(s => setTimeout(s, 2000 * (i + 1)));
  }
  throw new Error('TMDB hatası: ' + path);
}

async function discover(type, providerId, extra = {}) {
  const all = [];
  for (let page = 1, total = 1; page <= total && page <= 500; page++) {
    const d = await tmdb(`/discover/${type}`, {
      watch_region: 'TR', with_watch_providers: providerId,
      with_watch_monetization_types: 'flatrate', with_genres: TYPES[type].genres,
      sort_by: `${TYPES[type].date}.desc`, page, ...extra,
    });
    total = d.total_pages;
    all.push(...d.results);
  }
  return all;
}

let state = { seen: [], news: [], latest: [] };
try { state = JSON.parse(await readFile('data.json', 'utf8')); }
catch (e) { if (e.code !== 'ENOENT') throw e; }

const firstRun = state.seen.length === 0;
const seen = new Set(state.seen);
const fresh = [], latest = [];
const day = n => new Date(Date.now() + 3 * 3600e3 + n * 864e5).toISOString().slice(0, 10);
const today = day(0);

const toItem = (x, type, platform) => ({
  id: x.id, type, platform,
  title: x.title || x.name,
  date: x.release_date || x.first_air_date || '',
  poster: x.poster_path ? 'https://image.tmdb.org/t/p/w342' + x.poster_path : '',
  overview: x.overview || '',
  url: `https://www.themoviedb.org/${type}/${x.id}/watch?locale=TR`,
});

for (const type of Object.keys(TYPES)) {
  const providers = (await tmdb(`/watch/providers/${type}`, { watch_region: 'TR' })).results;
  for (const [platform, pattern] of Object.entries(PLATFORMS)) {
    const p = providers.find(x => pattern.test(x.provider_name));
    if (!p) { console.warn(`${platform} (${type}) TR listesinde bulunamadı`); continue; }

    const catalog = await discover(type, p.provider_id);
    for (const x of catalog) {
      const item = toItem(x, type, platform);
      if (item.date && item.date <= today) latest.push(item);
      const key = `${platform}:${type}:${x.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        if (!firstRun) fresh.push({ ...item, what: 'Kataloğa eklendi' });
      }
    }

    // Mevcut dizilerin yeni sezonları
    if (type !== 'tv') continue;
    const airing = await discover(type, p.provider_id,
      { 'air_date.gte': day(-3), 'air_date.lte': today });
    for (const x of airing) {
      const d = await tmdb(`/tv/${x.id}`);
      const ep = [d.last_episode_to_air, d.next_episode_to_air].find(e =>
        e && e.episode_number === 1 && e.season_number > 1 &&
        e.air_date >= day(-3) && e.air_date <= today);
      if (!ep) continue;
      const key = `${platform}:tv:${x.id}:s${ep.season_number}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!firstRun) fresh.push({ ...toItem(x, type, platform), what: `${ep.season_number}. sezon başladı` });
    }
  }
}
if (!latest.length) throw new Error('Hiç sonuç gelmedi, kayıt değiştirilmedi');

async function notify(title, message, click) {
  const r = await fetch('https://ntfy.sh', {
    method: 'POST',
    body: JSON.stringify({ topic: NTFY_TOPIC, title, message, click: click || SITE_URL, tags: ['clapper'] }),
  });
  if (!r.ok) throw new Error('Bildirim gönderilemedi: ' + r.status);
}

if (firstRun) await notify('Kurulum tamam', 'Bundan sonraki yenilikler buraya gelecek.');
for (const i of fresh.slice(0, 15))
  await notify(`${i.platform}: ${i.title}`, `${i.what} (${i.type === 'tv' ? 'dizi' : 'film'})`, i.url);
if (fresh.length > 15) await notify('Daha fazlası var', `${fresh.length - 15} yenilik daha sitede.`);

await writeFile('data.json', JSON.stringify({
  updated: new Date().toISOString(),
  seen: [...seen],
  news: [...fresh.map(i => ({ ...i, added: today })), ...state.news].slice(0, 200),
  latest: latest.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 120),
}));
console.log(`${fresh.length} yeni içerik`);
