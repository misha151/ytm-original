// ==UserScript==
// @name         YTM Original — треки без заглушек
// @namespace    ytm-original
// @version      0.13.4
// @description  Подменяет заглушённые русские треки в YouTube Music на загрузки без заглушек
// @match        https://music.youtube.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
    'use strict';

    const TAG = '[YTM-Original]';
    const GM_VERSION = '0.13.4';
    // Журнал: в консоль и в меню (последние события — чтобы видеть ошибки без консоли).
    const journal = [];
    const log = (...args) => {
        console.log(TAG, ...args);
        const text = args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        const time = new Date().toLocaleTimeString('ru-RU');
        journal.push(`${time}  ${text}`);
        if (journal.length > 40) journal.shift();
    };

    // Фильтры поиска YouTube Music (как в ytmusicapi): только песни / только видео.
    const FILTER_SONGS = 'EgWKAQIIAWoMEA4QChADEAQQCRAF';
    const FILTER_VIDEOS = 'EgWKAQIQAWoMEA4QChADEAQQCRAF';

    const TYPE_SONG = 'MUSIC_VIDEO_TYPE_ATV';
    const TYPE_CLIP = 'MUSIC_VIDEO_TYPE_OMV';

    const CHECK_TTL = 7 * 24 * 3600 * 1000; // решение «не трогать» помним неделю

    // ---------- Хранилище ----------
    // map:       заглушённый id -> оригинал {id, title}
    // originals: id оригинала -> заглушённый id
    // keep:      заглушённый id -> true (владелец вернул официальную, не трогаем)
    // checked / reasons: id -> когда и почему решили не трогать
    // artists / artistIds: русский ли исполнитель (по имени / по id канала)
    const STORE_KEY = 'ytmOriginal.v1';
    const store = loadStore();

    function loadStore() {
        const defaults = {
            auto: true, onlyRussian: true, onlyExplicit: true, preferClip: true, cutoff: '2024-01-01',
            map: {}, originals: {}, keep: {}, checked: {}, reasons: {}, artists: {}, artistIds: {},
            bad: {}, always: {}, never: {}, // забракованные версии; исполнители «всегда» / «не трогать»
        };
        let saved = {};
        try {
            saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
        } catch (e) {
            saved = {};
        }
        const result = Object.assign(defaults, saved);
        if (!saved.ver || saved.ver < 5) { // старые версии выбирали замену по другой логике
            result.checked = {};
            result.map = {};
            result.originals = {};
        }
        if (!saved.ver || saved.ver < 7) { // прошлые «без пометки E» могли быть ошибочными (данные очереди)
            Object.keys(result.reasons || {}).forEach((id) => {
                if (result.reasons[id] === 'plain') {
                    delete result.reasons[id];
                    delete result.checked[id];
                }
            });
        }
        if (!saved.ver || saved.ver < 9) { // появился выбор клипа — пересчитать замены
            result.map = {};
            result.originals = {};
            result.checked = {};
            result.reasons = {};
        }
        result.ver = 9;
        return result;
    }

    function saveStore() {
        localStorage.setItem(STORE_KEY, JSON.stringify(store));
    }

    function forgetDecisions() {
        store.checked = {};
        store.reasons = {};
        saveStore();
    }

    // ---------- Текущий трек ----------
    function player() {
        return document.getElementById('movie_player');
    }

    function currentId() {
        const p = player();
        const data = p && p.getVideoData ? p.getVideoData() : null;
        return data ? data.video_id : null;
    }

    function currentTrack() {
        const p = player();
        if (!p || !p.getVideoData) return null;
        const data = p.getVideoData();
        if (!data || !data.video_id) return null;

        const meta = navigator.mediaSession && navigator.mediaSession.metadata;
        const metaFresh = meta && meta.title && meta.title === data.title;

        return {
            id: data.video_id,
            title: data.title || (meta && meta.title) || '',
            artist: metaFresh && meta.artist ? meta.artist : (data.author || '').replace(/ - Topic$/, ''),
            duration: Math.round(p.getDuration ? p.getDuration() : 0),
        };
    }

    // ---------- Текст ----------
    function norm(text) {
        return (text || '')
            .toLowerCase()
            .replace(/ё/g, 'е')
            .replace(/[(\[][^)\]]*(feat|ft\.|prod|version|версия|clean|explicit|remaster|official|video|клип|audio|lyric)[^)\]]*[)\]]/g, ' ')
            .replace(/\s(feat|ft)\.?\s.*$/, ' ')
            .replace(/[^\p{L}\p{N}]+/gu, ' ')
            .trim();
    }

    function firstArtist(artist) {
        return (artist || '').split(/,|&| x | feat\.? | ft\.? | и /i)[0].trim();
    }

    function artistKey(artist) {
        return norm(firstArtist(artist));
    }

    function toSeconds(text) {
        return text.trim().split(':').reduce((acc, part) => acc * 60 + Number(part), 0);
    }

    function formatTime(seconds) {
        if (!seconds) return '?:??';
        return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    }

    function formatViews(n) {
        if (!n) return '';
        if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace('.', ',')} млн`;
        if (n >= 1e3) return `${Math.round(n / 1e3)} тыс.`;
        return String(n);
    }

    function runsText(x) {
        if (!x) return '';
        return x.runs ? x.runs.map((r) => r.text).join('') : (x.simpleText || '');
    }

    function findKey(obj, key) {
        if (!obj || typeof obj !== 'object') return null;
        if (obj[key]) return obj[key];
        for (const k in obj) {
            const found = findKey(obj[k], key);
            if (found) return found;
        }
        return null;
    }

    function waitFor(check, timeout) {
        return new Promise((resolve) => {
            if (check()) {
                resolve(true);
                return;
            }
            const start = Date.now();
            const timer = setInterval(() => {
                if (check()) {
                    clearInterval(timer);
                    resolve(true);
                } else if (Date.now() - start > timeout) {
                    clearInterval(timer);
                    resolve(false);
                }
            }, 40);
        });
    }

    // ---------- Внутренний API YouTube Music ----------
    async function sapisidHash() {
        const match = document.cookie.match(/(?:^|;\s*)(?:SAPISID|__Secure-3PAPISID)=([^;]+)/);
        if (!match) return null;
        const ts = Math.floor(Date.now() / 1000);
        const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`${ts} ${match[1]} ${location.origin}`));
        const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
        return `SAPISIDHASH ${ts}_${hex}`;
    }

    // anonymous: запрос без куки и авторизации — YouTube не привяжет его к аккаунту.
    // Нужно для поиска: иначе каждый запрос скрипта попадает в историю поиска владельца.
    async function innertube(endpoint, payload, language, anonymous) {
        const cfg = window.ytcfg;
        if (!cfg || !cfg.get) throw new Error('ytcfg не найден');

        const key = cfg.get('INNERTUBE_API_KEY');
        const headers = { 'Content-Type': 'application/json', 'X-Origin': location.origin };
        if (!anonymous) {
            headers['X-Goog-AuthUser'] = String(cfg.get('SESSION_INDEX') || 0);
            const auth = await sapisidHash();
            if (auth) headers.Authorization = auth;
        }

        let context = cfg.get('INNERTUBE_CONTEXT');
        if (language) context = Object.assign({}, context, { client: Object.assign({}, context.client, { hl: language }) });
        if (anonymous) context = Object.assign({}, context, { user: {} });
        const body = Object.assign({ context }, payload);

        const url = `/youtubei/v1/${endpoint}?${key ? `key=${key}&` : ''}prettyPrint=false`;
        // Таймаут 8 с: зависший запрос не должен держать скрипт.
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 8000);
        try {
            const response = await fetch(url, {
                method: 'POST', credentials: anonymous ? 'omit' : 'include', headers, body: JSON.stringify(body), signal: abort.signal,
            });
            if (!response.ok) throw new Error(`${endpoint} вернул ${response.status}`);
            return await response.json();
        } catch (e) {
            if (e.name === 'AbortError') throw new Error(`${endpoint}: нет ответа 8 с`);
            throw e;
        } finally {
            clearTimeout(timer);
        }
    }

    function eachListItem(obj, fn) {
        if (!obj || typeof obj !== 'object') return;
        if (Array.isArray(obj)) {
            obj.forEach((x) => eachListItem(x, fn));
            return;
        }
        for (const k in obj) {
            if (k === 'musicResponsiveListItemRenderer') fn(obj[k]);
            else eachListItem(obj[k], fn);
        }
    }

    function columnRuns(column) {
        return (column && column.musicResponsiveListItemFlexColumnRenderer
            && column.musicResponsiveListItemFlexColumnRenderer.text
            && column.musicResponsiveListItemFlexColumnRenderer.text.runs) || [];
    }

    function parseItems(json) {
        const items = [];
        eachListItem(json, (item) => {
            const watch = findKey(item.overlay, 'watchEndpoint')
                || findKey(item.flexColumns, 'watchEndpoint')
                || (item.playlistItemData && item.playlistItemData.videoId ? { videoId: item.playlistItemData.videoId } : null);
            if (!watch || !watch.videoId) return;

            const columns = item.flexColumns || [];
            const title = columnRuns(columns[0]).map((r) => r.text).join('');
            const subRuns = columnRuns(columns[1]);
            const artists = subRuns
                .filter((r) => JSON.stringify(r.navigationEndpoint || {}).includes('MUSIC_PAGE_TYPE_ARTIST'))
                .map((r) => r.text);
            const sub = subRuns.map((r) => r.text).join('');
            const durationRun = [...subRuns].reverse().find((r) => /^\d{1,2}:\d{2}(:\d{2})?$/.test(r.text.trim()));
            const config = watch.watchEndpointMusicSupportedConfigs
                && watch.watchEndpointMusicSupportedConfigs.watchEndpointMusicConfig;

            items.push({
                id: watch.videoId,
                title,
                artist: artists.length ? artists.join(', ') : sub,
                sub,
                duration: durationRun ? toSeconds(durationRun.text) : 0,
                explicit: JSON.stringify(item.badges || []).includes('MUSIC_EXPLICIT_BADGE'),
                type: (config && config.musicVideoType) || '',
            });
        });
        return items;
    }

    async function search(query, filter) {
        const payload = { query };
        if (filter) payload.params = filter;
        // Анонимно: поиск скрипта не должен засорять историю поиска YouTube Music.
        return parseItems(await innertube('search', payload, null, true));
    }

    // Дата публикации (YYYY-MM-DD) и просмотры видео.
    const infoCache = new Map();

    async function videoInfo(videoId) {
        if (infoCache.has(videoId)) return infoCache.get(videoId);
        const json = await innertube('player', { videoId });
        const rawDate = findKey(json, 'publishDate') || findKey(json, 'uploadDate');
        const rawViews = (json.videoDetails && json.videoDetails.viewCount) || findKey(json, 'viewCount');
        const info = {
            date: typeof rawDate === 'string' ? rawDate.slice(0, 10) : null,
            views: Number(rawViews) || 0,
        };
        infoCache.set(videoId, info);
        return info;
    }

    // ---------- Поиск версий ----------
    function score(candidate) {
        let s = 0;
        if (candidate.explicit) s += 100;
        if (candidate.type === TYPE_SONG) s += 30;
        else if (candidate.type === TYPE_CLIP) s += 20;
        if (candidate.diff <= 3) s += 30;
        else if (candidate.diff <= 10) s += 10;
        else if (candidate.diff > 30) s -= 50;
        return s;
    }

    async function findCandidates(track) {
        if (!track.title) throw new Error('у трека ещё нет названия — искать нечего');
        const artist = firstArtist(track.artist);
        const cleanTitle = track.title.replace(/[(\[][^)\]]*[)\]]/g, ' ').replace(/\s+/g, ' ').trim();
        const query = `${artist} ${cleanTitle || track.title}`.trim();
        const safeSearch = (filter) => search(query, filter).catch((e) => {
            log('ошибка поиска', e);
            return [];
        });

        const [songs, videos] = await Promise.all([safeSearch(FILTER_SONGS), safeSearch(FILTER_VIDEOS)]);
        let all = [...songs, ...videos];
        if (!all.length) all = await safeSearch(null);

        const self = all.find((c) => c.id === track.id);
        const wantTitle = norm(track.title);
        const wantArtist = norm(artist);
        const seen = new Set([track.id]);

        const list = all
            .filter((c) => {
                if (seen.has(c.id)) return false;
                seen.add(c.id);
                const title = norm(c.title);
                const titleOk = title === wantTitle
                    || (wantTitle.length >= 3 && (title.includes(wantTitle) || wantTitle.includes(title)));
                const artistOk = !wantArtist || norm(`${c.artist} ${c.sub} ${c.title}`).includes(wantArtist);
                return titleOk && artistOk;
            })
            .map((c) => Object.assign(c, { diff: track.duration && c.duration ? Math.abs(c.duration - track.duration) : 99 }))
            .map((c) => Object.assign(c, { score: score(c) }))
            .sort((a, b) => b.score - a.score);

        return { self, list };
    }

    // Выбор замены: explicit-песня, иначе самая популярная загрузка до cutoff той же длины.
    async function autoPick(self, list) {
        const explicitSong = list.find((c) => c.explicit && c.type === TYPE_SONG && c.diff <= 10);
        if (explicitSong && !(self && self.explicit)) return explicitSong;

        const pool = list
            .filter((c) => c.type !== TYPE_SONG && c.diff <= (c.type === TYPE_CLIP ? 20 : 5))
            .slice(0, 6);
        await Promise.all(pool.map(async (c) => {
            const info = await videoInfo(c.id).catch(() => ({ date: null, views: 0 }));
            c.date = info.date;
            c.views = info.views;
        }));
        const old = pool
            .filter((c) => c.date && c.date < store.cutoff)
            .sort((a, b) => b.views - a.views || a.diff - b.diff);
        return old[0] || null;
    }

    // ---------- Русский ли трек ----------
    const CYRILLIC = /[а-яё]/i;
    const RU_ARTIST = /\b(russia|russian|moscow|saint petersburg|st\.? petersburg|soviet|ukrain\w*|belarus\w*|kazakh\w*|yekaterinburg|novosibirsk|kazan|krasnodar|rostov|samara|perm|ufa|omsk|voronezh|nizhny)\b/i;

    // Ответ next по треку (кэш: нужен и для языка, и для клипа, и для пометки E).
    const nextCache = new Map();

    function nextData(videoId) {
        if (!nextCache.has(videoId)) {
            const request = innertube('next', { videoId });
            request.catch(() => nextCache.delete(videoId));
            nextCache.set(videoId, request);
        }
        return nextCache.get(videoId);
    }

    // Клип из пары «Трек / Видео», которую приложение держит в очереди (без запроса в сеть).
    function clipFromQueue(track) {
        const qs = queueStore();
        if (!qs) return null;
        let items;
        try {
            items = qs.getState().queue.items || [];
        } catch (e) {
            return null;
        }
        for (const item of items) {
            const wrapper = item.playlistPanelVideoWrapperRenderer;
            if (!wrapper) continue;
            const renderers = [wrapper.primaryRenderer && wrapper.primaryRenderer.playlistPanelVideoRenderer]
                .concat((wrapper.counterpart || []).map((c) => c.counterpartRenderer && c.counterpartRenderer.playlistPanelVideoRenderer))
                .filter(Boolean);
            if (!renderers.some((r) => r.videoId === track.id)) continue;
            const clip = renderers.find((r) => r.videoId !== track.id && JSON.stringify(r.navigationEndpoint || {}).includes(TYPE_CLIP))
                || renderers.find((r) => r.videoId !== track.id);
            if (!clip) return null;
            return {
                id: clip.videoId, title: runsText(clip.title), artist: track.artist, type: TYPE_CLIP,
                explicit: false, duration: toSeconds(runsText(clip.lengthText) || '0'), diff: 0,
            };
        }
        return null;
    }

    // Клип из переключателя «Трек / Видео» и пометка E — из очереди, иначе из карточки трека в ответе next.
    async function songCard(track) {
        const queueClip = clipFromQueue(track);
        const json = await nextData(track.id);
        let primary = null;
        let clip = null;
        (function walk(obj) {
            if (primary || !obj || typeof obj !== 'object') return;
            const wrapper = obj.playlistPanelVideoWrapperRenderer;
            const main = wrapper && wrapper.primaryRenderer && wrapper.primaryRenderer.playlistPanelVideoRenderer;
            if (main && main.videoId === track.id) {
                primary = main;
                (wrapper.counterpart || []).forEach((c) => {
                    const r = c.counterpartRenderer && c.counterpartRenderer.playlistPanelVideoRenderer;
                    if (!clip && r && r.videoId && r.videoId !== track.id) {
                        clip = {
                            id: r.videoId, title: runsText(r.title), artist: track.artist, type: TYPE_CLIP,
                            explicit: false, duration: toSeconds(runsText(r.lengthText) || '0'), diff: 0,
                        };
                    }
                });
                return;
            }
            if (obj.playlistPanelVideoRenderer && obj.playlistPanelVideoRenderer.videoId === track.id) {
                primary = obj.playlistPanelVideoRenderer;
                return;
            }
            Object.values(obj).forEach(walk);
        })(json);
        const explicit = primary ? JSON.stringify(primary.badges || []).includes('MUSIC_EXPLICIT_BADGE') : null;
        log(`«${track.artist} — ${track.title}»: клип ${queueClip ? `в очереди ${queueClip.id}` : clip ? `в next ${clip.id}` : 'не найден'}, E=${explicit}`);
        return { explicit, clip: queueClip || clip };
    }

    async function trackDetails(videoId) {
        const next = JSON.stringify(await nextData(videoId));
        const lyricsId = (next.match(/"browseId":"(MPLY[^"]+)"/) || [])[1];
        const artistId = (next.match(/"browseId":"(UC[\w-]{22})"/) || [])[1];
        let lyrics = null;
        if (lyricsId) {
            const page = await innertube('browse', { browseId: lyricsId });
            const shelf = findKey(page, 'musicDescriptionShelfRenderer');
            lyrics = shelf && shelf.description ? runsText(shelf.description) : null;
        }
        return { lyrics, artistId };
    }

    async function artistIsRussian(artistId) {
        if (artistId in store.artistIds) return store.artistIds[artistId];
        const page = await innertube('browse', { browseId: artistId }, 'en');
        const header = findKey(page, 'musicImmersiveHeaderRenderer') || findKey(page, 'musicVisualHeaderRenderer') || findKey(page, 'header') || {};
        const description = header.description ? runsText(header.description) : JSON.stringify(header);
        const ru = RU_ARTIST.test(description) || CYRILLIC.test(runsText(header.title));
        store.artistIds[artistId] = ru;
        return ru;
    }

    async function isRussian(track) {
        const key = artistKey(track.artist);
        let ru;
        let how;
        if (CYRILLIC.test(`${track.title} ${track.artist}`)) {
            ru = true;
            how = 'кириллица в названии';
        } else if (key && key in store.artists) {
            ru = store.artists[key];
            how = 'исполнитель уже проверен';
        } else {
            const details = await trackDetails(track.id).catch(() => ({}));
            if (details.lyrics) {
                ru = CYRILLIC.test(details.lyrics);
                how = ru ? 'текст песни на кириллице' : 'текст песни не на кириллице';
            } else if (details.artistId) {
                ru = await artistIsRussian(details.artistId).catch(() => false);
                how = ru ? 'в описании исполнителя — Россия/СНГ' : 'в описании исполнителя нет России/СНГ';
            } else {
                ru = false;
                how = 'нет данных';
            }
            if (key) store.artists[key] = ru;
        }
        log(`«${track.artist} — ${track.title}»: ${ru ? 'русский' : 'не русский'} (${how})`);
        return ru;
    }

    // ---------- Решение по треку ----------
    const lists = new Map(); // id -> найденные версии (для меню)

    function isChecked(id) {
        const at = store.checked[id];
        return at && Date.now() - at < CHECK_TTL;
    }

    function markChecked(id, reason) {
        store.checked[id] = Date.now();
        store.reasons[id] = reason;
        saveStore();
    }

    // Возвращает {best, reason}: best — оригинал или null, reason — почему не трогаем.
    async function resolveTrack(track) {
        const key = artistKey(track.artist);
        if (key && store.never[key]) return { best: null, reason: 'never' }; // «не трогать» важнее всего
        if (store.map[track.id]) return { best: store.map[track.id], reason: 'original' };
        if (store.keep[track.id]) return { best: null, reason: 'kept' };
        const forced = Boolean(key && store.always[key]); // «всегда подменять» — без проверок языка и E
        if (isChecked(track.id)) return { best: null, reason: store.reasons[track.id] || 'none' };

        const foreignKnown = store.onlyRussian && !forced && key && store.artists[key] === false && !CYRILLIC.test(`${track.title} ${track.artist}`);
        if (foreignKnown) {
            markChecked(track.id, 'foreign');
            return { best: null, reason: 'foreign' };
        }

        // Проверка языка и поиск версий — одновременно, чтобы не терять время.
        const candidates = findCandidates(track);
        if (store.onlyRussian && !forced && !(await isRussian(track))) {
            candidates.catch(() => null);
            markChecked(track.id, 'foreign');
            return { best: null, reason: 'foreign' };
        }

        const card = await songCard(track).catch((e) => {
            log('карточка трека не получена', e);
            return { explicit: null, clip: null };
        });
        const { self, list } = await candidates;
        lists.set(track.id, list);

        // Пометка E: из карточки трека, иначе из поиска. Не узнали — не отсекаем.
        const explicit = card.explicit != null ? card.explicit : (self ? self.explicit : null);
        if (store.onlyExplicit && !forced && explicit === false) {
            markChecked(track.id, 'plain');
            log(`«${track.artist} — ${track.title}»: без пометки E — не трогаю`);
            return { best: null, reason: 'plain' };
        }

        // Есть официальный клип (переключатель «Видео») — берём его, иначе ищем загрузку без заглушек.
        // Версии, забракованные кнопкой «Выбрать другую версию», пропускаем.
        const bad = store.bad[track.id] || [];
        const clip = card.clip && !bad.includes(card.clip.id) ? card.clip : null;
        const best = (store.preferClip && clip) || await autoPick(self, list.filter((c) => !bad.includes(c.id)));
        if (best === card.clip && best) log(`«${track.artist} — ${track.title}»: есть клип — включаю версию «Видео»`);
        if (list.length) {
            console.table(list.slice(0, 12).map((c) => ({
                id: c.id, title: c.title, type: c.type.replace('MUSIC_VIDEO_TYPE_', ''), explicit: c.explicit,
                duration: formatTime(c.duration), diff: c.diff, date: c.date || '', views: c.views || '',
            })));
        }
        if (best) {
            store.map[track.id] = {
                id: best.id, title: best.title, type: best.type,
                artist: track.artist, ctitle: track.title, cduration: track.duration, // данные заглушённого трека
            };
            store.originals[best.id] = track.id;
            saveStore();
            log(`замена ${track.id} -> ${best.id} (${best.title})`);
            return { best, reason: 'original' };
        }
        markChecked(track.id, 'none');
        log(`«${track.artist} — ${track.title}»: версии без заглушек не нашлось`);
        return { best: null, reason: 'none' };
    }

    // ---------- Очередь и переключение ----------
    function storeOf(node) {
        if (!node) return null;
        const options = [
            node.queue && node.queue.store && node.queue.store.store,
            node.queue && node.queue.store,
            node.store && node.store.store,
            node.store,
            node,
        ];
        return options.find((s) => s && typeof s.dispatch === 'function' && typeof s.getState === 'function') || null;
    }

    function storeItems(store) {
        try {
            const queue = store.getState().queue || {};
            return queue.items || [];
        } catch (e) {
            return [];
        }
    }

    // Все хранилища очередей на странице (их может быть несколько — в миксе первое бывает пустым).
    // Сначала известные места; если ни в одном нет играющего трека — все компоненты страницы и их
    // свойства на 2 уровня (YTM переносит хранилище очереди, известные места бывают пустыми).
    const storeOwners = new Map(); // хранилище -> где нашли (для журнала)
    let foundStore = null; // найденное глубоким поиском — проверяем первым
    let lastDeepScan = 0;

    function isStore(s) {
        return !!s && typeof s.dispatch === 'function' && typeof s.getState === 'function';
    }

    function hasQueueState(s) {
        try {
            const q = s.getState().queue;
            return !!q && typeof q === 'object' && Array.isArray(q.items);
        } catch (e) {
            return false;
        }
    }

    function storeHas(s, videoId) {
        return !!videoId && storeItems(s).some((item) => itemRenderers(item).some((r) => r.videoId === videoId));
    }

    function deepFindStores(add) {
        const seen = new Set();
        const scan = (obj, where, depth) => {
            if (!obj || typeof obj !== 'object' || seen.has(obj) || obj === window || obj instanceof Node) return;
            seen.add(obj);
            if (isStore(obj)) {
                add(obj, where);
                return;
            }
            if (depth <= 0) return;
            let keys;
            try {
                keys = Object.keys(obj);
            } catch (e) {
                return;
            }
            keys.forEach((k) => {
                let v;
                try {
                    v = obj[k];
                } catch (e) {
                    return;
                }
                if (v && typeof v === 'object') scan(v, `${where}.${k}`, depth - 1);
            });
        };
        document.querySelectorAll('*').forEach((node) => {
            if (!node.tagName.includes('-')) return; // только компоненты YTM
            const tag = node.tagName.toLowerCase();
            let keys;
            try {
                keys = Object.keys(node);
            } catch (e) {
                return;
            }
            ['store', 'queue', 'store_', 'queue_'].concat(keys).forEach((k) => {
                let v;
                try {
                    v = node[k];
                } catch (e) {
                    return;
                }
                if (v && typeof v === 'object') scan(v, `${tag}.${k}`, 2);
            });
        });
    }

    function allQueueStores() {
        const stores = [];
        const add = (s, where) => {
            if (!isStore(s) || stores.includes(s) || !hasQueueState(s)) return;
            stores.push(s);
            if (!storeOwners.has(s)) storeOwners.set(s, where);
        };
        if (foundStore) add(foundStore, storeOwners.get(foundStore));
        document.querySelectorAll('ytmusic-player-queue, #queue, ytmusic-app, ytmusic-player-page')
            .forEach((node) => add(storeOf(node), node.tagName.toLowerCase()));

        const playing = currentId();
        if (!stores.some((s) => storeHas(s, playing)) && Date.now() - lastDeepScan > 5000) {
            lastDeepScan = Date.now();
            deepFindStores(add);
            const hit = stores.find((s) => storeHas(s, playing));
            if (hit && hit !== foundStore) {
                foundStore = hit;
                log(`очередь: нашёл хранилище с текущим треком в ${storeOwners.get(hit)}`);
            }
        }
        return stores;
    }

    // Хранилище, в котором лежит играющий трек; иначе — самое полное.
    function queueStore() {
        const playing = currentId();
        let best = null;
        let bestScore = -1;
        allQueueStores().forEach((s) => {
            const items = storeItems(s);
            const hasPlaying = playing && items.some((item) => itemRenderers(item).some((r) => r.videoId === playing));
            const score = (hasPlaying ? 1e6 : 0) + items.length;
            if (score > bestScore) {
                best = s;
                bestScore = score;
            }
        });
        return best;
    }

    // Что видно в очередях — для журнала.
    function describeQueues() {
        const stores = allQueueStores().map((s) => {
            let keys = '';
            try {
                const queue = s.getState().queue || {};
                keys = Object.keys(queue).filter((k) => Array.isArray(queue[k])).map((k) => `${k}:${queue[k].length}`).join(',');
            } catch (e) {
                keys = 'ошибка';
            }
            return `[${storeOwners.get(s) || '?'} ${keys}]`;
        });
        const rows = document.querySelectorAll('ytmusic-player-queue-item').length;
        const lists = [...document.querySelectorAll('ytmusic-player-queue')].length;
        // Где на странице лежат данные играющего трека — подскажет, куда YTM перенёс очередь.
        const playing = currentId();
        const holders = [];
        document.querySelectorAll('*').forEach((n) => {
            if (holders.length >= 4 || !n.tagName.includes('-')) return;
            const d = n.data || (n.__data && n.__data.data);
            if (d && d.videoId === playing) holders.push(`${n.parentElement ? n.parentElement.tagName.toLowerCase() : ''}>${n.tagName.toLowerCase()}`);
        });
        return `хранилищ ${stores.length} ${stores.join(' ')}; элементов очереди ${lists}; строк-треков ${rows}; `
            + `текущий трек в разметке: ${holders.join(', ') || 'нет'}`;
    }

    // Все варианты элемента очереди: «Трек» и «Видео» (у пары разные id).
    function itemRenderers(item) {
        if (!item) return [];
        if (item.playlistPanelVideoRenderer) return [item.playlistPanelVideoRenderer];
        const wrapper = item.playlistPanelVideoWrapperRenderer;
        if (!wrapper) return [];
        return [wrapper.primaryRenderer && wrapper.primaryRenderer.playlistPanelVideoRenderer]
            .concat((wrapper.counterpart || []).map((c) => c.counterpartRenderer && c.counterpartRenderer.playlistPanelVideoRenderer))
            .filter(Boolean);
    }

    // Позиция играющего трека в очереди: по id в любом варианте; если таких несколько — выбранный.
    function currentQueueIndex(items, playingId) {
        const matches = [];
        items.forEach((item, i) => {
            if (itemRenderers(item).some((r) => r.videoId === playingId)) matches.push(i);
        });
        if (matches.length === 1) return matches[0];
        const selected = items.findIndex((item) => itemRenderers(item).some((r) => r.selected));
        if (matches.length > 1) return matches.includes(selected) ? selected : matches[0];
        if (selected >= 0) return selected;

        // Запасной путь: подсвеченная (играющая) строка в той очереди на странице, где она есть.
        let rows = [];
        let domIndex = -1;
        document.querySelectorAll('ytmusic-player-queue #contents').forEach((container) => {
            if (domIndex >= 0) return;
            const list = [...container.children].filter((n) => /QUEUE-ITEM|WRAPPER-RENDERER/.test(n.tagName));
            const i = list.findIndex((n) => n.hasAttribute('selected') || n.querySelector('[selected]')
                || n.getAttribute('play-button-state') === 'playing' || n.querySelector('[play-button-state="playing"]'));
            if (i >= 0 || list.length > rows.length) {
                rows = list;
                domIndex = i;
            }
        });
        if (domIndex >= 0 && rows.length === items.length) return domIndex;

        log(`очередь: не вижу текущий трек ${playingId}. В выбранной очереди ${items.length} шт.; `
            + `строк ${rows.length}, подсвечена ${domIndex}. ${describeQueues()}`);
        return -1;
    }

    function queueRenderer(item) {
        if (!item) return {};
        if (item.playlistPanelVideoRenderer) return item.playlistPanelVideoRenderer;
        const wrapper = item.playlistPanelVideoWrapperRenderer;
        return (wrapper && wrapper.primaryRenderer && wrapper.primaryRenderer.playlistPanelVideoRenderer) || {};
    }

    function queueTracks() {
        return [...document.querySelectorAll('ytmusic-player-queue-item')].map((node) => {
            const data = node.data || (node.__data && node.__data.data) || {};
            const length = runsText(data.lengthText);
            return {
                id: data.videoId,
                title: runsText(data.title),
                artist: (runsText(data.shortBylineText) || runsText(data.longBylineText)).split('•')[0].trim(),
                duration: /^\d{1,2}:\d{2}/.test(length) ? toSeconds(length) : 0,
                explicit: JSON.stringify(data.badges || []).includes('MUSIC_EXPLICIT_BADGE'),
            };
        }).filter((t) => t.id && t.title);
    }

    // Элемент очереди ровно для этого видео. get_queue может вернуть «обёртку», где главной стоит
    // песня-двойник (та самая заглушённая) — из обёртки достаём именно наш videoId.
    async function queueItems(videoId) {
        const json = await innertube('music/get_queue', { videoIds: [videoId] });
        let found = null;
        (function walk(obj) {
            if (found || !obj || typeof obj !== 'object') return;
            const r = obj.playlistPanelVideoRenderer;
            if (r && r.videoId === videoId) {
                found = { playlistPanelVideoRenderer: Object.assign({}, r, { selected: false }) };
                return;
            }
            Object.values(obj).forEach(walk);
        })(json);
        if (!found) log(`очередь: get_queue не вернул ${videoId}`);
        return found ? [found] : [];
    }

    function clickNext() {
        const next = document.querySelector('ytmusic-player-bar .next-button');
        if (next) next.click();
        else player().nextVideo();
    }

    function clickPrevious() {
        const prev = document.querySelector('ytmusic-player-bar .previous-button');
        if (prev) prev.click();
        else player().previousVideo();
    }

    // Сколько раз видео встречается в очереди (данные очереди, иначе строки на странице).
    function queueCount(videoId) {
        const qs = queueStore();
        try {
            const items = qs ? qs.getState().queue.items || [] : [];
            if (items.length) return items.filter((item) => itemRenderers(item).some((r) => r.videoId === videoId)).length;
        } catch (e) {
            // смотрим страницу
        }
        return [...document.querySelectorAll('ytmusic-player-queue-item')].filter((node) => {
            const data = node.data || (node.__data && node.__data.data) || {};
            return data.videoId === videoId;
        }).length;
    }

    // Та же команда, что у пункта меню «Воспроизвести далее» — приложение само ставит трек после текущего.
    async function playNextViaCommand(videoId, playing) {
        log(`очередь: позицию не вижу — вставляю ${videoId} командой «Воспроизвести далее»`);
        const app = document.querySelector('ytmusic-app');
        if (!app) return false;
        const endpoint = {
            commandMetadata: { webCommandMetadata: { sendPost: true } },
            queueAddEndpoint: {
                queueTarget: { videoId, onEmptyQueue: { watchEndpoint: { videoId } } },
                queueInsertPosition: 'INSERT_AFTER_CURRENT_VIDEO',
                commands: [],
            },
        };
        // Ждём именно НОВУЮ копию: старая могла остаться в очереди от прошлых вставок.
        const before = queueCount(videoId);
        app.dispatchEvent(new CustomEvent('yt-action', {
            bubbles: true,
            composed: true,
            detail: { actionName: 'yt-service-request', args: [app, endpoint], optionalAction: false, returnValue: [] },
        }));
        if (!(await waitFor(() => queueCount(videoId) > before, 3000))) {
            log(`очередь: команда «Воспроизвести далее» не сработала (копий было ${before}, стало ${queueCount(videoId)}) — «Далее» не жму`);
            return false;
        }
        clickNext();
        if (await waitFor(() => currentId() === videoId, 3000)) return true;
        // Заиграл не тот трек — вернуться на прежний, чтобы не уехать по очереди.
        if (currentId() !== playing) {
            log(`очередь: после «Далее» заиграл ${currentId()} — возвращаюсь назад`);
            clickPrevious();
        }
        return false;
    }

    // Работаем только через твою очередь: оригинал встаёт следующим, текущий (заглушённый) пропускается.
    // Никакой навигации — она заменяет очередь на «радио» и перезапускает трек.
    const attempts = new Map(); // videoId -> время последней попытки (защита от циклов)

    async function playVideo(videoId) {
        const last = attempts.get(videoId);
        if (last && Date.now() - last < 30000) {
            log(`повторная попытка включить ${videoId} — пропускаю, чтобы не зациклиться`);
            release(false);
            return false;
        }
        attempts.set(videoId, Date.now());

        try {
            const qs = queueStore();
            if (!qs) throw new Error('хранилище очереди не найдено');
            const items = await queueItems(videoId);
            if (!items.length) throw new Error('нет элемента очереди');

            const queue = qs.getState().queue;
            const playing = currentId();
            const index = currentQueueIndex(queue.items, playing);
            // Не нашли, где мы в очереди (бывает в миксах), — пусть вставит само приложение.
            if (index < 0) {
                if (await playNextViaCommand(videoId, playing)) return true;
                throw new Error('не получилось и через «Воспроизвести далее»');
            }

            const has = (item, id) => itemRenderers(item).some((r) => r.videoId === id);
            if (!has(queue.items[index + 1], videoId)) { // не стоит уже следующим
                qs.dispatch({
                    type: 'ADD_ITEMS',
                    payload: { nextQueueItemId: queue.nextQueueItemId, index: index + 1, items, shuffleEnabled: false, shouldAssignIds: true },
                });
                // Проверяем, что встало ровно после текущего — только тогда «Далее».
                const after = qs.getState().queue.items;
                const now = currentQueueIndex(after, playing);
                if (now < 0 || !has(after[now + 1], videoId)) throw new Error('замена встала не после текущего трека — «Далее» не жму');
            }
            clickNext();
            if (await waitFor(() => currentId() === videoId, 3000)) return true;
            log(`очередь: после «Далее» играет ${currentId()}, а не ${videoId}`);
        } catch (e) {
            log('очередь: не получилось', e);
        }
        release(false); // не вышло — трек просто играет дальше, очередь не трогаем
        return false;
    }

    async function chooseVersion(censoredId, version) {
        store.map[censoredId] = { id: version.id, title: version.title, type: version.type };
        store.originals[version.id] = censoredId;
        delete store.keep[censoredId];
        saveStore();
        attempts.delete(version.id); // ручной выбор — без защиты от повтора
        log(`${censoredId}: выбрана версия ${version.id} (${version.title}) — запомнил`);
        hold();
        if (!(await playVideo(version.id))) setState({ status: 'error' });
    }

    // «Выбрать другую версию»: забраковать играющую замену и включить следующую лучшую.
    async function pickAnother(originalId) {
        const censoredId = store.originals[originalId];
        if (!censoredId) return;
        const entry = store.map[censoredId] || {};
        const bad = store.bad[censoredId] = (store.bad[censoredId] || []).concat(originalId);
        saveStore();

        const playing = state.track || {};
        const censored = {
            id: censoredId,
            title: entry.ctitle || playing.title || '',
            artist: entry.artist || playing.artist || '',
            duration: entry.cduration || playing.duration || 0,
        };
        setState({ status: 'search' });

        const { list } = await findCandidates(censored);
        // Официальные песни (ATV) пропускаем — их звук и заменили; explicit-песню оставляем.
        const pool = list
            .filter((c) => !bad.includes(c.id) && c.id !== censoredId && c.id !== originalId)
            .filter((c) => c.type !== TYPE_SONG || c.explicit)
            .slice(0, 10);
        await Promise.all(pool.map(async (c) => {
            const info = await videoInfo(c.id).catch(() => ({ date: null, views: 0 }));
            c.date = info.date;
            c.views = info.views;
        }));
        // Сначала загрузки до cutoff по популярности, потом остальные по популярности.
        const isOld = (c) => (c.date && c.date < store.cutoff ? 1 : 0);
        pool.sort((a, b) => isOld(b) - isOld(a) || (b.views || 0) - (a.views || 0) || a.diff - b.diff);
        const next = pool[0];
        if (!next) {
            log(`${censoredId}: других версий не осталось`);
            setState({ status: 'nomore' });
            return;
        }

        delete store.originals[originalId];
        store.map[censoredId] = Object.assign({}, entry, { id: next.id, title: next.title, type: next.type });
        store.originals[next.id] = censoredId;
        saveStore();
        log(`${censoredId}: версия ${originalId} забракована, включаю ${next.id} (${next.title})`);
        hold();
        if (!(await playVideo(next.id))) setState({ status: 'error' });
    }

    // ---------- Проверка всей очереди ----------
    const scan = { running: false, done: 0, total: 0, results: [] };

    function allQueueTracks() {
        const qs = queueStore();
        let tracks = [];
        try {
            tracks = (qs ? qs.getState().queue.items : []).map((item) => {
                const r = queueRenderer(item);
                const length = runsText(r.lengthText);
                return {
                    id: r.videoId,
                    title: runsText(r.title),
                    artist: (runsText(r.shortBylineText) || runsText(r.longBylineText)).split('•')[0].trim(),
                    duration: /^\d{1,2}:\d{2}/.test(length) ? toSeconds(length) : 0,
                };
            });
        } catch (e) {
            tracks = [];
        }
        if (!tracks.length) tracks = queueTracks();
        const seen = new Set();
        return tracks.filter((t) => t.id && t.title && !store.originals[t.id] && !seen.has(t.id) && seen.add(t.id));
    }

    async function scanQueue() {
        if (scan.running) return;
        const tracks = allQueueTracks().slice(0, 200);
        Object.assign(scan, { running: true, done: 0, total: tracks.length, results: [] });
        renderAll();
        let index = 0;
        const worker = async () => {
            while (scan.running && index < tracks.length) {
                const track = tracks[index++];
                let result = { best: null, reason: 'error' };
                try {
                    result = await resolveTrack(track);
                } catch (e) {
                    log('проверка очереди', e);
                }
                scan.results.push(Object.assign({ track }, result));
                scan.done += 1;
                renderMenu();
            }
        };
        await Promise.all([worker(), worker()]); // по два трека за раз — чтобы не упереться в лимиты YouTube
        scan.running = false;
        log(`проверка очереди: ${scan.done} из ${scan.total}`);
        renderAll();
    }

    async function revertToOfficial(originalId) {
        const censoredId = store.originals[originalId];
        if (!censoredId) return;
        delete store.map[censoredId];
        delete store.originals[originalId];
        store.keep[censoredId] = true;
        saveStore();
        // Это «видео»-пара официального трека — просто нажать «Трек».
        if (songPairOf(originalId) === censoredId && await switchToSong(originalId)) {
            toggledByUs = false;
            return;
        }
        await playVideo(censoredId);
    }

    // ---------- Тишина на время решения + плавный вход ----------
    let holding = false;
    let holdTimer = null;
    let fadeTimer = null;

    function videoElement() {
        return document.querySelector('#movie_player video') || document.querySelector('video');
    }

    function hold() {
        const video = videoElement();
        if (!video) return;
        if (!holding && video.muted) return; // звук выключил сам владелец — не трогаем
        holding = true;
        clearInterval(fadeTimer);
        video.muted = true;
        clearTimeout(holdTimer);
        holdTimer = setTimeout(() => release(false), 6000);
    }

    // restart — вернуть в начало, только если трек успел заметно проиграть.
    function release(restart) {
        clearTimeout(holdTimer);
        if (!holding) return;
        holding = false;
        const video = videoElement();
        if (!video) return;
        if (restart && video.currentTime > 1.5) {
            try {
                player().seekTo(0, true);
            } catch (e) {
                video.currentTime = 0;
            }
        }
        // Плавно поднять громкость за ~250 мс, чтобы не было щелчка.
        const target = video.volume;
        let step = 0;
        video.volume = 0;
        video.muted = false;
        clearInterval(fadeTimer);
        fadeTimer = setInterval(() => {
            step += 1;
            video.volume = Math.min(target, (target * step) / 10);
            if (step >= 10) clearInterval(fadeTimer);
        }, 25);
    }

    // ---------- Предзагрузка очереди ----------
    let prefetching = false;

    async function prefetchQueue() {
        const id = currentId();
        if (prefetching || !store.auto || !id) return;
        prefetching = true;
        try {
            const queue = queueTracks();
            const index = queue.findIndex((t) => t.id === id);
            const next = queue.slice(index + 1, index + 4).filter((t) => !store.keep[t.id] && !store.originals[t.id]);
            // Только ищем замены заранее, очередь НЕ трогаем: подмена — когда трек реально начнёт играть.
            for (const t of next) {
                if (store.map[t.id] || isChecked(t.id)) continue;
                await resolveTrack(t).catch(() => null);
            }
        } finally {
            prefetching = false;
        }
    }

    // ---------- Состояние для меню ----------
    const state = { track: null, status: 'idle', list: null, listFor: null, loadingList: false };

    function setState(patch) {
        Object.assign(state, patch);
        renderAll();
    }

    // ---------- Основной цикл ----------
    let lastId = null;
    let prevId = null;
    let busy = false;

    async function waitTrack(id) {
        await waitFor(() => {
            const t = currentTrack();
            return t && t.id === id && t.duration > 0 && t.title;
        }, 3000);
        const track = currentTrack();
        return track && track.id === id ? track : null;
    }

    // ---------- Переключатель «Трек / Видео» ----------
    let toggledByUs = false; // режим «Видео» включили мы — на следующем треке вернём «Трек»

    function pressElement(node) {
        ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach((type) => {
            node.dispatchEvent(new MouseEvent(type, { bubbles: true, composed: true, cancelable: true, view: window }));
        });
        node.click();
    }

    function avButtons() {
        const root = document.querySelector('ytmusic-av-toggle');
        if (!root || root.hasAttribute('toggle-disabled') || root.hidden) return null;
        const byText = (re) => [...root.querySelectorAll('*')]
            .filter((n) => re.test((n.textContent || '').trim()))
            .sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0];
        const video = root.querySelector('.video-button') || byText(/^(видео|video)$/i);
        const song = root.querySelector('.song-button') || byText(/^(трек|песня|song)$/i);
        return video && song ? { video, song } : null;
    }

    // id «песни»-пары для текущего id, если сейчас играет её «видео» (по данным очереди).
    function songPairOf(id) {
        const qs = queueStore();
        if (!qs) return null;
        try {
            for (const item of qs.getState().queue.items || []) {
                const wrapper = item.playlistPanelVideoWrapperRenderer;
                if (!wrapper) continue;
                const primary = wrapper.primaryRenderer && wrapper.primaryRenderer.playlistPanelVideoRenderer;
                const others = (wrapper.counterpart || []).map((c) => c.counterpartRenderer && c.counterpartRenderer.playlistPanelVideoRenderer).filter(Boolean);
                const all = [primary].concat(others).filter(Boolean);
                if (!all.some((r) => r.videoId === id)) continue;
                const song = all.find((r) => JSON.stringify(r.navigationEndpoint || {}).includes(TYPE_SONG));
                return song && song.videoId !== id ? song.videoId : null;
            }
        } catch (e) {
            return null;
        }
        return null;
    }

    // Нажать «Видео» для текущего трека. true — трек сменился на клип на том же месте очереди.
    async function switchToVideo(censoredId) {
        const buttons = avButtons();
        if (!buttons) {
            log('переключатель «Трек / Видео» не найден');
            return false;
        }
        pressElement(buttons.video);
        const ok = await waitFor(() => currentId() && currentId() !== censoredId, 3000);
        if (!ok) {
            log('нажал «Видео», но трек не сменился');
            return false;
        }
        const clipId = currentId();
        const playing = currentTrack();
        store.map[censoredId] = Object.assign({ title: playing ? playing.title : '' }, store.map[censoredId], { id: clipId, type: TYPE_CLIP });
        store.originals[clipId] = censoredId;
        saveStore();
        toggledByUs = true;
        log(`${censoredId}: включил «Видео» -> ${clipId}`);
        return true;
    }

    async function switchToSong(fromId) {
        const buttons = avButtons();
        if (!buttons) return false;
        pressElement(buttons.song);
        return waitFor(() => currentId() && currentId() !== fromId, 3000);
    }

    // Клип — через переключатель, остальное — вставкой в очередь.
    async function playReplacement(censoredId, replacement) {
        if (replacement.type === TYPE_CLIP && await switchToVideo(censoredId)) return true;
        return playVideo(replacement.id);
    }

    async function onNewTrack(id) {
        // Режим «Видео» включали мы, а это уже другой трек: если он сейчас «видео» — вернуть «Трек».
        if (toggledByUs && !store.originals[id]) {
            toggledByUs = false;
            if (songPairOf(id)) {
                hold();
                log(`${id}: следующий трек тоже в режиме «Видео» — возвращаю «Трек»`);
                if (await switchToSong(id)) return; // новый id обработает следующий тик
            }
        }
        if (store.originals[id]) {
            release(true);
            setState({ track: await waitTrack(id), status: 'original', list: null, listFor: null });
            return;
        }
        if (!store.auto) {
            release(false);
            setState({ track: await waitTrack(id), status: 'off', list: null, listFor: null });
            return;
        }
        // Исполнитель в списке «не трогать» — ничего не подменяем, даже если замена уже была найдена.
        const playingNow = currentTrack();
        const nowKey = playingNow && playingNow.id === id ? artistKey(playingNow.artist) : '';
        if (nowKey && store.never[nowKey]) {
            release(false);
            setState({ track: await waitTrack(id), status: 'never', list: null, listFor: null });
            return;
        }
        // Уже играет «Видео»-вариант (клип) — его звук и так без заглушек, не трогаем.
        if (!store.map[id] && songPairOf(id)) {
            release(false);
            log(`${id}: играет «Видео»-вариант трека — не трогаю`);
            setState({ track: await waitTrack(id), status: 'video', list: null, listFor: null });
            return;
        }
        // Оригинал только что отыграл (стоял в очереди перед этим треком) — заглушённый тихо пропускаем.
        if (store.map[id] && prevId === store.map[id].id) {
            hold();
            clickNext();
            return;
        }
        if (store.map[id]) {
            hold();
            setState({ track: currentTrack(), status: 'search', list: null, listFor: null });
            if (!(await playReplacement(id, store.map[id])) && currentId() === id) setState({ status: 'error' });
            return;
        }
        // Раньше решили «замены нет», но в очереди у трека есть клип — берём его (это мгновенно).
        if (store.preferClip && !store.keep[id] && isChecked(id) && store.reasons[id] === 'none') {
            const clip = clipFromQueue(currentTrack() || { id, artist: '' });
            if (clip) {
                hold();
                const playing = currentTrack() || {};
                store.map[id] = { id: clip.id, title: clip.title, type: TYPE_CLIP, artist: playing.artist, ctitle: playing.title, cduration: playing.duration };
                store.originals[clip.id] = id;
                delete store.checked[id];
                saveStore();
                log(`${id}: в очереди есть клип ${clip.id} — включаю версию «Видео»`);
                if (!(await playReplacement(id, store.map[id])) && currentId() === id) setState({ status: 'error' });
                return;
            }
        }
        if (store.keep[id] || isChecked(id)) {
            release(false);
            setState({ track: await waitTrack(id), status: store.keep[id] ? 'kept' : (store.reasons[id] || 'none'), list: null, listFor: null });
            return;
        }

        hold();
        const track = await waitTrack(id);
        if (!track) {
            release(false);
            return;
        }
        setState({ track, status: 'search', list: null, listFor: null });

        let result = { best: null, reason: 'error' };
        try {
            result = await resolveTrack(track);
        } catch (e) {
            log('ошибка', e);
        }
        if (currentId() !== id) return;

        if (result.best) {
            if (!(await playReplacement(id, result.best)) && currentId() === id) setState({ status: 'error' });
            return;
        }
        release(true);
        setState({ status: result.reason });
    }

    async function tick() {
        if (busy) return;
        const id = currentId();
        if (!id || id === lastId) return;
        prevId = lastId;
        lastId = id;
        log(`новый трек ${id}`, store.map[id] ? `→ замена ${store.map[id].id}` : store.originals[id] ? '(версия без заглушек)'
            : isChecked(id) ? `(уже решено: ${store.reasons[id] || 'none'})` : '(проверяю)');
        busy = true;
        // Меню сразу показывает новый трек, даже пока идёт проверка.
        const now = currentTrack();
        if (now && now.id === id && now.title) setState({ track: now, status: 'search', list: null, listFor: null });
        try {
            // Сторож: если обработка зависла (сеть и т.п.) — через 15 с бросаем, чтобы не застрять на треке.
            let timer;
            const watchdog = new Promise((resolve) => {
                timer = setTimeout(() => {
                    log(`${id}: обработка трека зависла — пропускаю`);
                    release(false);
                    if (currentId() === id) setState({ status: 'error' });
                    resolve();
                }, 15000);
            });
            await Promise.race([onNewTrack(id), watchdog]);
            clearTimeout(timer);
        } catch (e) {
            log('ошибка', e);
            release(false);
        } finally {
            busy = false;
        }
        prefetchQueue();
    }

    // Глушим синхронно, как только видео начало грузиться — до первого звука.
    function earlyHold() {
        const id = currentId();
        if (!id || id === lastId || !store.auto) return;
        const track = currentTrack();
        const key = track && track.id === id ? artistKey(track.artist) : '';
        const knownForeign = store.onlyRussian && key && !store.always[key]
            && store.artists[key] === false && !CYRILLIC.test(`${track.title} ${track.artist}`);
        const never = key && store.never[key];
        const clean = store.originals[id] || store.keep[id] || (isChecked(id) && !store.map[id]) || knownForeign || never || (!store.map[id] && songPairOf(id));
        if (!clean) hold();
        tick();
    }

    // =====================================================================
    // Интерфейс: кнопка в верхней панели + выпадающее меню
    // =====================================================================
    const CSS = `
        .yo-btn { width: 40px; height: 40px; border-radius: 50%; border: 0; background: transparent; color: #fff;
            display: inline-flex; align-items: center; justify-content: center; cursor: pointer; position: relative;
            margin: 0 4px; padding: 0; flex: none; transition: background .15s; }
        .yo-btn:hover { background: rgba(255,255,255,.1); }
        .yo-btn.yo-fixed { position: fixed; top: 12px; right: 120px; z-index: 2200; background: rgba(33,33,33,.9); }
        .yo-btn svg { width: 24px; height: 24px; }
        .yo-dot { position: absolute; right: 7px; bottom: 7px; width: 9px; height: 9px; border-radius: 50%;
            border: 2px solid #030303; background: #717171; box-sizing: content-box; }
        .yo-dot.yo-original { background: #3ecf8e; }
        .yo-dot.yo-search { background: #f5b942; animation: yo-pulse 1s ease-in-out infinite; }
        .yo-dot.yo-none, .yo-dot.yo-error { background: #ff5c5c; }
        .yo-dot.yo-off { background: #3a3a3a; }
        @keyframes yo-pulse { 50% { opacity: .35; } }

        .yo-menu { position: fixed; z-index: 2300; width: 380px; max-height: calc(100vh - 80px); overflow: auto;
            background: #212121; border: 1px solid rgba(255,255,255,.1); border-radius: 12px; color: #fff;
            box-shadow: 0 16px 40px rgba(0,0,0,.55); font: 14px/1.4 Roboto, Arial, sans-serif;
            opacity: 0; transform: translateY(-6px); pointer-events: none; transition: opacity .15s, transform .15s; }
        .yo-menu.yo-open { opacity: 1; transform: none; pointer-events: auto; }
        .yo-menu::-webkit-scrollbar { width: 8px; }
        .yo-menu::-webkit-scrollbar-thumb { background: #4a4a4a; border-radius: 4px; }

        .yo-head { display: flex; align-items: center; gap: 12px; padding: 16px; }
        .yo-logo { width: 36px; height: 36px; border-radius: 10px; flex: none; display: flex; align-items: center;
            justify-content: center; background: linear-gradient(135deg, #ff4e45, #c3002f); }
        .yo-logo svg { width: 22px; height: 22px; }
        .yo-head-text { flex: 1; min-width: 0; }
        .yo-title { font-size: 16px; font-weight: 500; }
        .yo-sub { font-size: 12px; color: #aaa; }

        .yo-section { border-top: 1px solid rgba(255,255,255,.08); padding: 12px 16px; }
        .yo-label { font-size: 11px; font-weight: 500; letter-spacing: .08em; text-transform: uppercase; color: #8a8a8a; margin-bottom: 8px; }

        .yo-now-title { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .yo-now-artist { font-size: 13px; color: #aaa; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .yo-pill { display: inline-flex; align-items: center; gap: 6px; margin-top: 10px; padding: 4px 10px;
            border-radius: 999px; font-size: 12px; background: #333; color: #ddd; }
        .yo-pill::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
        .yo-pill.yo-original { background: rgba(62,207,142,.15); color: #3ecf8e; }
        .yo-pill.yo-search { background: rgba(245,185,66,.15); color: #f5b942; }
        .yo-pill.yo-none, .yo-pill.yo-error { background: rgba(255,92,92,.15); color: #ff7b7b; }

        .yo-actions { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
        .yo-chip { border: 1px solid rgba(255,255,255,.2); background: transparent; color: #fff; border-radius: 18px;
            padding: 6px 14px; font: 500 13px Roboto, Arial, sans-serif; cursor: pointer; transition: background .15s; }
        .yo-chip:hover { background: rgba(255,255,255,.1); }
        .yo-chip.yo-primary { background: #fff; color: #030303; border-color: #fff; }
        .yo-chip.yo-primary:hover { background: #ddd; }
        .yo-chip.yo-small { padding: 4px 10px; font-size: 12px; }
        .yo-chip.yo-on-green { background: rgba(62,207,142,.15); border-color: #3ecf8e; color: #3ecf8e; }
        .yo-chip.yo-on-grey { background: rgba(255,255,255,.12); border-color: #aaa; }

        .yo-artist-line { margin-top: 12px; font-size: 12px; color: #999; }
        .yo-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
        .yo-atag { display: inline-flex; align-items: center; gap: 6px; padding: 3px 4px 3px 10px; border-radius: 14px;
            font-size: 12px; background: #333; }
        .yo-atag.yo-always { background: rgba(62,207,142,.15); color: #3ecf8e; }
        .yo-atag-x { width: 18px; height: 18px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
            cursor: pointer; color: #aaa; }
        .yo-atag-x:hover { background: rgba(255,255,255,.15); color: #fff; }

        .yo-progress { height: 4px; border-radius: 2px; background: #3a3a3a; overflow: hidden; margin: 8px 0; }
        .yo-progress > div { height: 100%; background: #3ecf8e; transition: width .2s; }
        .yo-stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 8px 0; }
        .yo-stat { background: #2a2a2a; border-radius: 8px; padding: 8px; text-align: center; }
        .yo-stat b { display: block; font-size: 18px; font-weight: 500; }
        .yo-stat span { font-size: 11px; color: #999; }
        .yo-stat.yo-green b { color: #3ecf8e; }
        .yo-stat.yo-red b { color: #ff7b7b; }
        .yo-scan-item { display: flex; gap: 8px; align-items: baseline; padding: 4px 0; font-size: 13px; }
        .yo-scan-item .yo-vtitle { flex: 1; min-width: 0; }
        .yo-scan-kind { flex: none; font-size: 11px; color: #999; }
        .yo-subhead { font-size: 12px; color: #aaa; margin: 10px 0 2px; }
        .yo-journal { font: 11px/1.5 Consolas, 'Roboto Mono', monospace; color: #aaa; background: #181818; border-radius: 6px;
            padding: 8px; max-height: 160px; overflow: auto; word-break: break-word; user-select: text; }

        .yo-version { display: flex; gap: 10px; align-items: center; padding: 8px; margin: 0 -8px; border-radius: 8px; cursor: pointer; }
        .yo-version:hover { background: rgba(255,255,255,.08); }
        .yo-version.yo-current { background: rgba(62,207,142,.1); }
        .yo-tag { flex: none; min-width: 52px; text-align: center; font-size: 11px; font-weight: 500; padding: 3px 6px;
            border-radius: 4px; background: #3a3a3a; color: #ddd; }
        .yo-tag.yo-explicit { background: #5c1a1a; color: #ffb4b4; }
        .yo-vtext { flex: 1; min-width: 0; }
        .yo-vtitle { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .yo-vmeta { font-size: 12px; color: #999; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .yo-best { flex: none; font-size: 11px; color: #3ecf8e; }
        .yo-empty { color: #999; font-size: 13px; padding: 4px 0; }

        .yo-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 7px 0; cursor: pointer; }
        .yo-row-text { font-size: 14px; }
        .yo-row-hint { font-size: 12px; color: #999; }
        .yo-switch { flex: none; width: 36px; height: 20px; border-radius: 10px; background: #4a4a4a; position: relative; transition: background .15s; }
        .yo-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%;
            background: #fff; transition: transform .15s; }
        .yo-switch.yo-on { background: #3ecf8e; }
        .yo-switch.yo-on::after { transform: translateX(16px); }
        .yo-select { background: #333; color: #fff; border: 1px solid rgba(255,255,255,.15); border-radius: 6px;
            padding: 4px 8px; font: 13px Roboto, Arial, sans-serif; cursor: pointer; }

        .yo-foot { display: flex; justify-content: space-between; align-items: center; padding: 12px 16px;
            border-top: 1px solid rgba(255,255,255,.08); font-size: 12px; color: #999; }
        .yo-link { color: #aaa; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
        .yo-link:hover { color: #fff; }
    `;

    function installCss() {
        try {
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(CSS);
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
        } catch (e) {
            const style = document.createElement('style');
            style.textContent = CSS;
            document.head.appendChild(style);
        }
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
    }

    function svg(tag, attrs, children) {
        const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
        Object.entries(attrs || {}).forEach(([k, v]) => node.setAttribute(k, v));
        (children || []).forEach((c) => node.appendChild(c));
        return node;
    }

    // Иконка: эквалайзер со «снятой заглушкой».
    function iconWave() {
        const bars = [[3, 6], [7.5, 14], [12, 20], [16.5, 12], [21, 6]]; // [центр по x, высота]
        return svg('svg', { viewBox: '0 0 24 24', fill: 'currentColor' },
            bars.map(([x, h]) => svg('rect', { x: x - 1.25, y: 12 - h / 2, width: 2.5, height: h, rx: 1.25 })));
    }

    const STATUS = {
        idle: { text: 'Ждёт трек', cls: '' },
        search: { text: 'Ищу версию без заглушек…', cls: 'yo-search' },
        original: { text: 'Играет версия без заглушек', cls: 'yo-original' },
        none: { text: 'Сам не выбрал: нет загрузки старше заглушек — выбери версию ниже', cls: 'yo-none' },
        foreign: { text: 'Не русский трек — не трогаю', cls: '' },
        plain: { text: 'Без пометки E — не трогаю', cls: '' },
        kept: { text: 'Официальная — выбрано тобой', cls: '' },
        never: { text: 'Исполнитель в списке «не трогать»', cls: '' },
        nomore: { text: 'Других версий не осталось', cls: 'yo-none' },
        video: { text: 'Играет «Видео» — звук без заглушек', cls: 'yo-original' },
        off: { text: 'Подмена выключена', cls: 'yo-off' },
        error: { text: 'Ошибка — подробности в консоли', cls: 'yo-error' },
    };

    const ui = { button: null, dot: null, menu: null, open: false };

    function buildButton() {
        const button = el('button', 'yo-btn');
        button.title = 'Без заглушек';
        button.appendChild(iconWave());
        const dot = el('span', 'yo-dot');
        button.appendChild(dot);
        button.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleMenu();
        });
        ui.button = button;
        ui.dot = dot;
        return button;
    }

    // Встраиваем кнопку в верхнюю панель рядом с аватаркой; если панели нет — фиксированно справа сверху.
    function mountButton() {
        if (!ui.button) buildButton();
        const right = document.querySelector('ytmusic-nav-bar #right-content') || document.querySelector('ytmusic-nav-bar .right-content');
        if (right) {
            if (ui.button.parentElement !== right) {
                ui.button.classList.remove('yo-fixed');
                right.insertBefore(ui.button, right.firstChild);
            }
        } else if (!ui.button.isConnected) {
            ui.button.classList.add('yo-fixed');
            document.body.appendChild(ui.button);
        }
    }

    function buildMenu() {
        const menu = el('div', 'yo-menu');
        menu.addEventListener('click', (e) => e.stopPropagation());
        document.body.appendChild(menu);
        document.addEventListener('click', () => ui.open && toggleMenu(false));
        document.addEventListener('keydown', (e) => e.key === 'Escape' && ui.open && toggleMenu(false));
        window.addEventListener('resize', () => ui.open && placeMenu());
        ui.menu = menu;
    }

    function placeMenu() {
        const rect = ui.button && ui.button.isConnected ? ui.button.getBoundingClientRect() : null;
        if (rect && rect.width) {
            ui.menu.style.top = `${rect.bottom + 8}px`;
            ui.menu.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
        } else { // кнопки на странице нет — открываем у правого верхнего угла, под иконкой расширения
            ui.menu.style.top = '8px';
            ui.menu.style.right = '16px';
        }
    }

    function toggleMenu(force) {
        if (!ui.menu) buildMenu();
        ui.open = force == null ? !ui.open : force;
        if (ui.open) {
            placeMenu();
            loadVersions();
        }
        ui.menu.classList.toggle('yo-open', ui.open);
        renderMenu();
    }

    // Версии для меню грузим только когда меню открыто.
    async function loadVersions() {
        const track = state.track;
        if (!track || state.loadingList) return;
        const censoredId = store.originals[track.id] || track.id;
        if (state.listFor === censoredId) return;
        if (lists.has(censoredId)) {
            setState({ list: lists.get(censoredId), listFor: censoredId });
            return;
        }
        // Ищем по данным заглушённого трека (если играет замена — её название другое).
        const entry = store.map[censoredId] || {};
        const lookup = {
            id: censoredId,
            title: entry.ctitle || track.title,
            artist: entry.artist || track.artist,
            duration: entry.cduration || track.duration,
        };
        if (!lookup.title) return; // название ещё не подгрузилось — меню перерисуется позже
        setState({ loadingList: true });
        try {
            const { list } = await findCandidates(lookup);
            const top = list.slice(0, 8);
            await Promise.all(top.map(async (c) => {
                const info = await videoInfo(c.id).catch(() => ({}));
                c.date = info.date;
                c.views = info.views;
            }));
            if (list.length) lists.set(censoredId, list); // пустой результат не запоминаем — вдруг была ошибка сети
            if (state.track && state.track.id === track.id) setState({ list, listFor: censoredId });
        } catch (e) {
            log('версии для меню', e);
        } finally {
            setState({ loadingList: false });
        }
    }

    function switchRow(text, hint, value, onChange) {
        const row = el('div', 'yo-row');
        const label = el('div');
        label.appendChild(el('div', 'yo-row-text', text));
        if (hint) label.appendChild(el('div', 'yo-row-hint', hint));
        const sw = el('div', `yo-switch${value ? ' yo-on' : ''}`);
        row.append(label, sw);
        row.addEventListener('click', () => onChange(!value));
        return row;
    }

    function versionRow(c, track, isCurrent, isBest) {
        const row = el('div', `yo-version${isCurrent ? ' yo-current' : ''}`);
        const kind = c.type === TYPE_SONG ? 'песня' : c.type === TYPE_CLIP ? 'клип' : 'видео';
        row.appendChild(el('span', `yo-tag${c.explicit ? ' yo-explicit' : ''}`, c.explicit ? `E · ${kind}` : kind));

        const text = el('div', 'yo-vtext');
        text.appendChild(el('div', 'yo-vtitle', c.title));
        const meta = [c.artist, formatTime(c.duration)];
        if (c.date) meta.push(`загружено ${c.date.slice(0, 4)}`);
        if (c.views) meta.push(`${formatViews(c.views)} просм.`);
        text.appendChild(el('div', 'yo-vmeta', meta.filter(Boolean).join(' · ')));
        row.appendChild(text);

        if (isCurrent) row.appendChild(el('span', 'yo-best', 'играет'));
        else if (isBest) row.appendChild(el('span', 'yo-best', 'выбрано'));

        row.addEventListener('click', () => {
            if (isCurrent) return;
            toggleMenu(false);
            const censoredId = store.originals[track.id] || track.id;
            chooseVersion(censoredId, c);
        });
        return row;
    }

    // list: 'always' | 'never' | null (убрать из обоих списков).
    function setArtistList(key, name, list) {
        delete store.always[key];
        delete store.never[key];
        if (list === 'always') store.always[key] = name;
        if (list === 'never') store.never[key] = name;

        if (list === 'never') {
            // Сейчас играет замена этого исполнителя — вернуть официальную.
            const playing = state.track;
            const playingCensored = playing && store.originals[playing.id];
            const playingEntry = playingCensored && store.map[playingCensored];
            const playingKey = playingEntry ? artistKey(playingEntry.artist || playing.artist) : '';

            // Забыть все найденные замены этого исполнителя.
            Object.keys(store.map).forEach((censoredId) => {
                const entry = store.map[censoredId];
                if (artistKey(entry.artist || '') !== key || censoredId === playingCensored) return;
                delete store.originals[entry.id];
                delete store.map[censoredId];
            });

            if (playingCensored && playingKey === key) {
                revertToOfficial(playing.id).then(() => delete store.keep[playingCensored]);
            }
        }
        forgetDecisions(); // прошлые решения для этого исполнителя пересчитаются
        renderAll();
    }

    function renderMenu() {
        if (!ui.menu || !ui.open) return;
        const menu = ui.menu;
        menu.replaceChildren();

        // Шапка
        const head = el('div', 'yo-head');
        const logo = el('div', 'yo-logo');
        logo.appendChild(iconWave());
        const headText = el('div', 'yo-head-text');
        headText.append(el('div', 'yo-title', 'Без заглушек'), el('div', 'yo-sub', store.auto ? 'Подмена включена' : 'Подмена выключена'));
        const mainSwitch = el('div', `yo-switch${store.auto ? ' yo-on' : ''}`);
        mainSwitch.style.cursor = 'pointer';
        mainSwitch.addEventListener('click', () => {
            store.auto = !store.auto;
            saveStore();
            renderAll();
        });
        head.append(logo, headText, mainSwitch);
        menu.appendChild(head);

        // Сейчас играет
        const now = el('div', 'yo-section');
        now.appendChild(el('div', 'yo-label', 'Сейчас играет'));
        const track = state.track;
        if (!track) {
            now.appendChild(el('div', 'yo-empty', 'Включи трек — тут появится его статус.'));
        } else {
            now.append(el('div', 'yo-now-title', track.title), el('div', 'yo-now-artist', track.artist));
            const st = STATUS[state.status] || STATUS.idle;
            now.appendChild(el('div', `yo-pill ${st.cls}`, st.text));

            const actions = el('div', 'yo-actions');
            if (store.originals[track.id] || state.status === 'nomore') {
                const originalId = track.id;
                if (store.originals[originalId]) {
                    const another = el('button', 'yo-chip yo-primary', 'Выбрать другую версию');
                    another.title = 'Тут всё ещё заглушка или звук плохой — эта версия забракуется, включится следующая';
                    another.addEventListener('click', () => pickAnother(originalId));
                    actions.appendChild(another);
                }
                const back = el('button', 'yo-chip', 'Вернуть официальную');
                back.addEventListener('click', () => {
                    toggleMenu(false);
                    revertToOfficial(originalId);
                });
                actions.appendChild(back);
            } else if (state.status === 'kept') {
                const again = el('button', 'yo-chip', 'Снова подменять');
                again.addEventListener('click', () => {
                    delete store.keep[track.id];
                    delete store.checked[track.id];
                    saveStore();
                    lastId = null;
                    toggleMenu(false);
                });
                actions.appendChild(again);
            }
            if (['foreign', 'plain', 'none'].includes(state.status)) {
                const check = el('button', 'yo-chip', 'Проверить ещё раз');
                check.addEventListener('click', () => {
                    delete store.checked[track.id];
                    const key = artistKey(track.artist);
                    if (state.status === 'foreign' && key) delete store.artists[key];
                    saveStore();
                    lastId = null;
                    toggleMenu(false);
                });
                actions.appendChild(check);
            }
            if (actions.childElementCount) now.appendChild(actions);

            // Исполнитель: «всегда подменять» / «не трогать»
            const censoredEntry = store.map[store.originals[track.id]] || {};
            const artistName = firstArtist(censoredEntry.artist || track.artist);
            const key = artistKey(artistName);
            if (key) {
                now.appendChild(el('div', 'yo-artist-line', `Исполнитель «${artistName}»:`));
                const row = el('div', 'yo-tags');
                const always = el('button', `yo-chip yo-small${store.always[key] ? ' yo-on-green' : ''}`, store.always[key] ? '✓ Всегда подменять' : 'Всегда подменять');
                always.addEventListener('click', () => setArtistList(key, artistName, store.always[key] ? null : 'always'));
                const never = el('button', `yo-chip yo-small${store.never[key] ? ' yo-on-grey' : ''}`, store.never[key] ? '✓ Не трогать' : 'Не трогать');
                never.addEventListener('click', () => setArtistList(key, artistName, store.never[key] ? null : 'never'));
                row.append(always, never);
                now.appendChild(row);
            }
        }
        menu.appendChild(now);

        // Проверка очереди
        const scanBox = el('div', 'yo-section');
        scanBox.appendChild(el('div', 'yo-label', 'Проверка очереди'));
        if (!scan.total && !scan.running) {
            scanBox.appendChild(el('div', 'yo-row-hint', 'Проверит все треки очереди заранее: где заглушки, на что заменятся, где замены нет.'));
            const start = el('button', 'yo-chip', 'Проверить очередь');
            start.style.marginTop = '8px';
            start.addEventListener('click', () => scanQueue());
            scanBox.appendChild(start);
        } else {
            const found = scan.results.filter((r) => r.best);
            const missing = scan.results.filter((r) => !r.best && r.reason === 'none');
            const skipped = scan.results.length - found.length - missing.length;

            scanBox.appendChild(el('div', 'yo-row-hint', scan.running ? `Проверено ${scan.done} из ${scan.total}…` : `Проверено треков: ${scan.done}`));
            const bar = el('div', 'yo-progress');
            const fill = el('div');
            fill.style.width = `${scan.total ? Math.round((scan.done / scan.total) * 100) : 0}%`;
            bar.appendChild(fill);
            scanBox.appendChild(bar);

            const stats = el('div', 'yo-stats');
            const stat = (cls, n, text) => {
                const box = el('div', `yo-stat ${cls}`);
                box.append(el('b', null, String(n)), el('span', null, text));
                return box;
            };
            stats.append(stat('yo-green', found.length, 'будут заменены'), stat('yo-red', missing.length, 'замены нет'), stat('', skipped, 'не трогаю'));
            scanBox.appendChild(stats);

            const listOf = (title, items, kindOf) => {
                if (!items.length) return;
                scanBox.appendChild(el('div', 'yo-subhead', title));
                items.slice(0, 15).forEach((r) => {
                    const row = el('div', 'yo-scan-item');
                    row.append(el('span', 'yo-vtitle', `${r.track.title} — ${firstArtist(r.track.artist)}`), el('span', 'yo-scan-kind', kindOf(r)));
                    scanBox.appendChild(row);
                });
                if (items.length > 15) scanBox.appendChild(el('div', 'yo-row-hint', `и ещё ${items.length - 15}`));
            };
            listOf('Будут заменены', found, (r) => (r.best.type === TYPE_CLIP ? 'клип' : r.best.type === TYPE_SONG ? 'E-песня' : 'загрузка'));
            listOf('Заглушка, но замены нет', missing, () => '');

            const again = el('button', 'yo-chip', scan.running ? 'Остановить' : 'Проверить заново');
            again.style.marginTop = '8px';
            again.addEventListener('click', () => {
                if (scan.running) {
                    scan.running = false;
                } else {
                    Object.assign(scan, { total: 0, done: 0, results: [] });
                    scanQueue();
                }
            });
            scanBox.appendChild(again);
        }
        menu.appendChild(scanBox);

        // Версии
        if (track) {
            const versions = el('div', 'yo-section');
            versions.appendChild(el('div', 'yo-label', 'Другие версии'));
            const censoredId = store.originals[track.id] || track.id;
            if (state.loadingList || state.listFor !== censoredId) {
                versions.appendChild(el('div', 'yo-empty', 'Ищу версии…'));
            } else if (!state.list.length) {
                versions.appendChild(el('div', 'yo-empty', 'Других версий не найдено.'));
            } else {
                const chosen = store.map[censoredId] && store.map[censoredId].id;
                state.list.slice(0, 8).forEach((c) => versions.appendChild(versionRow(c, track, c.id === track.id, c.id === chosen)));
                versions.appendChild(el('div', 'yo-row-hint', 'Нажми на версию — она включится и запомнится для этого трека.'));
            }
            menu.appendChild(versions);
        }

        // Настройки
        const settings = el('div', 'yo-section');
        settings.appendChild(el('div', 'yo-label', 'Настройки'));
        settings.appendChild(switchRow('Только русские треки', 'Западные не трогать', store.onlyRussian, (v) => {
            store.onlyRussian = v;
            forgetDecisions();
            renderAll();
        }));
        settings.appendChild(switchRow('Только с пометкой E', 'Заглушки бывают только в explicit-треках', store.onlyExplicit, (v) => {
            store.onlyExplicit = v;
            forgetDecisions();
            renderAll();
        }));
        settings.appendChild(switchRow('Сначала клип', 'Если у песни есть «Видео» — включать его', store.preferClip, (v) => {
            store.preferClip = v;
            forgetDecisions();
            store.map = {};
            store.originals = {};
            saveStore();
            renderAll();
        }));

        const cutoffRow = el('div', 'yo-row');
        const cutoffText = el('div');
        cutoffText.append(el('div', 'yo-row-text', 'Брать загрузки до'), el('div', 'yo-row-hint', 'Позже звук уже мог быть заглушён'));
        const select = el('select', 'yo-select');
        ['2022-01-01', '2023-01-01', '2024-01-01', '2025-01-01'].forEach((d) => {
            const option = el('option', null, `${d.slice(0, 4)} года`);
            option.value = d;
            option.selected = d === store.cutoff;
            select.appendChild(option);
        });
        select.addEventListener('change', () => {
            store.cutoff = select.value;
            forgetDecisions();
        });
        cutoffRow.append(cutoffText, select);
        settings.appendChild(cutoffRow);

        // Списки исполнителей
        settings.appendChild(el('div', 'yo-subhead', 'Исполнители'));
        const listed = Object.entries(store.always).map(([k, name]) => [k, name, 'always'])
            .concat(Object.entries(store.never).map(([k, name]) => [k, name, 'never']));
        if (!listed.length) {
            settings.appendChild(el('div', 'yo-row-hint', 'Пусто. Добавить можно кнопками у играющего трека: «Всегда подменять» / «Не трогать».'));
        } else {
            const tags = el('div', 'yo-tags');
            listed.forEach(([k, name, list]) => {
                const tag = el('span', `yo-atag${list === 'always' ? ' yo-always' : ''}`, `${list === 'always' ? 'всегда' : 'не трогать'}: ${name}`);
                const x = el('span', 'yo-atag-x', '×');
                x.title = 'Убрать из списка';
                x.addEventListener('click', () => setArtistList(k, name, null));
                tag.appendChild(x);
                tags.appendChild(tag);
            });
            settings.appendChild(tags);
        }
        menu.appendChild(settings);

        // Журнал — последние события (на него можно просто сделать скриншот, если что-то не так)
        const journalBox = el('div', 'yo-section');
        journalBox.appendChild(el('div', 'yo-label', 'Журнал'));
        const lines = el('div', 'yo-journal');
        (journal.length ? journal.slice(-10) : ['пока пусто']).forEach((line) => lines.appendChild(el('div', null, line)));
        journalBox.appendChild(lines);
        const copy = el('button', 'yo-chip yo-small', 'Скопировать журнал');
        copy.style.marginTop = '8px';
        copy.addEventListener('click', async () => {
            const text = [`YTM Original ${GM_VERSION}`, `играет: ${currentId()}`].concat(journal).join('\n');
            try {
                await navigator.clipboard.writeText(text);
                copy.textContent = 'Скопировано ✓ — вставь в чат';
            } catch (e) {
                copy.textContent = 'Не удалось — выдели текст выше';
            }
        });
        journalBox.appendChild(copy);
        menu.appendChild(journalBox);

        // Подвал
        const foot = el('div', 'yo-foot');
        foot.appendChild(el('span', null, `Подменено треков: ${Object.keys(store.map).length}`));
        const reset = el('span', 'yo-link', 'Сбросить память');
        reset.addEventListener('click', () => {
            if (!confirm('Забыть все подмены и проверки?')) return;
            // Списки исполнителей — это твои настройки, их не трогаем.
            Object.assign(store, { map: {}, originals: {}, keep: {}, checked: {}, reasons: {}, artists: {}, artistIds: {}, bad: {} });
            Object.assign(scan, { running: false, total: 0, done: 0, results: [] });
            saveStore();
            lists.clear();
            lastId = null;
            renderAll();
        });
        foot.appendChild(reset);
        menu.appendChild(foot);
    }

    function renderAll() {
        mountButton();
        const st = store.auto ? (STATUS[state.status] || STATUS.idle) : STATUS.off;
        ui.dot.className = `yo-dot ${st.cls}`;
        ui.button.title = `Без заглушек — ${st.text}`;
        if (ui.open && state.track && state.listFor !== (store.originals[state.track.id] || state.track.id)) loadVersions();
        renderMenu();
    }

    // ---------- Запуск ----------
    // Иконка расширения на панели Chrome открывает меню через этот вызов.
    window.__ytmOriginal = { toggle: () => toggleMenu() };

    try {
        installCss();
        renderAll();
    } catch (e) {
        log('интерфейс не построился', e); // подмена работает и без него
    }
    setInterval(() => {
        try {
            mountButton(); // панель YouTube Music может перерисоваться
        } catch (e) {
            // не критично
        }
    }, 2000);
    setInterval(tick, 50);
    setInterval(prefetchQueue, 4000);
    ['loadstart', 'loadedmetadata', 'durationchange', 'play', 'playing'].forEach((type) => {
        document.addEventListener(type, earlyHold, true);
    });
    log('запущен');
})();
