'use strict';
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = encodeURIComponent;

// The language profile this page is, set by the server in index.html: base is '' for the default (English)
// profile and '/<lang>' for another, whose data (follows, playlists, history, settings) is a database of its own.
const PT = window.PT || { base: '', lang: 'en', dict: null, profiles: [] };

// ---- translation. Another profile's language comes with a dictionary (PT.dict, from i18n/<lang>.json) from the
// English of each string to its own; a string it lacks stays English. Placeholders are {name}.
// t(s, params): plain text, for attributes, toasts and the tab title (escape it where it goes into markup).
// T(s, params): markup. A translated string comes in a <span class="tr" data-en="…"> that carries its English, shown
// on hover or a long press (see enTip). Params are raw text and escaped here, once; one that is markup already goes
// in as H(html). tn()/Tn() pick between the singular and plural key by n, so the dictionary holds whole sentences.
const LOC = PT.lang === 'en' ? undefined : PT.lang;   // for toLocaleString() and the like; undefined keeps English as it was
const H = html => ({ html });
const tdict = s => PT.dict && typeof PT.dict[s] === 'string' ? PT.dict[s] : null;
// the text of a piece of markup; with `en`, the translated pieces in it are put back in English
function htmlText(html, en) {
  const tp = document.createElement('template');
  tp.innerHTML = html;
  if (en) tp.content.querySelectorAll('[data-en]').forEach(x => x.replaceWith(x.dataset.en));
  return tp.content.textContent;
}
const fillText = (s, params, en) => params ? s.replace(/\{(\w+)\}/g, (m, k) => k in params
  ? (params[k] && params[k].html !== undefined ? htmlText(params[k].html, en) : String(params[k])) : m) : s;
const fillHtml = (s, params) => s.split(/(\{\w+\})/).map((x, i) => i % 2 && params && x.slice(1, -1) in params
  ? (v => v && v.html !== undefined ? v.html : esc(v))(params[x.slice(1, -1)]) : esc(x)).join('');
const t = (s, params) => fillText(tdict(s) ?? s, params);
function T(s, params) {
  const tr = tdict(s);
  if (tr === null || tr === s) return fillHtml(s, params);
  return `<span class="tr" data-en="${esc(fillText(s, params, true))}">${fillHtml(tr, params)}</span>`;
}
const tn = (n, one, many, params) => t(n === 1 ? one : many, { n, ...params });
const Tn = (n, one, many, params) => T(n === 1 ? one : many, { n, ...params });
// what goes between two sentences: Japanese puts nothing there
const SP = /^(ja|zh)/.test(PT.lang) ? '' : ' ';
let B = null;                       // boot data: settings, follows, playlists, today's tally
const CARDS = {};                   // vid -> last card object rendered

const svg = d => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
const I = {
  play: svg('M8 5v14l11-7z'),
  pause: svg('M6 19h4V5H6v14zm8-14v14h4V5h-4z'),
  vol: svg('M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z'),
  volOff: svg('M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.796 8.796 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z'),
  fs: svg('M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z'),
  fsExit: svg('M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z'),
  cc: svg('M19 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1c0 .55-.45 1-1 1H7c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1c0 .55-.45 1-1 1h-3c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1z'),
  check: svg('M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z'),
  add: svg('M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z'),
  save: svg('M14 10H3v2h11v-2zm0-4H3v2h11V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM3 16h7v-2H3v2z'),
  hide: svg('M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46A11.804 11.804 0 0 0 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78 3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z'),
  more: svg('M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z'),
  close: svg('M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z'),
  out: svg('M19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z'),
  up: svg('M7.41 15.41 12 10.83l4.59 4.58L18 14l-6-6-6 6z'),
  down: svg('M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6z'),
  trash: svg('M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z'),
  refresh: svg('M17.65 6.35A7.958 7.958 0 0 0 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0 1 12 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z'),
  list: svg('M3 6h12v2H3zm0 4h12v2H3zm0 4h8v2H3zm12 0v6l5-3z'),
  tune: svg('M15 17h6v1h-6v-1zm-4 0H3v1h8v2h1v-5h-1v2zm3-9h1V3h-1v2H3v1h11v2zm4-3v1h3V5h-3zM6 14h1V9H6v2H3v1h3v2zm4-2h11v-1H10v1z'),
  like: svg('M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z'),
  clock: svg('M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z'),
  minus: svg('M19 13H5v-2h14v2z'),
  pin: svg('M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z'),
  home: svg('M4 21V10.08l8-6.96 8 6.96V21h-6v-6h-4v6H4z'),
  grip: svg('M11 18c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2zm-2-8c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm6 4c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z'),
  dl: svg('M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z'),
  copy: svg('M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm3 4H8a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z'),
  replay: svg('M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z'),
  prev: svg('M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z'),
  next: svg('M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z'),
  dislike: svg('M15 3H6c-.83 0-1.54.5-1.84 1.22l-3.02 7.05c-.09.23-.14.47-.14.73v2c0 1.1.9 2 2 2h6.31l-.95 4.57-.03.32c0 .41.17.79.44 1.06L9.83 23l6.59-6.59c.36-.36.58-.86.58-1.41V5c0-1.1-.9-2-2-2zm4 0v12h4V3h-4z'),
};

// A page is drawn by the latest route() only. The fetches a page waits for go through fresh() (pg() for a GET):
// when the user has moved on by the time the answer is here, it throws STALE, which route() swallows, so a slow
// page never draws over the one that was asked for after it.
let routeSeq = 0;
const STALE = new Error('stale');
const fresh = async promise => { const my = routeSeq; const r = await promise; if (my !== routeSeq) throw STALE; return r; };
const pg = path => fresh(api(path));
async function api(path, body, method) {
  const opts = (body !== undefined || method)
    ? { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}), keepalive: path.startsWith('/progress/') }
    : undefined;
  let r;
  try { r = await fetch(PT.base + '/api' + path, { redirect: 'manual', ...opts }); } catch (e) { signedOut(); throw new Error(t('the server could not be reached')); }
  // Cloudflare Access answers a request whose login has run out with a redirect to its login page
  if (r.type === 'opaqueredirect' || r.status === 401) { signedOut(); throw new Error(t('the login has run out')); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof j.detail === 'string' ? j.detail : r.statusText);
  return j;
}
// The server is on the VPS behind a Cloudflare Access login. When a request fails because that login ran out (or
// the connection dropped), say so once, with a way to sign in again; reloading the page goes through the login.
let signedOutShown = false;
function signedOut() {
  if (NATIVE && NATIVE.offline) return NATIVE.offline();   // the phone shows its own screen: Try again, and the downloads
  if (signedOutShown || !document.body) return;
  signedOutShown = true;
  const el = document.createElement('div');
  el.className = 'note err signedout';
  el.innerHTML = `${T('Lost touch with the server: the login may have run out, or the connection dropped.')} <button class="pill" onclick="location.reload()">${T('Sign in again')}</button>`;
  document.body.prepend(el);
}

// A toast can carry one way back: `undo` is a function, offered as an Undo button for a few seconds.
let toastTimer, toastUndo = null;
function toast(msg, undo) {
  const box = $('#toast');
  toastUndo = undo || null;
  box.innerHTML = `<span>${esc(msg)}</span>` + (undo ? `<button data-act="undo">${T('Undo')}</button>` : '');
  box.classList.add('on'); box.classList.toggle('act', !!undo);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.classList.remove('on', 'act'); toastUndo = null; }, undo ? 8000 : 4500);
}
const fail = e => toast(t('Something went wrong: {why}', { why: e.message }));

function fmtDur(s) {
  if (!s) return '';
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
}
// "a=1&b=2" from an object, skipping empty values; href() puts it after a hash path
const qs = o => Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${enc(v)}`).join('&');
const href = (base, o) => { const q = qs(o); return base + (q ? '?' + q : ''); };
const yti = (vid, f) => `https://i.ytimg.com/vi/${vid}/${f}.jpg`;
const frameOf = q => q === 'hqdefault' ? 'hq2' : 'mq2';   // YouTube's automatic mid-video frame
// With the DeArrow setting on: the community-picked frame if there is one, else YouTube's automatic frame.
// v.da is DeArrow's answer for the video ({title, time, original}); undefined until dearrow() has asked.
function thumb(v, q = 'mqdefault') {
  if (!B.settings.dearrow) return yti(v.vid, q);
  const da = v.da;
  if (da && da.original) return yti(v.vid, q);
  if (da && da.time != null) return `https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=${v.vid}&time=${da.time}`;
  return yti(v.vid, frameOf(q));
}
const timg = (v, q = 'mqdefault', lazy = true) => `<img ${lazy ? 'loading="lazy" ' : ''}src="${thumb(v, q)}" data-tv="${v.vid}" data-q="${q}" alt="">`;
const ttl = v => (B.settings.dearrow && v.da && v.da.title) || v.title;
const tip = v => ttl(v) === v.title ? v.title : t('Original title: {title}', { title: v.title });
// A video's address; opened from a playlist it carries the playlist along, so the end screen offers that one's next
const vhref = (v, play) => {
  const pl = v.pl || (v.reason && v.reason.playlist), q = [play ? 'play=1' : '', pl ? 'pl=' + pl : ''].filter(Boolean).join('&');
  return `#/v/${v.vid}${q ? '?' + q : ''}`;
};
const vt = v => `<a class="vt" data-tt href="${vhref(v)}" title="${esc(tip(v))}">${esc(ttl(v))}</a>`;
const initial = name => esc((String(name || '?').trim()[0] || '?'));
// (f: t for an attribute, T for markup)
const seenTitle = (on, f = t) => on ? f('Unmark as watched') : f('Mark as watched');
const seenLabel = on => on ? T('Watched') : T('Mark watched');
const laterTitle = (on, f = t) => on ? f('Remove from Watch later') : f('Watch later');
const laterPill = v => `<button class="pill ${v.later ? 'on' : ''}" data-act="later" title="${esc(laterTitle(v.later))}">${I.clock}<span class="lbl">${T('Watch later')}</span></button>`;
const followLabel = on => on ? T('Following') : T('Follow');
const followBtn = (channel, on, cid) => `<button class="pill ${on ? '' : 'solid'}" data-follow="${esc(channel)}" ${cid ? `data-cid="${esc(cid)}"` : ''} data-on="${on ? 1 : 0}">${followLabel(on)}</button>`;

// ---------------------------------------------------------------- pieces

function badges(v) {
  let h = '';
  if (v.reason) {
    const to = v.reason.playlist ? `#/playlist/${v.reason.playlist}` : v.reason.discover ? '#/discover' : '';
    h += `<span class="via ${esc(v.reason.kind)}">${to ? `<a href="${to}">${esc(v.reason.text)}</a>` : esc(v.reason.text)}</span>`;
  }
  if (v.new && !B.settings.calm) h += `<span class="via new">${T('New')}</span>`;
  return h;
}
const chanLink = v => `<a href="#/channel/${enc(v.channel)}">${esc(v.channel)}</a>`;
const trim1 = n => n.toFixed(1).replace(/\.0$/, '');
function fmtViews(n) {
  if (n == null) return '';
  // another language counts in its own way ("1.2万", "120万" in Japanese)
  if (LOC) return n === 1 ? t('1 view') : t('{n} views', { n: new Intl.NumberFormat(LOC, { notation: 'compact' }).format(n) });
  if (n >= 1e9) return trim1(n / 1e9) + 'B views';
  if (n >= 1e6) return trim1(n / 1e6) + 'M views';
  if (n >= 1e4) return Math.round(n / 1e3) + 'K views';
  if (n >= 1e3) return trim1(n / 1e3) + 'K views';
  return n === 1 ? '1 view' : n + ' views';
}
const AGO = [[365, '{n} year ago', '{n} years ago'], [30, '{n} month ago', '{n} months ago'], [7, '{n} week ago', '{n} weeks ago'], [1, '{n} day ago', '{n} days ago']];
function ago(iso) {             // "8 years ago", as YouTube writes it (markup)
  if (!iso) return '';
  const days = Math.floor((Date.now() - new Date(iso + 'T00:00:00')) / 864e5);
  if (!(days >= 1)) return T('today');
  for (const [len, one, many] of AGO) {
    const n = Math.floor(days / len);
    if (n >= 1) return Tn(n, one, many);
  }
}
// "1.2M views · 8 years ago"; the calm setting leaves the view count out
function factLine(v) {
  return [B.settings.calm ? '' : fmtViews(v.views), v.pub ? `<span title="${esc(v.pub)}">${ago(v.pub)}</span>` : ''].filter(Boolean).join(' &middot; ');
}
const fmtMin = s => { const m = Math.round(s / 60); return m >= 60 ? t('{h} h {m} min', { h: Math.floor(m / 60), m: m % 60 }) : t('{m} min', { m }); };
// "Today: 2 videos, 47 min" from the server's tally of actual playback; empty until a minute has been played
const tallyText = x => x && x.secs >= 60 ? tn(x.videos, 'Today: {n} video, {time}', 'Today: {n} videos, {time}', { time: fmtMin(x.secs) }) : '';
function thumbBox(v, q) {
  return `<div class="thumb"><a href="${vhref(v)}" tabindex="-1" aria-hidden="true">${timg(v, q)}${v.dur ? `<span class="dur">${fmtDur(v.dur)}</span>` : ''}${v.frac ? `<span class="tprog"><i style="width:${Math.round(v.frac * 100)}%"></i></span>` : ''}</a>
    <button class="tbtn" data-act="seen" title="${esc(seenTitle(v.watched))}" aria-label="${esc(seenTitle(v.watched))}">${I.check}</button>
    <button class="tbtn later ${v.later ? 'on' : ''}" data-act="later" title="${esc(laterTitle(v.later))}" aria-label="${esc(laterTitle(v.later))}">${I.clock}</button></div>`;
}
const kebab = `<button class="ibtn kebab" data-act="menu" aria-label="${esc(t('More actions'))}" title="${esc(t('More actions'))}">` + I.more + '</button>';
function card(v) {
  CARDS[v.vid] = v;
  dlMark(v);
  const facts = factLine(v);
  return `<div class="card ${v.watched ? 'seen' : ''}" data-vid="${v.vid}">
    ${thumbBox(v)}
    <div class="info"><div class="text">
      ${vt(v)}
      <div class="sub">${chanLink(v)}</div>
      ${facts ? `<div class="sub">${facts}</div>` : ''}
      ${badges(v)}
    </div>${kebab}</div></div>`;
}
function compact(v) {
  CARDS[v.vid] = v;
  dlMark(v);
  const facts = factLine(v);
  return `<div class="next ${v.watched ? 'seen' : ''}" data-vid="${v.vid}">
    ${thumbBox(v)}
    <div class="text">${vt(v)}
      <div class="sub">${chanLink(v)}</div>${facts ? `<div class="sub">${facts}</div>` : ''}</div></div>`;
}
const grid = items => items.length ? `<div class="grid">${items.map(card).join('')}</div>` : `<p class="empty">${T('Nothing here yet.')}</p>`;

// Filters: a Filters button, a chip per active filter, and a collapsed panel of options.
// Every option is a link that sets one parameter in the page's own address (clicking the active one clears it),
// so filters belong to one page, show in its URL and are gone when you leave. A search sorts best match first by
// default; other lists newest first. (The names are English keys, translated where they are drawn.)
const filterGroups = (search) => ({
  len: ['Duration', [['short', 'Under 20 minutes'], ['medium', '20–60 minutes'], ['long', 'Over 1 hour']]],
  sort: ['Sort by', search ? [['', 'Best match'], ['date', 'Newest'], ['views', 'Most viewed'], ['liked', 'Best liked']] : [['', 'Newest'], ['views', 'Most viewed'], ['liked', 'Best liked']]],
});
// the filter parameters of this page that hold a known value; anything else in the address is ignored
function filterParams(p, keys) {
  const g = filterGroups(!!p.q);
  return Object.fromEntries(keys.map(k => [k, g[k][1].some(([v]) => v === p[k]) ? p[k] : '']));
}
// base: the page's hash path; keep: parameters to carry along (the search query); f: filterParams() of the page
// with `head` (trusted HTML, usually an <h2>), the bar doubles as the page heading: head on the left, Filters button on the right
function filterBar(base, keep, f, extra = '', head = '') {
  const g = filterGroups(!!keep.q);
  const link = (k, v) => href(base, { ...keep, ...f, [k]: f[k] === v ? '' : v });
  const chips = Object.keys(f).filter(k => f[k]).map(k =>
    `<a class="chip on" href="${link(k, f[k])}" title="${esc(t('Remove filter'))}">${T(g[k][1].find(([v]) => v === f[k])[1])}<span>&times;</span></a>`);
  const btn = `<button class="pill" data-act="filters" aria-expanded="false">${I.tune} ${T('Filters')}</button>`;
  return `<div class="filterbar ${head ? 'headed' : ''}">
      ${head || btn}${chips.join('')}
      <span class="grow"></span>${extra}${head ? btn : ''}</div>
    <div class="filters" hidden>${Object.keys(f).map(k => `<div><h4>${T(g[k][0])}</h4>
      ${g[k][1].map(([v, label]) => `<a href="${link(k, v)}" class="${f[k] === v ? 'on' : ''}">${T(label)}</a>`).join('')}</div>`).join('')}</div>`;
}

const SIDE_FOLLOWS = 8;             // sidebar shows this many followed channels, new uploads first
function renderSide() {
  $('#sidemore').innerHTML = `${profileLinks()}
    <h4>${T('Following')}</h4>
    ${[...B.follows].sort((x, y) => y.new - x.new).slice(0, SIDE_FOLLOWS).map(f => `<a class="item" href="#/channel/${enc(f.name)}"><span class="name">${esc(f.name)}</span>${f.new && !B.settings.calm ? `<span class="dot" title="${esc(t('{n} new', { n: f.new }))}"></span><span class="n">${f.new}</span>` : ''}</a>`).join('') || `<a class="item muted" href="#/following"><span class="name">${T('Follow a channel')}</span></a>`}
    ${B.follows.length > SIDE_FOLLOWS ? `<a class="item muted" href="#/following/channels"><span class="name">${T('Show all {n}', { n: B.follows.length })}</span></a>` : ''}
    <h4>${T('Playlists')}</h4>
    ${B.playlists.map(p => `<a class="item" href="#/playlist/${p.id}"><span class="name">${esc(p.name)}</span><span class="n">${p.done}/${p.total}</span></a>`).join('') || `<a class="item muted" href="#/playlists"><span class="name">${T('Make a playlist')}</span></a>`}`;
}
// The language profiles, each a world of its own at its own address (/ and /<lang>/): links to switch between them.
// A profile's name is written in its own language, with the English beside it on hover.
function profileLinks() {
  if (PT.profiles.length < 2) return '';
  return `<h4>${T('Language')}</h4>` + PT.profiles.map(p => `<a class="item${p.base === PT.base ? ' on' : ''}" href="${esc(p.base)}/" lang="${esc(p.lang)}" title="${esc(p.english)}"><span class="name">${esc(p.name)}</span></a>`).join('');
}
async function reboot() { B = await api('/boot'); renderSide(); }

// ---------------------------------------------------------------- pages

const main = html => { $('#main').innerHTML = html; };

// Home: what you already chose first (started videos, your queue, new uploads), then older videos of the channels
// you follow, and one or two from channels you might like. A short page with an end, not a feed.
async function pageMix(p) {
  const f = filterParams(p, ['len']);
  const d = await pg('/mix?' + qs(f));
  const v = d.lead[0];
  let lead = '';
  if (v) {
    CARDS[v.vid] = v;
    dlMark(v);   // (it is drawn here rather than by card(), which does this for the others)
    lead = `<div class="lead card ${v.watched ? 'seen' : ''}" data-vid="${v.vid}">
      ${thumbBox(v, 'hqdefault')}
      <div class="body"><div class="text">
        <div class="eyebrow">${T("Today's pick")}</div>
        ${vt(v)}
        <div class="sub">${[chanLink(v), factLine(v)].filter(Boolean).join(' &middot; ')}</div>
        ${badges(v)}
        <div class="actions">
          <button class="pill solid" data-act="watch">${I.play} ${T('Watch')}</button>
          ${laterPill(v)}
          <button class="pill ${v.watched ? 'on' : ''}" data-act="seen" title="${esc(seenTitle(v.watched))}">${I.check}<span class="lbl">${seenLabel(v.watched)}</span></button>
          <button class="pill" data-act="list">${I.save} ${T('Save')}</button>
        </div>
      </div>${kebab}</div></div>`;
  }
  const body = lead + (d.items.length ? grid(d.items) : '');
  main(filterBar('#/', {}, f, `<span class="muted">${esc(tallyText(d.today))}</span>
      <button class="pill" data-act="reshuffle" title="${esc(t('Deal different suggestions for today'))}">${I.refresh} ${T('Different suggestions')}</button>`, `<h2>${T('Home')}</h2>`)
    + (body ? body + `<div class="endnote"><p>${T('That is everything for today.')}</p></div>`
      : `<p class="empty">${f.len ? T('Nothing matches these filters. Try removing one.')
        : T('Nothing here yet. Follow a few channels or make a playlist, and Home fills up.')}</p>`));
}

// One listing page for two addresses: #/browse (a search of your own videos, or all of them) and #/channel/<name>.
async function pageBrowse(p, o = {}) {
  const channel = o.channel || '';
  const q = channel ? '' : (p.q || '').trim();
  const page = +p.page || 1;
  const f = filterParams({ ...p, q }, ['len', 'sort']);
  const base = channel ? `#/channel/${enc(channel)}` : '#/browse';
  const d = await pg('/videos?' + qs({ ...f, q, channel, page }));
  let h = '', head, after = '';
  if (d.channel) {
    const c = d.channel;
    pageTitle = channel;
    head = `<div class="avatar big">${initial(channel)}</div><h2>${esc(channel)}</h2>
      ${followBtn(channel, c.followed, c.cid)}${c.followed ? quietBtn(channel, c.quiet, true) : ''}
      <a class="pill" href="${c.cid ? `https://www.youtube.com/channel/${esc(c.cid)}` : `https://www.youtube.com/results?search_query=${enc(channel)}`}" target="_blank" rel="noopener">${I.out} ${T('On YouTube')}</a>`;
    if (c.why) after = `<p class="why">${T('Suggested: {why}.', { why: c.why })}</p>`;
  } else {
    pageTitle = q || t('Your videos');
    head = `<h2>${q ? T('Results for “{q}”', { q: d.corrected || q }) : T('Your videos')}</h2>`;
  }
  const to = n => href(base, { q, ...f, page: n });
  const pager = d.pages > 1 ? `<div class="pager">${page > 1 ? `<a class="pill" href="${to(page - 1)}">${T('Previous')}</a>` : ''}
      <span>${T('Page {page} of {pages}', { page: d.page, pages: d.pages })}</span>${page < d.pages ? `<a class="pill" href="${to(page + 1)}">${T('Next')}</a>` : ''}</div>` : '';
  h += filterBar(base, { q }, f, `<span class="muted">${Tn(d.total, '{n} video', '{n} videos', { n: d.total.toLocaleString(LOC) })}</span>`, head) + after
    + (d.corrected ? `<p class="note">${T('Nothing matches “{q}”, so these are the results for “{fixed}”.', { q, fixed: d.corrected })}</p>` : '')
    + (q && !d.items.length ? `<p class="empty">${T('Nothing among your own videos matches that.')}</p>`
      : channel && !d.items.length ? `<p class="empty">${d.channel.followed ? T('No videos of this channel here yet. Its uploads arrive with the next check (Following → Check for new uploads).') : T('No videos of this channel here yet.')}</p>`
      : grid(d.items)) + pager;
  const yts = q && page === 1 && B.has_key;   // general YouTube results under the first page of a search
  if (yts) h += `<section id="ytres" class="ytres"><h3>${T('From YouTube')}</h3><p class="empty">${T('Searching YouTube…')}</p></section>`;
  main(h);
  if (yts) ytResults(q, f.len);
}
// Fills the "From YouTube" section after your own results are on screen; does nothing if the page changed meanwhile.
async function ytResults(q, len) {
  const at = location.hash;
  let h;
  try {
    const d = await api('/ytsearch?' + qs({ q, len }));
    if (location.hash !== at) return;
    h = d.items.length ? `<div class="grid">${d.items.map(card).join('')}</div>` : `<p class="empty">${T('YouTube has nothing more for this search.')}</p>`;
  } catch (e) {
    h = `<p class="note err">${esc(e.message)}</p>`;
  }
  const el = $('#ytres');
  if (location.hash !== at || !el) return;
  el.innerHTML = `<h3>${T('From YouTube')}</h3>` + h;
  dearrow();
}

async function pageVideo(vid, autoplay, pl) {
  const v = await pg('/video/' + vid + (pl ? '?pl=' + enc(pl) : ''));
  if (pl) v.pl = pl;
  CARDS[v.vid] = v;
  pageTitle = ttl(v);
  let h = `<div class="watch"><div class="primary ${v.watched ? 'seen' : ''}" data-vid="${v.vid}">
    <div id="player" class="player">${posterHtml(v)}</div>
    <div id="subs" class="subs" hidden></div>
    <h1 data-tt title="${esc(tip(v))}">${esc(ttl(v))}</h1>
    <div class="owner">
      <div class="who"><div class="avatar">${initial(v.channel)}</div>
        <a href="#/channel/${enc(v.channel)}"><b>${esc(v.channel)}</b></a>
        ${followBtn(v.channel, v.followed, v.cid)}</div>
      <div class="actions">
        <span class="rate"><button class="pill ${v.rating > 0 ? 'on' : ''}" data-act="like" title="${esc(t('I like this: recommend more like it'))}">${I.like} ${T('Like')}</button><button
          class="pill ${v.rating < 0 ? 'on' : ''}" data-act="dislike" title="${esc(t('Not for me: recommend fewer like it'))}" aria-label="${esc(t('Dislike'))}">${I.dislike}</button></span>
        <button class="pill ${v.watched ? 'on' : ''}" data-act="seen" title="${esc(seenTitle(v.watched))}">${I.check}<span class="lbl">${seenLabel(v.watched)}</span></button>
        ${laterPill(v)}
        <button class="pill" data-act="list">${I.save} ${T('Save')}</button>
        ${dlPill(v)}
        <button class="pill" data-act="hide" title="${esc(t('Hide this video forever'))}">${I.hide} ${T('Hide')}</button>
        <a class="pill" href="${esc(v.url)}" target="_blank" rel="noopener">${I.out} YouTube</a>
      </div>
    </div>`;
  h += `<div class="desc">${factLine(v) ? `<div class="top-line">${factLine(v)}</div>` : ''}
      ${v.suggested ? `<p class="why" style="margin:0">${T('From a channel you might like: {why}.', { why: v.suggested })}</p>` : ''}
      ${v.desc ? `<div class="ytdesc ${descLong(v.desc) ? 'clamp' : ''}">${descHtml(v.desc)}</div>
        ${descLong(v.desc) ? `<button class="link" data-act="moredesc">${T('Show more')}</button>` : ''}` : ''}</div>`;
  h += '</div>';
  if (v.related.length) h += `<div class="secondary"><h3>${T('More from {channel}', { channel: v.channel })}</h3>${v.related.map(compact).join('')}</div>`;
  main(h + '</div>');
  if (autoplay) startPlayer(v.vid);
}

// YouTube's description of a video: links open in a new tab, and times ("12:34")
// become buttons that jump the player there.
const descLong = t => t.length > 400 || t.split('\n').length > 6;
function descHtml(text) {
  return esc(text)
    .replace(/https?:\/\/(?:(?!&(?:quot|#39|lt|gt);)[^\s<])+/g, m => {   // the text is escaped already: stop at a quote or bracket
      const u = m.replace(/[.,;:!?)\]]+$/, '');
      return `<a href="${u}" target="_blank" rel="noopener">${u}</a>${m.slice(u.length)}`;
    })
    .replace(/(^|[\s(\[])((?:\d{1,2}:)?\d{1,2}:\d{2})(?=$|[\s)\],.])/gm, (m, pre, t) =>
      `${pre}<button class="ts" data-act="seek" data-t="${t.split(':').reduce((a, x) => a * 60 + +x, 0)}">${t}</button>`);
}

// ---- embedded player. It is built to end: it asks once per sitting what you came for, hides the channel's other
// videos while one plays, and when the video ends it takes YouTube's end screen away and shows a stop point
// (rate it, done for now) instead of more videos. It also reports progress to the server every 15 seconds:
// the position (to resume, and for "Continue watching") and the seconds actually played (today's tally, Review).

const INTENT_TTL = 3 * 3600e3;      // a sitting: the answer is remembered this long
// what the stop screen says back, and how the Review page counts it (keys of the dictionary)
const INTENT_CAME = { learn: 'You came to learn something', unwind: 'You came to unwind', one: 'You came for one video' };
const INTENT_TIMES = { learn: '{n}× to learn something', unwind: '{n}× to unwind', one: '{n}× for one video' };
function getIntent() {
  try { const i = JSON.parse(localStorage.getItem('pt-intent')); return i && Date.now() - i.ts < INTENT_TTL ? i : null; } catch { return null; }
}
function setIntent(kind, vid) {
  try { localStorage.setItem('pt-intent', JSON.stringify({ kind, vid, ts: Date.now() })); } catch { /* private mode */ }
}
// Shown in place of the player before it starts: the first time in a sitting, and when "just this video" is over.
function intentGate(box, again) {
  box.innerHTML = again
    ? `<div class="gate"><h3>${T('You came for one video.')}</h3><p>${T('Play this one too?')}</p><div class="actions">
        <button class="pill" data-act="intent" data-kind="one">${T('Yes, this one too')}</button>
        <a class="pill solid" href="#/done">${T("No, I'm done")}</a></div></div>`
    : `<div class="gate"><h3>${T('What are you here for?')}</h3><div class="actions">
        <button class="pill" data-act="intent" data-kind="learn">${T('Learn something')}</button>
        <button class="pill" data-act="intent" data-kind="unwind">${T('Unwind')}</button>
        <button class="pill" data-act="intent" data-kind="one">${T('Just this video')}</button></div></div>`;
}

// Two ways to play, behind one small interface (time, dur, playing, seek, play, pause, destroy; the two web ones
// also rate, rates, vol, muted, loaded and, for YouTube, captions, which the control bar below uses):
// - the phone's own player (window.PTNative, the Android app's Kotlin side): it sits above the page, keeps playing
//   with the screen off, plays the phone's downloads from the file, skips SponsorBlock segments and reports
//   progress to the server itself;
// - YouTube's embedded player, for everything else.
// If the phone's player fails, YouTube's is tried.
let ytApi = null, player = null, pctl = null, progTimer = null, sbTimer = null, uiTimer = null, subsTimer = null, flushProgress = null, nativeOn = null;
const NATIVE = window.PTNative || null;
function loadYT() {
  if (!ytApi) ytApi = new Promise((res, rej) => {
    window.onYouTubeIframeAPIReady = () => res(window.YT);
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => { ytApi = null; rej(new Error(t('could not load the YouTube player'))); };
    document.head.appendChild(s);
  });
  return ytApi;
}
// What the player box shows before a video plays: its picture, to click.
const posterHtml = v => `<a class="poster" href="${vhref(v, true)}" data-act="play" aria-label="${esc(t('Play video'))}">
      ${timg(v, 'hqdefault', false)}<span class="play">${I.play}</span>${v.dur ? `<span class="dur">${fmtDur(v.dur)}</span>` : ''}</a>`;
function stopPlayer() {
  clearInterval(progTimer); clearInterval(sbTimer); clearInterval(uiTimer); clearInterval(subsTimer);
  if (pctl) { pctl.off(); pctl = null; }
  if (document.fullscreenElement && document.fullscreenElement.id === 'player') document.exitFullscreen().catch(() => { /* already out */ });
  if (flushProgress) { flushProgress(); flushProgress = null; }
  if (player) { try { player.destroy(); } catch { /* already gone */ } player = null; }
}
// The stop point: replaces the player when a video ends.
function stopScreen(vid, today) {
  const box = $('#player'), v = CARDS[vid] || {}, it = getIntent();
  if (!box) return;
  delete box.dataset.on;
  v.resume = 0;                     // Replay starts from the beginning
  const one = it && it.kind === 'one';
  const line = [esc(tallyText(today)), it ? T(INTENT_CAME[it.kind]) : ''].filter(Boolean).join(' &middot; ');
  box.innerHTML = `<div class="gate">
    <h3>${T('Finished.')}</h3>${line ? `<p>${line}</p>` : ''}
    <p class="ask">${T('Was it worth your time?')}</p>
    <div class="actions"><button class="pill ${v.rating > 0 ? 'on' : ''}" data-act="like">${I.like} ${T('Worth it')}</button>
      <button class="pill ${v.rating < 0 ? 'on' : ''}" data-act="dislike">${I.dislike} ${T('Not really')}</button></div>
    ${v.next_in && !one ? `<p>${T('Next in {playlist}: {video}', { playlist: v.next_in.playlist, video: H(`<a href="${vhref({ vid: v.next_in.vid, pl: v.next_in.pid })}">${esc(v.next_in.title)}</a>`) })}</p>` : ''}
    <div class="actions"><a class="pill solid" href="#/done">${T('Done for now')}</a><a class="pill" href="#/">${T('Back to home')}</a>
      ${!one && $('.watch .secondary') ? `<button class="pill" data-act="showrel">${T('More from {channel}', { channel: v.channel })}</button>` : ''}
      <button class="pill" data-act="play">${I.refresh} ${T('Replay')}</button></div></div>`;
}

// The language a video is spoken in, as far as the script of its title tells (the app knows nothing better). A title
// in Han characters alone ("【物理】量子力学入門") may be Japanese as well as Chinese: in the Japanese profile it is Japanese.
const titleLang = s => /[\u3040-\u30ff]/.test(s) ? 'ja' : /[\uac00-\ud7af]/.test(s) ? 'ko' : /[\u4e00-\u9fff]/.test(s) ? (PT.lang === 'ja' ? 'ja' : 'zh') : '';
function saveCaptions(on) {
  if (B.settings.captions === on) return;
  B.settings.captions = on;
  api('/settings', { captions: on }).then(s => { B.settings = s; }).catch(() => { /* still so for this video */ });
}

function ytBackend(vid, start, on, box) {
  return loadYT().then(YT => new Promise((res, rej) => {
    // this call's own box: another video's page may have made a #yt of its own while the player script loaded
    const el = box && box.isConnected && $('#yt', box);
    if (!el) return rej(new Error('gone'));   // navigated away while the player script loaded
    // Captions. The IFrame API's captions module is undocumented, and YouTube has ideas of its own: it switches
    // captions on unasked on some videos (dubbed ones, with a track made from the dubbing), and c pressed in the
    // frame toggles them without asking the page. The player says what shows through its "captionschanged"
    // event (`cur`; getOption only knows the state at the last onApiChange), and `sync()` settles that against
    // what the user wants: while the video starts the player is made to follow the setting, after that a change
    // is the user's own and the setting follows. Either way the track is the video's own language, untranslated.
    let want = !!B.settings.captions, cur = null, last = null, startedAt = 0, fixes = 0, busy = false;
    const lang = titleLang((CARDS[vid] || {}).title || '') || (PT.lang !== 'en' ? PT.lang : '');   // (a profile's videos are in its language)
    const opt = (name, to) => { try { return to === undefined ? p.getOption('captions', name) : p.setOption('captions', name, to); } catch { return null; } };
    // (settled a moment later: a change of track is reported as off, then on)
    let settle = null, look = null;
    const seen = t => { cur = t && t.languageCode ? t : null; last = cur || last; clearTimeout(settle); settle = setTimeout(sync, 400); };
    const ccOff = () => { opt('track', {}); try { p.unloadModule('captions'); } catch { /* not loaded */ } };
    // a written track in the video's language if the page was told of one, else that language by name, which
    // also finds the automatic track (the list the page gets leaves those out)
    const own = () => {
      if (!cur || fixes > 5) return;
      const real = lang && (opt('tracklist') || []).find(x => x.languageCode.startsWith(lang));
      const ok = !cur.translationLanguage && (!lang || cur.languageCode.startsWith(lang)) && (!real || cur.kind !== 'asr');
      if (ok) return;
      fixes++;
      opt('track', real || { languageCode: lang || cur.languageCode });
    };
    const ccOn = () => new Promise(done => {
      try { p.loadModule('captions'); } catch { return done(false); }
      busy = true;
      let n = 0;
      clearInterval(look);
      look = setInterval(() => {
        // loaded but showing nothing (they were switched off before): name a track
        if (!cur && ++n === 4) opt('track', lang ? { languageCode: lang } : last || (opt('tracklist') || [])[0] || {});
        if (!cur && n < 24) return;
        clearInterval(look);
        busy = false;
        own();
        done(!!cur);
      }, 250);
    });
    const sync = () => {
      if (busy) return;
      if (!!cur === want) return own();
      if (!startedAt || Date.now() - startedAt < 3000) {      // YouTube's doing, as the video starts
        if (fixes++ < 6) want ? ccOn() : ccOff();
      } else {                                                 // the user's, with c in the frame
        want = !!cur;
        saveCaptions(want);
        own();
      }
    };
    const p = new YT.Player(el, {
      // www.youtube.com rather than youtube-nocookie.com: the frame then carries the YouTube login, which gets
      // it past the "confirm you're not a bot" check YouTube puts on VPN addresses (and it shows as error 150).
      host: 'https://www.youtube.com', videoId: vid, width: '100%', height: '100%',
      // controls=0: the app draws its own bar (playerControls), which also keeps YouTube's "More videos" shelf away.
      // YouTube's keys stay on: while the frame has the keyboard (see `focus`) they are the player's keys.
      playerVars: { autoplay: 1, rel: 0, playsinline: 1, controls: 0, fs: 0, iv_load_policy: 3, start: Math.floor(start),
        ...(PT.lang !== 'en' ? { hl: PT.lang, cc_lang_pref: PT.lang } : {}) },   // a language profile: YouTube's bits in it too
      events: {
        onReady: () => {
          if (B.speed !== 1) p.setPlaybackRate(B.speed);
          if (want) ccOn();
          res({
            time: () => p.getCurrentTime ? p.getCurrentTime() : 0, dur: () => p.getDuration ? p.getDuration() : 0,
            playing: () => p.getPlayerState && p.getPlayerState() === YT.PlayerState.PLAYING,
            seek: t => p.seekTo(t, true), play: () => p.playVideo(), pause: () => p.pauseVideo(),
            rate: r => r === undefined ? p.getPlaybackRate() : p.setPlaybackRate(r),
            rates: () => p.getAvailablePlaybackRates(),
            vol: x => x === undefined ? p.getVolume() / 100 : p.setVolume(Math.round(x * 100)),
            muted: m => m === undefined ? p.isMuted() : m ? p.mute() : p.unMute(),
            loaded: () => p.getVideoLoadedFraction(),
            // captions(): whether they show; captions(on): switch them, resolving to whether they now show
            // (false when the video has none)
            captions: to => {
              if (to === undefined) return !!cur;
              want = to;
              if (!to) { ccOff(); return Promise.resolve(false); }
              return ccOn();
            },
            // The keyboard goes into the frame, where a browser extension that works on the <video> itself (a
            // speed controller, say) listens, and where YouTube's own keys do the playing. A click elsewhere
            // on the page takes it back.
            focus: () => { const f = p.getIframe(); if (f && document.activeElement !== f) f.focus({ preventScroll: true }); },
            destroy: () => { clearTimeout(settle); clearInterval(look); p.destroy(); },
          });
        },
        onApiChange: () => { if (p.getOptions().includes('captions')) seen(opt('track')); },
        onStateChange: e => {
          if (e.data === YT.PlayerState.PLAYING && !startedAt) startedAt = Date.now();
          on.tick();
          if (e.data === YT.PlayerState.ENDED) on.ended();
        },
        onError: () => on.error(t("YouTube won't play this one here (the uploader may have turned off embedding, it is gone, or YouTube wants a sign-in to prove you're not a bot).")),
      },
    });
    p.addEventListener('captionschanged', e => seen(e && e.data));
  }));
}

// The phone's player calls back through window.ptNative(event, data): 'ended' with today's tally, 'error' with why,
// 'stopped' with the position when the app stopped the page's video itself (Back on its offline screen, or a download
// played from there).
// 'youtube' says the phone's YouTube sign-in changed (data: signed in now); 'subs' answers PTNative.subtitles().
window.ptNative = (ev, data) => {
  if (ev === 'subs') return subsIn(data);
  if (ev === 'youtube') {
    toast(data ? t('Signed in to YouTube on this phone') : t('Signed out of YouTube on this phone'));
    if (location.hash.startsWith('#/setup')) route();
    return;
  }
  if (nativeOn && nativeOn[ev]) nativeOn[ev](data);
};
// The phone's own YouTube sign-in, which YouTube's player in the page then carries: null when the app is too old to
// have one, else whether it is signed in.
const ytSigned = () => NATIVE && typeof NATIVE.youtubeSignedIn === 'function' ? !!NATIVE.youtubeSignedIn() : null;
function nativeBackend(vid, start, on) {
  const v = CARDS[vid] || {};
  nativeOn = { ended: today => on.ended(today), error: why => on.error(why), stopped: at => on.stopped(at) };
  NATIVE.play(JSON.stringify({ vid, start, title: ttl(v), channel: v.channel || '', speed: B.speed, thumb: thumb(v, 'hqdefault') }));
  document.body.classList.add('native-on');
  scrollTo(0, 0);
  return Promise.resolve({
    native: true,
    time: () => NATIVE.position(), dur: () => NATIVE.duration(), playing: () => NATIVE.playing(),
    seek: t => NATIVE.seek(t), play: () => NATIVE.resume(), pause: () => NATIVE.pause(),
    destroy: () => { const mine = nativeOn; nativeOn = null; if (mine) NATIVE.stop(); document.body.classList.remove('native-on'); },
  });
}

async function startPlayer(vid) {
  const box = $('#player');
  if (!box || box.dataset.on) return;
  if (B.settings.ask_intent && !box.dataset.asked) {
    const it = getIntent();
    if (!it || (it.kind === 'one' && it.vid !== vid)) return intentGate(box, !!it);
  }
  const v = CARDS[vid] || (CARDS[vid] = { vid });
  box.dataset.on = 1;
  box.innerHTML = '<div id="yt"></div><div class="pshield"></div><div id="sbask"></div>';
  const watch = $('.watch');
  if (watch) watch.classList.add('playing');
  const start = v.resume || 0;
  let marked = !!v.watched;
  const mark = () => { if (!marked) { marked = true; setWatched(vid, true).catch(fail); } };
  let played = 0, wasPlaying = false, lastTick = Date.now(), lastSent = Date.now(), pos = 0, dur = 0, today = v.today;
  const send = () => {
    const body = { pos, dur, played };
    played = 0; lastSent = Date.now();
    return api('/progress/' + vid, body).then(r => { today = r; }).catch(() => { played += body.played; /* the next one carries them */ });
  };
  const check = () => {
    if (!player || player.native) return;   // the phone's player keeps its own account
    const now = Date.now();
    if (wasPlaying) played += Math.min((now - lastTick) / 1000, 10);
    lastTick = now;
    wasPlaying = player.playing();
    const d = player.dur(), t = player.time();
    if (!d) return;
    pos = t; dur = d;
    if (t >= d * 0.9) mark();
    if (now - lastSent >= 15000 && played > 0) send();
  };
  let done = false;
  const on = {
    tick: check,
    ended: async nativeToday => {
      if (done) return;
      done = true;
      mark();
      flushProgress = null;
      if (player && player.native) today = nativeToday || today; else { check(); await send(); }
      if ($('#player') !== box) return;   // the page moved on while that was sent
      stopPlayer();
      stopScreen(vid, today);
    },
    stopped: at => {   // the phone stopped it (nativeBackend only): back to the picture, to start again from there
      nativeOn = null;   // it is stopped already; the player's destroy must not stop whatever the phone plays now
      if (done || $('#player') !== box) return;
      done = true;
      flushProgress = null;   // the phone reported its own progress
      stopPlayer();
      delete box.dataset.on;
      if (at > 0) v.resume = at;
      if (watch) watch.classList.remove('playing');
      box.innerHTML = posterHtml(v);
    },
    error: why => {
      if (done || !$('#player') || $('#player') !== box) return;
      const native = player && player.native;
      stopPlayer();
      delete box.dataset.on;
      if (native) {   // keep what it said under the player: the fallback may fail for the same reason without saying it
        v.noNative = true; toast(t("This phone's player couldn't open it; trying another way."));
        document.querySelectorAll('.nativewhy').forEach(e => e.remove());
        box.insertAdjacentHTML('afterend', `<p class="why nativewhy">${T("This phone's player said: {why}", { why })}</p>`);
        return startPlayer(vid);
      }
      if (watch) watch.classList.remove('playing');   // nothing plays: the related list comes back
      box.innerHTML = `<div class="msg"><p>${esc(why)}${SP}<a href="https://www.youtube.com/watch?v=${vid}" target="_blank" rel="noopener">${T('Open it on YouTube instead.')}</a>
        ${ytSigned() === false ? `<br><button class="pill" data-act="ytsignin">${T('Sign in to YouTube on this phone')}</button>` : ''}</p></div>`;
    },
  };
  const make = NATIVE && !v.noNative ? nativeBackend : ytBackend;
  let p;
  try { p = await make(vid, start, on, box); } catch (e) {
    if (e.message === 'gone') return;
    return on.error(make === ytBackend ? t('Sorry, {why}.', { why: e.message }) : e.message);
  }
  if (!box.isConnected || box.dataset.on !== '1') { p.destroy(); return; }   // navigated away meanwhile
  player = p;
  flushProgress = () => { check(); if (dur) send(); };
  box.classList.toggle('mine', !!B.settings.mining && !p.native);   // subtitle mining: the picture is left to YouTube's frame
  if (p.native) return subsNative(vid, p);   // the phone's player keeps its own account
  progTimer = setInterval(check, 5000);
  const ctl = pctl = playerControls(box, p);
  sponsorWatch(vid, p, ctl);
}
// closing the tab mid-video: hand the last position and seconds to the browser to deliver
addEventListener('pagehide', () => { if (flushProgress) flushProgress(); dlFlush(); });

// The web players' own controls. YouTube's are turned off, so its title overlay and "More videos" shelf never
// show, and SponsorBlock segments can be drawn on the seek bar. A transparent shield over the video takes the
// clicks (click: play or pause, double click: fullscreen); while a YouTube video plays, each click then hands the
// keyboard to its frame (the backend's `focus`). The bar
// hides while the video plays and the mouse is still. Returns what the keyboard and SponsorBlock need.
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const clock = s => fmtDur(Math.floor(s)) || '0:00';
const rateText = r => r === 1 ? t('Normal') : r + '×';
function playerControls(box, p) {
  box.insertAdjacentHTML('beforeend', `<div class="pbar">
    <div class="pseek"><div class="ptrack"><i class="pbuf"></i><i class="pfill"></i><span class="psegs"></span></div><i class="pknob"></i><span class="ptip" hidden></span></div>
    <div class="prow">
      <button class="pbtn" data-pc="play"></button>
      <button class="pbtn" data-pc="mute"></button>
      <input class="pvol" type="range" min="0" max="100" step="5" aria-label="${esc(t('Volume'))}">
      <span class="ptime"></span><span class="pgrow"></span>
      ${p.captions ? `<button class="pbtn" data-pc="cc" title="${esc(t('Captions'))} (c)" aria-label="${esc(t('Captions'))}">${I.cc}</button>` : ''}
      <button class="pbtn prate" data-pc="rate" title="${esc(t('Speed'))} (&lt; &gt;)" aria-label="${esc(t('Speed'))}"></button>
      <button class="pbtn" data-pc="fs"></button>
    </div><div class="pmenu" hidden></div></div>`);
  const bar = $('.pbar', box), seek = $('.pseek', bar), tip = $('.ptip', bar), menu = $('.pmenu', bar), vol = $('.pvol', bar);
  const btn = k => $(`[data-pc="${k}"]`, bar);
  let segs = [], drawn = false, drag = null, idleT = null, last = {};
  const ac = new AbortController(), sig = { signal: ac.signal };   // the box outlives a player (Replay)
  const dur = () => p.dur() || 0;
  // only touch the DOM when something shown has changed
  const set = (key, val, fn) => { if (last[key] !== val) { last[key] = val; fn(val); } };
  const update = () => {
    if (player !== p) return;
    const d = dur(), at = drag !== null ? drag * d : p.time(), playing = p.playing();
    const f = d ? Math.min(1, at / d) : 0;
    set('f', f.toFixed(4), () => { $('.pfill', bar).style.width = f * 100 + '%'; $('.pknob', bar).style.left = f * 100 + '%'; });
    if (p.loaded) set('b', (p.loaded() || 0).toFixed(3), b => { $('.pbuf', bar).style.width = b * 100 + '%'; });
    set('t', clock(at) + ' / ' + clock(d), x => { $('.ptime', bar).textContent = x; });
    set('play', playing, x => { const b = btn('play'), l = x ? t('Pause') : t('Play'); b.innerHTML = x ? I.pause : I.play; b.title = l + ' (k)'; b.setAttribute('aria-label', l); });
    const m = p.muted() || p.vol() === 0;
    set('m', m, x => { const b = btn('mute'), l = x ? t('Unmute') : t('Mute'); b.innerHTML = x ? I.volOff : I.vol; b.title = l + ' (m)'; b.setAttribute('aria-label', l); });
    if (document.activeElement !== vol) set('v', m ? 0 : Math.round(p.vol() * 100), x => { vol.value = x; });
    set('r', p.rate(), x => { btn('rate').textContent = x === 1 ? '1×' : x + '×'; });
    if (p.captions) set('cc', p.captions(), x => { btn('cc').classList.toggle('on', x); box.classList.toggle('cc', x); });
    const full = document.fullscreenElement === box;
    set('fs', full, x => { const b = btn('fs'), l = x ? t('Exit fullscreen') : t('Fullscreen'); b.innerHTML = x ? I.fsExit : I.fs; b.title = l + ' (f)'; b.setAttribute('aria-label', l); });
    if (!playing) wake(true);
    if (d && segs.length && !drawn) {
      drawn = true;
      $('.psegs', bar).innerHTML = segs.map(g => `<i style="left:${100 * g.s / d}%;width:${Math.max(100 * (Math.min(g.e, d) - g.s) / d, 0.4)}%;background:${esc(g.color)}"></i>`).join('');
    }
  };
  // show the bar; unless `stay`, hide it again after a while of playing with the mouse still
  const wake = stay => {
    box.classList.remove('idle');
    clearTimeout(idleT);
    if (!stay) idleT = setTimeout(sleep, 2500);
  };
  const sleep = () => { if (player === p && p.playing() && drag === null && menu.hidden && !bar.matches(':hover')) box.classList.add('idle'); };
  const toggle = () => { p.playing() ? p.pause() : p.play(); setTimeout(update, 50); };
  const seekTo = s => { p.seek(Math.max(0, Math.min(s, dur() - 0.5))); wake(); setTimeout(update, 50); };
  const setVol = x => { x = Math.max(0, Math.min(1, x)); p.vol(x); if (x > 0 && p.muted()) p.muted(false); wake(); setTimeout(update, 50); };
  const rates = () => (p.rates && p.rates().length ? p.rates() : RATES).filter(r => r >= 0.25 && r <= 2);
  const setRate = r => { p.rate(r); setTimeout(update, 50); };
  const fs = () => (document.fullscreenElement === box ? document.exitFullscreen() : box.requestFullscreen()).catch(() => { /* refused */ });
  // the choice is kept (setting "captions") and applied to the next video too
  const cc = async () => {
    if (!p.captions) return;
    const want = !p.captions();
    saveCaptions(want);
    const on = await p.captions(want);
    if (want && !on) toast(t('No captions for this video'));
    update();
  };
  const closeMenu = () => { menu.hidden = true; };
  const openMenu = () => {
    const now = p.rate();
    menu.innerHTML = rates().map(r => `<button data-rate="${r}" class="${r === now ? 'on' : ''}">${rateText(r)}</button>`).join('');
    menu.hidden = false;
    wake(true);
  };

  // the shield: a mouse click plays or pauses; a tap shows the bar first if it was hidden
  let touch = false;
  const shield = $('.pshield', box);
  shield.addEventListener('pointerdown', e => { touch = e.pointerType === 'touch'; });
  // (the play or pause waits a moment, so that a double click, which is for fullscreen, does neither)
  let clickT = null;
  shield.addEventListener('click', e => {
    if (!menu.hidden) return closeMenu();
    if (touch && box.classList.contains('idle')) return wake();
    clearTimeout(clickT);
    if (e.detail < 2) clickT = setTimeout(() => { if (player === p) toggle(); }, 220);
  });
  shield.addEventListener('dblclick', () => { clearTimeout(clickT); fs(); });
  box.addEventListener('mousemove', () => wake(), sig);
  box.addEventListener('mouseleave', () => { if (p.playing() && drag === null && menu.hidden) box.classList.add('idle'); }, sig);
  // buttons don't take the focus from a click, so Space and the other keys stay with the player
  bar.addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });
  bar.addEventListener('click', e => {
    const r = e.target.closest('[data-rate]');
    if (r) { setRate(+r.dataset.rate); return closeMenu(); }
    const b = e.target.closest('[data-pc]');
    if (!b) return;
    const k = b.dataset.pc;
    if (k !== 'rate') closeMenu();
    if (k === 'play') toggle();
    else if (k === 'mute') { p.muted(!(p.muted() || p.vol() === 0)); if (!p.muted() && p.vol() === 0) p.vol(0.5); setTimeout(update, 50); }
    else if (k === 'rate') menu.hidden ? openMenu() : closeMenu();
    else if (k === 'fs') fs();
    else if (k === 'cc') cc();
  });
  vol.addEventListener('input', () => setVol(vol.value / 100));
  vol.addEventListener('change', () => { vol.blur(); grab(); });
  document.addEventListener('fullscreenchange', () => { update(); grab(); }, sig);
  // a click on the video or its bar hands the keyboard to the video (YouTube's frame; see ytBackend's focus)
  const grab = () => { if (p.focus && player === p) p.focus(); };
  box.addEventListener('click', e => { if (!e.target.closest('input')) grab(); }, sig);

  // the seek bar: drag to seek, hover for the time (and the segment) under the pointer
  const frac = e => { const r = seek.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); };
  const showTip = e => {
    const d = dur();
    if (!d) return;
    const x = frac(e), s = x * d, g = segs.find(g => s >= g.s && s < g.e);
    tip.textContent = clock(s) + (g ? ' · ' + g.name : '');
    tip.hidden = false;
    const w = seek.clientWidth, half = tip.offsetWidth / 2;
    tip.style.left = Math.max(half, Math.min(w - half, x * w)) + 'px';
  };
  seek.addEventListener('pointerdown', e => {
    if (e.button) return;
    e.preventDefault();
    seek.setPointerCapture(e.pointerId);
    seek.classList.add('drag');
    drag = frac(e);
    showTip(e); update();
  });
  seek.addEventListener('pointermove', e => {
    showTip(e);
    if (drag !== null) { drag = frac(e); update(); }
  });
  const endDrag = e => {
    if (drag === null) return;
    const to = e.type === 'pointerup' ? frac(e) : null;
    drag = null;
    seek.classList.remove('drag');
    if (to !== null) seekTo(to * dur());
    if (e.pointerType !== 'mouse') tip.hidden = true;
  };
  seek.addEventListener('pointerup', endDrag);
  seek.addEventListener('pointercancel', endDrag);
  seek.addEventListener('pointerleave', () => { if (drag === null) tip.hidden = true; });

  update();
  wake();
  grab();
  clearInterval(uiTimer);
  uiTimer = setInterval(update, 250);
  return {
    off: () => { ac.abort(); clearTimeout(idleT); box.classList.remove('idle', 'cc'); },
    marks: list => { segs = list; drawn = false; update(); },
    toggle, fs, cc,
    seekBy: s => seekTo(p.time() + s),
    jump: x => seekTo(x * dur()),
    volBy: dx => setVol((p.muted() ? 0 : p.vol()) + dx),
    mute: () => btn('mute').click(),
    rateBy: dir => {
      const rs = rates(), i = rs.indexOf(p.rate()), r = rs[Math.max(0, Math.min(rs.length - 1, (i < 0 ? rs.indexOf(1) : i) + dir))];
      setRate(r); wake(); toast(t('Speed: {rate}', { rate: rateText(r) }));
    },
  };
}

// SponsorBlock in the web player: segments set to "skip" are skipped with an undo; "ask" ones show a Skip button
// while they play. The seek bar shows where they are. (The phone's player does all this itself.)
async function sponsorWatch(vid, p, ctl) {
  if (!B.settings.sponsorblock) return;
  let segs;
  try { segs = (await api('/sponsor/' + vid)).segs; } catch { return; }
  if (!segs.length || player !== p) return;
  const ask = $('#sbask');
  ctl.marks(segs);
  const tick = () => {
    if (player !== p) return clearInterval(sbTimer);
    const at = p.time();
    const g = segs.find(x => at >= x.s && at < x.e - 0.5);
    if (g && g.act === 'skip' && !g.done) {
      g.done = true;
      p.seek(g.e);
      return toast(t('Skipped: {what}', { what: g.name }), () => { if (player === p) p.seek(g.s); });
    }
    const want = g && g.act === 'ask' ? g : null;
    if (ask && (ask.dataset.s || '') !== String(want ? want.s : '')) {
      ask.dataset.s = want ? want.s : '';
      ask.innerHTML = want ? `<button class="pill" data-act="sbskip" data-t="${want.e}">${T('Skip {what} ›', { what: want.name.toLowerCase() })}</button>` : '';
    }
  };
  sbTimer = setInterval(tick, 400);
}

// ---- subtitle mining (setting "mining", on in a language profile): the subtitles of a video as text, for looking
// words up and making cards while learning the language it is in.
// - In YouTube's player (a computer) the subtitles are inside YouTube's frame, out of the page's reach, so the page
//   gets out of their way instead: with the player's class "mine" the click shield keeps only the strip of the
//   control bar (style.css), and the picture is the frame's. A pop-up dictionary extension (Yomitan) then reads
//   YouTube's own captions there, and asbplayer, which finds the subtitles of an embedded YouTube video itself,
//   shows its own over the video and mines them (sentence, audio, screenshot) with its hover buttons and keys.
// - The phone's player is the app's, which fetches the subtitles (PTNative.subtitles: written ones in the video's
//   language first, else YouTube's automatic ones) and answers through ptNative('subs', …). They are drawn under the
//   player as plain text (#subs): the line playing now, with buttons to go a line back, again or ahead and to copy
//   it, and the whole transcript, following along. A long press selects words for the phone's dictionary apps.
let SUBS = null;                    // {vid, p: its player, cues: [{s, text}], k: the line shown, userAt: when the list was last scrolled by hand}
const subsLang = vid => titleLang((CARDS[vid] || {}).title || '') || (PT.lang !== 'en' ? PT.lang : '');
function subsNative(vid, p) {
  SUBS = null;
  if (!B.settings.mining || typeof NATIVE.subtitles !== 'function') return;   // (an older app has no subtitles)
  SUBS = { vid, p, cues: null };
  NATIVE.subtitles(vid, subsLang(vid));
}
// The app's answer: {vid, lang, name, auto, cues: [[start ms, length ms, text], …]}; {vid} when there are none,
// {vid, error} when YouTube could not be asked.
function subsIn(d) {
  if (!d || !SUBS || SUBS.vid !== d.vid || SUBS.cues || player !== SUBS.p) return;   // an answer about an earlier video
  const join = /^(ja|zh)/.test(d.lang || '') ? '' : ' ';   // a line broken in two: no space between the halves in Japanese
  // (only the starts count: a line stays up until the next one starts, as YouTube's automatic ones overlap anyway)
  const cues = (d.cues || []).map(([s, , text]) => ({ s: s / 1000, text: String(text).replace(/\s*\n\s*/g, join).trim() }))
    .filter(c => c.text).sort((a, b) => a.s - b.s);
  const el = $('#subs');
  if (!el || el.closest('[data-vid]').dataset.vid !== d.vid) return;
  el.hidden = false;
  if (!cues.length) {
    el.innerHTML = `<p class="fine">${d.error ? T("Couldn't get the subtitles: {why}", { why: d.error }) : T('This video has no subtitles in its language.')}</p>`;
    return;
  }
  SUBS.cues = cues; SUBS.k = -1; SUBS.userAt = 0;
  const lang = esc(d.lang || '');
  const btn = (act, icon, label, extra = '') => `<button class="ibtn" data-act="${act}" ${extra} title="${esc(label)}" aria-label="${esc(label)}">${icon}</button>`;
  el.innerHTML = `<div class="subnow"><p class="subline" lang="${lang}"></p>
    <div class="subacts">${btn('subgo', I.prev, t('Previous line'), 'data-d="-1"')}${btn('subgo', I.replay, t('This line again'), 'data-d="0"')}${btn('subgo', I.next, t('Next line'), 'data-d="1"')}${btn('subcopy', I.copy, t('Copy the line, with a link to this moment'))}
      <button class="pill" data-act="sublist" aria-expanded="false">${T('Transcript')}</button>
      <span class="pgrow"></span><span class="fine">${d.auto ? T('Automatic subtitles') : T('Subtitles')}</span></div></div>
    <ol class="sublist" lang="${lang}" hidden>${cues.map((c, i) => `<li data-i="${i}"><button class="ts" data-act="subseek" data-t="${c.s}">${clock(c.s)}</button><span>${esc(c.text)}</span></li>`).join('')}</ol>`;
  const list = $('.sublist', el);
  for (const ev of ['wheel', 'touchstart', 'pointerdown']) list.addEventListener(ev, () => { SUBS.userAt = Date.now(); }, { passive: true });
  clearInterval(subsTimer);
  subsTimer = setInterval(subsTick, 250);
  subsTick();
}
// the last line started by now (it stays up in the pause after it, so there is time to read it)
function subsAt(at) {
  const c = SUBS.cues;
  let lo = 0, hi = c.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (c[m].s <= at + 0.05) { k = m; lo = m + 1; } else hi = m - 1; }
  return k;
}
function subsTick() {
  const el = $('#subs');
  if (!SUBS || !SUBS.cues || !el || player !== SUBS.p) return clearInterval(subsTimer);
  const k = subsAt(SUBS.p.time());
  if (k === SUBS.k) return;
  // not while words of the line are selected (a long press on the phone): the selection would go with it
  const sel = getSelection(), line = $('.subline', el);
  if (sel && !sel.isCollapsed && line.contains(sel.anchorNode)) return;
  const was = SUBS.k;
  SUBS.k = k;
  line.textContent = k >= 0 ? SUBS.cues[k].text : '';
  const list = $('.sublist', el), li = k >= 0 && list.children[k];
  if (was >= 0 && list.children[was]) list.children[was].classList.remove('on');
  if (li) li.classList.add('on');
  if (li && !list.hidden && Date.now() - SUBS.userAt > 5000) list.scrollTo({ top: li.offsetTop - list.clientHeight / 3, behavior: 'smooth' });
}
async function subsCopy(vid) {
  const c = SUBS && SUBS.cues && SUBS.cues[SUBS.k];
  if (!c) return;
  const v = CARDS[vid] || {};
  const text = `${c.text}\n${v.title ? v.title + ' ' : ''}https://youtu.be/${vid}?t=${Math.floor(c.s)}`;
  try { await navigator.clipboard.writeText(text); } catch {
    const ta = document.createElement('textarea');   // (a WebView may not have the clipboard API)
    ta.value = text; document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) return toast(t("Couldn't copy the line."));
  }
  toast(t('Copied the line.'));
}

// ---- downloads, on the phone only: the Android app keeps the files and runs the jobs (Downloads.kt), and the page
// asks it through window.PTNative (downloads(), download(), removeDownload()). The desktop has none. Pills and the
// Downloads tab follow the jobs by asking the phone every two seconds while one is under way. A removal waits for
// the toast's Undo to pass before the file is deleted.
const DLJOBS = {};                  // vid -> {state: queued | running | error, frac, error}
const DLDEL = new Map();            // vid -> timer of a removal still waiting out its Undo
let DLSET = new Set();              // vids downloaded on this phone, as of the last look
let dlPoll = null;
const fmtSize = b => b >= 1e9 ? trim1(b / 1e9) + ' GB' : Math.max(1, Math.round(b / 1e6)) + ' MB';
function dlNative() {               // what the phone has: {items: [{vid, title, channel, dur, size, height, ts}], jobs, free}
  let d = {};
  try { d = JSON.parse(NATIVE.downloads()); } catch { /* an app from before this: nothing to show */ }
  d.items = d.items || []; d.jobs = d.jobs || {};
  DLSET = new Set(d.items.map(i => i.vid));
  return d;
}
function dlMark(v) { if (NATIVE) v.dl = DLSET.has(v.vid) && !DLDEL.has(v.vid); }
async function dlList() {           // the shape the Downloads tab draws: cards from the server, the phone's notes where it has none
  const d = dlNative();
  const vids = [...d.items.map(i => i.vid), ...Object.keys(d.jobs).filter(v => !DLSET.has(v))];
  let known = {};
  if (vids.length) try { for (const c of (await api('/cards', { vids })).items) known[c.vid] = c; } catch { /* offline notes only */ }
  const base = (vid, i) => known[vid] || { vid, title: (i && i.title) || vid, channel: (i && i.channel) || '', dur: i && i.dur, hn: false };
  const items = d.items.map(i => ({ ...base(i.vid, i), dl: true, size: i.size || 0, height: i.height, dl_ts: i.ts || 0, auto: i.auto, auto_name: i.auto_name }));
  const pending = Object.entries(d.jobs).filter(([vid]) => !DLSET.has(vid)).map(([vid, job]) => ({ ...base(vid), job }));
  return { items, pending, free: d.free };
}
function dlPill(v) {
  if (!NATIVE) return '';
  dlMark(v);
  const j = DLJOBS[v.vid];
  let h;
  if (v.dl) h = `<button class="pill on" data-act="dlrm" title="${esc(t('Remove the download'))}">${I.dl}<span class="lbl">${T('Downloaded')}</span></button>`;
  else if (j && j.state !== 'error') h = `<button class="pill" data-act="dlstop" title="${esc(t('Stop the download'))}">${I.dl}<span class="lbl">${j.state === 'running' ? T('Downloading {pct}%', { pct: Math.round(j.frac * 100) }) : T('Waiting to download')}</span></button>`;
  else h = `<button class="pill" data-act="dl" title="${esc(j ? t('The last try failed: {why}', { why: j.error }) : t('Save it to watch offline'))}">${I.dl}<span class="lbl">${j ? T('Try the download again') : T('Download')}</span></button>`;
  return `<span class="dlp" data-dlv="${v.vid}">${h}</span>`;
}
const onDownloads = () => /^#\/library\/downloads/.test(location.hash);
function dlPaint() {
  document.querySelectorAll('.dlp[data-dlv]').forEach(el => { const v = CARDS[el.dataset.dlv]; if (v) el.outerHTML = dlPill(v); });
  for (const [vid, j] of Object.entries(DLJOBS)) {
    const row = $(`#dlpending [data-vid="${vid}"]`);
    if (!row) continue;
    $('.progress i', row).style.width = Math.round((j.frac || 0) * 100) + '%';
    $('.dlstate', row).textContent = dlState(j);
  }
}
const dlState = j => j.state === 'error' ? t('Failed: {why}', { why: j.error }) : j.state === 'running' ? t('Downloading, {pct}%', { pct: Math.round(j.frac * 100) }) : t('Waiting');
function dlWatch() {
  if (dlPoll) return;
  dlPoll = setInterval(async () => {
    let d;
    try { d = await dlList(); } catch { return; }
    const before = new Set(Object.keys(DLJOBS));
    for (const k of before) delete DLJOBS[k];
    for (const p of d.pending) DLJOBS[p.vid] = p.job;
    const finished = d.items.filter(i => before.has(i.vid));
    for (const i of finished) if (CARDS[i.vid]) CARDS[i.vid].dl = true;
    if (finished.length === 1) toast(t('Downloaded: {title}', { title: ttl(finished[0]) }));
    else if (finished.length) toast(t('{n} downloads finished', { n: finished.length }));
    const changed = finished.length || d.pending.length !== before.size;
    if (onDownloads() && changed) renderDownloads(d); else dlPaint();
    if (!d.pending.some(p => p.job.state !== 'error')) { clearInterval(dlPoll); dlPoll = null; }
  }, 2000);
}
async function dlStart(vid) {
  if (DLDEL.has(vid)) { clearTimeout(DLDEL.get(vid)); DLDEL.delete(vid); }   // a removal still in its Undo window is off
  const v = CARDS[vid] || { vid };
  const r = { state: DLSET.has(vid) ? 'done' : 'queued' };
  if (r.state === 'queued') NATIVE.download(vid, B.dl_quality, JSON.stringify({ title: ttl(v), channel: v.channel || '', dur: v.dur || null, thumb: thumb(v, 'hqdefault') }));
  if (r.state === 'done') { v.dl = true; } else { DLJOBS[vid] = { state: r.state, frac: 0 }; dlWatch(); }
  dlPaint();
  if (onDownloads()) return route();
  toast(r.state === 'done' ? t('Already downloaded') : t('Downloading. It will play from the file once it is done.'));
}
async function dlRemove(vid, running) {
  const v = CARDS[vid] || {};
  if (running) {
    NATIVE.removeDownload(vid);
    delete DLJOBS[vid];
    dlPaint();
    if (onDownloads()) route();
    return toast(t('Download stopped'));
  }
  const gone = () => { DLDEL.delete(vid); NATIVE.removeDownload(vid); DLSET.delete(vid); };
  DLDEL.set(vid, setTimeout(gone, 8500));
  v.dl = false;
  dlPaint();
  document.querySelectorAll(`#dlgrid [data-vid="${vid}"]`).forEach(x => { x.hidden = true; });
  toast(t('Download removed'), () => {
    clearTimeout(DLDEL.get(vid)); DLDEL.delete(vid);
    v.dl = true;
    dlPaint();
    document.querySelectorAll(`#dlgrid [data-vid="${vid}"]`).forEach(x => { x.hidden = false; });
  });
}
function dlFlush() {                // leaving the page: removals still in their Undo window go through now
  for (const [vid, timer] of DLDEL) { clearTimeout(timer); NATIVE.removeDownload(vid); }
  DLDEL.clear();
}
// Download ahead (per playlist) and Smart downloads: the phone fetches and removes these by itself (AutoDownloads.kt),
// with settings kept on the phone, so each phone and each language's app has its own. null on the desktop and in
// apps from before them.
function autoDl() {
  if (!NATIVE || !NATIVE.autoDownloads) return null;
  try { return JSON.parse(NATIVE.autoDownloads()); } catch { return null; }
}
const AHEAD = () => [[0, t('Off')], [3, t('Next 3')], [5, t('Next 5')], [10, t('Next 10')], [-1, t('All unwatched')]];
const aheadLabel = n => n ? T('Download ahead: {which}', { which: AHEAD().find(([v]) => v === +n)[1] }) : T('Download ahead');
function aheadPick(pid, ad) {
  const n = ad.ahead[pid] || 0;
  return `<label class="pill pick${n ? ' on' : ''}" title="${esc(t('Keep the next unwatched videos of this playlist on this phone, to watch offline. Watched ones are removed and the next ones fetched.'))}">${I.dl}<span class="lbl">${aheadLabel(n)}</span>
    <select data-ahead="${esc(String(pid))}" aria-label="${esc(t('Download ahead'))}">${AHEAD().map(([v, l]) => `<option value="${v}" ${n === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
}
function autoSource(v) {               // where an automatic download came from, for the Downloads tab
  if (!v.auto) return '';
  const name = v.auto === 'smart' ? T('Smart download') : T('Ahead in {name}', { name: v.auto_name || '' });
  return `<span>${name}</span><button class="link" data-act="dlkeep" title="${esc(t('Keep it until you remove it yourself'))}">${T('Keep')}</button>`;
}

function renderDownloads(d) {
  for (const k of Object.keys(DLJOBS)) delete DLJOBS[k];
  for (const p of d.pending) DLJOBS[p.vid] = p.job;
  const total = d.items.reduce((a, i) => a + i.size, 0);
  let h = libraryHead('downloads');
  const ad = autoDl();
  if (ad) {
    const pls = Object.keys(ad.ahead).filter(id => B.playlists.some(p => String(p.id) === id)).length;
    h += `<p class="fine dlauto">${ad.smart ? T('Smart downloads: {n} videos', { n: ad.smart }) : T('Smart downloads are off')} &middot; ${Tn(pls, 'Download ahead: {n} playlist', 'Download ahead: {n} playlists')} &middot; <a href="#/setup">${T('Settings')}</a></p>`;
  }
  if (d.pending.length) h += `<h3 class="sechead">${T('Under way')}</h3><div class="rows" id="dlpending">${d.pending.map(v => { CARDS[v.vid] = v; return `<div class="r" data-vid="${v.vid}">
      <div class="name"><a href="#/v/${v.vid}"><b>${esc(ttl(v))}</b></a><div class="sub dlstate">${esc(dlState(v.job))}</div>
        <span class="progress"><i style="width:${Math.round((v.job.frac || 0) * 100)}%"></i></span></div>
      ${v.job.state === 'error' ? `<button class="pill" data-act="dl">${T('Try again')}</button><button class="pill" data-act="dlstop">${T('Forget it')}</button>` : `<button class="pill" data-act="dlstop">${T('Stop')}</button>`}</div>`; }).join('')}</div>`;
  if (d.items.length) {
    h += `<p class="fine dlsum">${Tn(d.items.length, '{n} video, {size}', '{n} videos, {size}', { size: fmtSize(total) })}${d.free != null ? ` &middot; ${T('{size} free', { size: fmtSize(d.free) })}` : ''}${T(". They play from the file, without a connection: when the server can't be reached, the app lists them.")}</p>
      <div id="dlgrid" class="grid">${d.items.map(v => card(v).replace('</div>' + kebab, `<div class="dlmeta">${[v.height ? v.height + 'p' : '', fmtSize(v.size)].filter(Boolean).join(' &middot; ')}
        ${autoSource(v)}<button class="link" data-act="dlrm">${T('Remove')}</button></div></div>${kebab}`)).join('')}</div>`;
  } else if (!d.pending.length) {
    h += `<p class="empty">${T("Nothing downloaded. Use Download on a video's page or in the three-dot menu of any card; downloaded videos play from the file, without a connection.")}</p>`;
  }
  main(h);
  if (d.pending.some(p => p.job.state !== 'error')) dlWatch();
}

// Followed channels can be kept off the home page: still followed, still on Following and their own page.
const quietTitle = q => esc(q ? t('Kept off the home page. Click to let it back.') : t('Shown on the home page. Click to keep it off.'));
const quietBtn = (name, q, pill) => pill
  ? `<button class="pill" data-act="quiet" data-ch="${esc(name)}" data-q="${q ? 1 : 0}" title="${quietTitle(q)}">${I.home} ${q ? T('Off Home') : T('On Home')}</button>`
  : `<button class="quiet ${q ? 'off' : ''}" data-act="quiet" data-ch="${esc(name)}" data-q="${q ? 1 : 0}" title="${quietTitle(q)}" aria-label="${quietTitle(q)}">${I.home}</button>`;

// a link to Settings inside a sentence, as a T() param
const setupLink = () => H(`<a class="link" href="#/setup">${T('Settings')}</a>`);

let chanFilter = '';                // survives the re-render after an unfollow
function applyChanFilter() {
  const q = chanFilter.trim().toLowerCase();
  let n = 0;
  document.querySelectorAll('#chanlist .ch').forEach(el => { el.hidden = !el.dataset.name.includes(q); n += !el.hidden; });
  const none = $('#channone');
  if (none) none.hidden = n > 0;
}

async function pageFollowing(tab) {
  const d = await pg('/following');
  const chans = tab === 'channels';
  const total = d.channels.length;
  if (total <= 12) chanFilter = '';   // the filter box is not drawn then
  let h = `<div class="pagehead"><h2>${T('Following')}</h2></div>
    <div class="tabs"><a href="#/following" class="${chans ? '' : 'on'}">${T('Videos')}</a><a href="#/following/channels" class="${chans ? 'on' : ''}">${T('Channels')} <span class="muted">${total}</span></a>
      <span class="grow"></span>${chans ? '' : `<button class="pill" data-act="refresh">${I.refresh} ${T('Check for new uploads')}</button>`}</div>`;
  if (chans) {
    h += `<div class="forms">
      ${B.has_key ? `<form id="chanurl"><input class="field" type="text" name="url" placeholder="${esc(t('@handle or channel URL'))}" aria-label="${esc(t('Channel URL or handle'))}"><button class="pill">${T('Follow')}</button></form>` : ''}
      <a class="pill" href="#/discover">${T('Channels you might like')}</a>
    </div>`;
    if (total) {
      const list = [...d.channels].sort((x, y) => y.new - x.new);   // stable: alphabetical within equal counts
      h += `<h3 class="sechead">${T('Your channels')}</h3>
        ${total > 12 ? `<input class="field" id="chanfilter" type="search" placeholder="${esc(t('Filter your {n} channels', { n: total }))}" aria-label="${esc(t('Filter your channels'))}" value="${esc(chanFilter)}">` : ''}
        <div class="chlist" id="chanlist">${list.map(c => `<div class="ch" data-name="${esc(c.name.toLowerCase())}">
          <a class="name" href="#/channel/${enc(c.name)}"><b>${esc(c.name)}</b>
            <span class="sub">${c.videos ? Tn(c.videos, '{n} video, {u} unwatched', '{n} videos, {u} unwatched', { u: c.unwatched }) : (c.checked ? T('No videos found yet') : T('Not checked yet'))}</span></a>
          ${c.new && !B.settings.calm ? `<span class="new">${T('{n} new', { n: c.new })}</span>` : ''}
          ${quietBtn(c.name, c.quiet)}
          <button class="unf" data-follow="${esc(c.name)}" data-on="1" title="${esc(t('Unfollow {channel}', { channel: c.name }))}" aria-label="${esc(t('Unfollow {channel}', { channel: c.name }))}">${I.close}</button></div>`).join('')}</div>
        <p class="empty" id="channone" hidden>${T('No followed channel matches that.')}</p>`;
    } else {
      h += `<p class="empty">${T(B.has_key ? 'You are not following anyone yet. Follow one by its @handle above, use the Follow button on any video, or bring your YouTube subscriptions in from {settings}.'
        : 'You are not following anyone yet. Use the Follow button on any video, or bring your YouTube subscriptions in from {settings}.', { settings: setupLink() })}</p>`;
    }
  } else {
    if (d.uploads.length) h += grid(d.uploads);
    else h += total
      ? `<p class="empty">${T('Nothing new and unwatched from the channels you follow right now.')}</p>`
      : `<p class="empty">${T('You are not following anyone yet. Add channels on the {channels} tab, use the Follow button on any video, or bring your YouTube subscriptions in from {settings}.',
        { channels: H(`<a class="link" href="#/following/channels">${T('Channels')}</a>`), settings: setupLink() })}</p>`;
  }
  main(h);
  if (chans) applyChanFilter();
}

async function pagePlaylists() {
  const d = await pg('/playlists');
  let h = `<div class="pagehead"><h2>${T('Playlists')}</h2></div>
    <div class="forms">
      <form id="plnew"><input class="field" type="text" name="name" placeholder="${esc(t('New playlist name'))}" aria-label="${esc(t('New playlist name'))}"><button class="pill">${T('Create')}</button></form>
      ${B.has_key ? `<form id="plimport"><input class="field" type="text" name="url" placeholder="${esc(t('YouTube playlist or channel URL'))}" aria-label="${esc(t('YouTube playlist URL, or a channel URL or @handle to pick from its playlists'))}" title="${esc(t("A playlist URL imports that playlist. A channel URL or @handle lists the channel's public playlists to pick from."))}"><button class="pill">${T('Import')}</button></form>` : ''}
    </div><div id="plresults"></div>`;
  if (d.items.length) {
    h += `<div class="pgrid">${d.items.map(p => `<a class="plcard" href="#/playlist/${p.id}" ${p.next ? `data-vid="${(CARDS[p.next.vid] = p.next).vid}"` : ''}>
      <div class="thumb ${p.next ? '' : 'blank'}">${p.next ? timg(p.next) : I.list}<span class="plcount">${T('{done}/{total} watched', { done: p.done, total: p.total })}</span></div>
      <div class="progress"><i style="width:${p.total ? 100 * p.done / p.total : 0}%"></i></div>
      <div class="vt">${esc(p.name)}</div>
      <div class="sub">${p.next ? T('Up next: {title}', { title: ttl(p.next) }) : (p.total ? T('All done') : p.pending ? T('Waiting for video details') : T('Empty: use Save on any video'))}${p.yt_id ? ' &middot; ' + T('imported') : ''}</div></a>`).join('')}</div>`;
  } else {
    h += `<p class="empty">${T('No playlists yet. Create one here and use Save on any video, or bring your YouTube playlists in from {settings}.', { settings: setupLink() })}</p>`;
  }
  main(h);
}

async function pagePlaylist(id) {
  const p = await pg('/playlists/' + id);
  pageTitle = p.name;
  let h = `<div class="pagehead headrow"><div><h2>${esc(p.name)}</h2><p class="sub">${T('{done} of {total} watched', { done: p.done, total: p.items.length })}</p></div>
    <span class="progress"><i style="width:${p.items.length ? 100 * p.done / p.items.length : 0}%"></i></span><span style="flex:1"></span>
    ${p.next && p.items.length > 12 ? `<button class="pill" data-act="jumpnext">${I.down} ${T('Up next')}</button>` : ''}
    ${p.yt_id ? `${B.has_key ? `<button class="pill" data-act="plsync" data-id="${p.id}" title="${esc(t('Add what is new on YouTube, drop what was removed there; your own changes here are kept'))}">${I.refresh} ${T('Sync with YouTube')}</button>` : ''}
      <a class="pill" href="https://www.youtube.com/playlist?list=${esc(p.yt_id)}" target="_blank" rel="noopener">${I.out} ${T('On YouTube')}</a>` : ''}
    ${autoDl() ? aheadPick(p.id, autoDl()) : ''}
    <button class="pill ${p.pin ? 'on' : ''}" data-act="plpin" data-id="${p.id}" data-q="${p.pin ? 1 : 0}" data-name="${esc(p.name)}" title="${esc(p.pin ? t('Its next video is on the home page every day. Click to unpin.') : t('Show its next video on the home page every day'))}">${I.pin} ${p.pin ? T('Pinned to Home') : T('Pin to Home')}</button>
    <button class="pill" data-act="plquiet" data-id="${p.id}" data-q="${p.quiet ? 1 : 0}" data-name="${esc(p.name)}" title="${esc(p.quiet ? t('Kept off the home page. Click to let it back.') : t('Its next video is shown on the home page. Click to keep it off.'))}">${I.home} ${p.quiet ? T('Off Home') : T('On Home')}</button>
    <button class="pill danger" data-act="delpl" data-id="${p.id}">${I.trash} ${T('Delete playlist')}</button></div>`;
  if (p.pending) h += `<p class="note">${Tn(p.pending, '{n} video is not shown: imported without a YouTube API key, so there are no titles for them yet.',
    '{n} videos are not shown: imported without a YouTube API key, so there are no titles for them yet.')}${SP}${B.has_key
    ? `<button class="pill" data-act="plsync" data-id="${p.id}">${I.refresh} ${T('Fetch details')}</button>` : T('See {settings}.', { settings: H(`<a href="#/setup">${T('Settings')}</a>`) })}</p>`;
  if (!p.items.length) h += `<p class="empty">${T('Empty. Use Save on any video to add it here.')}</p>`;
  else h += `<ol class="plrows">${p.items.map((v, i) => {
    CARDS[v.vid] = v;
    v.pl = p.id;
    const facts = factLine(v);
    return `<li class="row ${v.watched ? 'seen' : ''} ${v.vid === p.next ? 'nextup' : ''}" data-vid="${v.vid}" data-pl="${p.id}" draggable="true">
      <span class="grip" title="${esc(t('Drag to reorder'))}" aria-hidden="true">${I.grip}</span>
      <span class="num">${i + 1}</span>
      <div class="thumb"><a href="${vhref(v)}" tabindex="-1" aria-hidden="true">${timg(v)}${v.dur ? `<span class="dur">${fmtDur(v.dur)}</span>` : ''}</a></div>
      <div class="text">${vt(v)}
        <div class="sub">${[chanLink(v), facts].filter(Boolean).join(' &middot; ')}</div>
        ${v.vid === p.next ? `<span class="via next">${T('Up next')}</span>` : ''}</div>
      <div class="tools">
        <button class="ibtn" data-act="watch" title="${esc(t('Play'))}" aria-label="${esc(t('Play'))}">${I.play}</button>
        <button class="ibtn ${v.watched ? 'on' : ''}" data-act="seen" title="${esc(seenTitle(v.watched))}" aria-label="${esc(seenTitle(v.watched))}">${I.check}</button>
        <button class="ibtn" data-act="up" title="${esc(t('Move up (Shift-click: to the top)'))}" aria-label="${esc(t('Move up'))}">${I.up}</button>
        <button class="ibtn" data-act="down" title="${esc(t('Move down (Shift-click: to the bottom)'))}" aria-label="${esc(t('Move down'))}">${I.down}</button>
        <button class="ibtn" data-act="unlist" title="${esc(t('Remove from playlist'))}" aria-label="${esc(t('Remove from playlist'))}">${I.close}</button>
      </div></li>`;
  }).join('')}</ol>`;
  main(h);
}

// "Today", "Yesterday", a weekday within the last week, then the month; '' (an imported row without a date) is "Earlier"
function dayLabel(when) {
  if (!when) return t('Earlier');
  const d = new Date(when + 'T12:00'), now = new Date(B.today + 'T12:00'), days = Math.round((now - d) / 864e5);
  if (days <= 0) return t('Today');
  if (days === 1) return t('Yesterday');
  if (days < 7) return d.toLocaleDateString(LOC, { weekday: 'long' });
  return d.toLocaleDateString(LOC, d.getFullYear() === now.getFullYear() ? { month: 'long' } : { month: 'long', year: 'numeric' });
}
const libraryHead = tab => `<div class="pagehead"><h2>${T('Library')}</h2></div>
    <div class="tabs"><a href="#/library" class="${tab ? '' : 'on'}">${T('History')}</a><a href="#/library/liked" class="${tab === 'liked' ? 'on' : ''}">${T('Liked')}</a>${NATIVE ? `<a href="#/library/downloads" class="${tab === 'downloads' ? 'on' : ''}">${T('Downloads')}</a>` : ''}</div>`;
async function pageLibrary(tab) {
  if (tab === 'downloads' && NATIVE) { pageTitle = t('Downloads'); return renderDownloads(await fresh(dlList())); }
  const liked = tab === 'liked';
  const d = await pg(liked ? '/liked' : '/history');
  pageTitle = liked ? t('Liked') : t('History');
  let h = libraryHead(liked ? 'liked' : '');
  if (liked) {
    h += d.items.length ? grid(d.items) : `<p class="empty">${T("No likes yet. Use the thumbs-up on a video's page, or the three-dot menu on any card.")}</p>`;
    if (d.disliked.length) h += `<h3 class="sechead">${T('Disliked')}</h3><div class="rows">${d.disliked.map(v => `<div class="r plain" data-vid="${v.vid}">
      <div class="name"><a href="#/v/${v.vid}">${esc(v.title)}</a></div><button class="pill" data-act="unrate">${T('Remove dislike')}</button></div>`).join('')}</div>`;
  } else {
    const groups = [];                // consecutive videos under the same label; the list comes newest first
    for (const v of d.items) {
      const label = dayLabel(v.when);
      if (!groups.length || groups[groups.length - 1][0] !== label) groups.push([label, []]);
      groups[groups.length - 1][1].push(v);
    }
    if (d.started.length) h += `<h3 class="sechead">${T('Not finished')}</h3>${grid(d.started)}`;
    h += groups.map(([label, items]) => `<h3 class="sechead">${esc(label)}</h3>${grid(items)}`).join('') || (d.started.length ? '' : `<p class="empty">${T('Nothing watched yet.')}</p>`);
    if (d.hidden.length) h += `<h3 class="sechead">${T('Hidden videos')}</h3><div class="rows">${d.hidden.map(v => `<div class="r plain" data-vid="${v.vid}">
      <div class="name">${esc(v.title)}</div><button class="pill" data-act="unhide">${T('Bring back')}</button></div>`).join('')}</div>`;
  }
  main(h);
}

// Discover: channels you do not follow but might like (featured by the channels you follow, or ones you keep
// saving and watching videos of), each with why and a few of its videos: follow it, or say "not interested".
async function pageDiscover() {
  const d = await pg('/discover');
  let h = `<div class="pagehead headrow"><h2>${T('Discover')}</h2><span style="flex:1"></span>
    <button class="pill" data-act="sugrefresh" title="${esc(t("Look again at the channels that the ones you follow feature, and fetch the suggested channels' latest videos"))}">${I.refresh} ${T('Look again')}</button></div>`;
  if (d.channels.length) {
    h += d.channels.map(c => `<section class="sugg" data-cid="${esc(c.cid)}">
      <div class="r"><div class="avatar">${initial(c.name)}</div>
        <div class="name"><a href="#/channel/${enc(c.name)}"><b>${esc(c.name)}</b></a><div class="sub">${esc(c.why)}</div></div>
        ${followBtn(c.name, false, c.cid)}
        <button class="pill" data-act="sugno" data-cid="${esc(c.cid)}" data-name="${esc(c.name)}">${T('Not interested')}</button></div>
      ${c.items.length ? `<div class="grid">${c.items.map(card).join('')}</div>` : ''}</section>`).join('');
  } else {
    h += `<p class="empty">${d.checked ? T('No suggestions right now.') : T('Nothing looked at yet: suggestions are gathered in the background, or now with Look again.')}${SP}${B.has_key
      ? T('Channels you keep saving or watching videos of show up here, and so do the channels that the ones you follow feature on their pages.')
      : T('Channels you keep saving or watching videos of show up here; with a YouTube API key (see {settings}), so do the channels that the ones you follow feature on their pages.', { settings: setupLink() })}</p>`;
  }
  if (d.dismissed.length) h += `<details class="howto dismissed"><summary>${T('Not interested')}</summary><div class="rows">${d.dismissed.map(c => `<div class="r plain">
      <div class="name"><b>${esc(c.name)}</b></div><button class="pill" data-act="sugyes" data-cid="${esc(c.cid)}" data-name="${esc(c.name)}">${T('Bring back')}</button></div>`).join('')}</div></details>`;
  main(h);
}

// Settings of the phone's own player, kept on the phone (they would make no sense on the desktop).
function nativeSettings() {
  let p = {};
  try { p = JSON.parse(NATIVE.prefs()); } catch { /* an older app: none to show */ }
  const nsw = (key, name, text) => `<label class="setting"><span><b>${name}</b><span>${text}</span></span>
      <input type="checkbox" class="switch" data-nat="${key}" ${p[key] ? 'checked' : ''}></label>`;
  const yt = ytSigned();
  return `<h3 class="sechead">${T('On this phone')}</h3>
    ${yt === null ? '' : `<div class="setting"><span><b>${T('YouTube sign-in')}</b><span>${T("On a VPN or a shared network YouTube may ask this phone to prove it is not a bot, and then nothing plays. Signed in, videos the phone's own player cannot open still play in YouTube's player. The sign-in stays on this phone.")}</span></span>
      <button class="pill${yt ? '' : ' solid'}" style="flex:none" data-act="${yt ? 'ytsignout' : 'ytsignin'}">${yt ? T('Sign out') : T('Sign in')}</button></div>`}
    ${nsw('pip', T('Picture in picture'), T('Leaving the app while a video plays keeps it going in a small window. Off, it keeps playing as sound only; lock the screen and it plays on either way, with controls on the lock screen.'))}
    ${nsw('gestures', T('Swipe and double-tap'), T('In the player: double-tap the left or right side to go back or ahead 10 seconds, and swipe up or down on the left for brightness, on the right for volume.'))}
    ${nsw('audio_only', T('Sound only'), T('Fetch the sound alone, without the picture: less data, and good for talks you only listen to. The player has a button to switch for one video.'))}
    <label class="setting"><span><b>${T('Picture quality')}</b><span>${T("The tallest picture the phone's player picks to start with; the player's menu changes it for one video.")}</span></span>
      <select class="field" data-nat="quality" aria-label="${esc(t('Picture quality'))}">${[360, 480, 720, 1080, 1440, 2160].map(v => `<option value="${v}" ${+p.quality === v ? 'selected' : ''}>${v}p</option>`).join('')}</select></label>
    ${autoSettings()}`;
}

// Download ahead and Smart downloads, as this phone has them (autoDl())
function autoSettings() {
  const ad = autoDl();
  if (!ad) return '';
  const sel = (key, label, opts, cur) => `<select class="field" data-adl="${key}" aria-label="${esc(label)}">${opts.map(([v, l]) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  const ahead = B.playlists.filter(p => ad.ahead[p.id]);
  const n = v => v < 0 ? t('all unwatched') : t('next {n}', { n: v });
  const when = ad.last ? new Date(ad.last * 1000).toLocaleString(LOC, { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '';
  return `<h3 class="sechead" id="autodl">${T('Automatic downloads')}</h3>
    <label class="setting"><span><b>${T('Smart downloads')}</b><span>${T('Keeps some of your videos on this phone to watch offline: the next in Watch later, new uploads from channels you follow, and today\'s Home. Watched ones are removed and new ones fetched.')}</span></span>
      ${sel('smart', t('Smart downloads'), [[0, t('Off')], [5, t('{n} videos', { n: 5 })], [10, t('{n} videos', { n: 10 })], [20, t('{n} videos', { n: 20 })]], ad.smart)}</label>
    <div class="setting"><span><b>${T('Download ahead')}</b><span>${ahead.length
      ? T('On for: {list}. Set on each playlist\'s page.', { list: H(ahead.map(p => `<a href="#/playlist/${p.id}">${esc(p.name)}</a> (${esc(n(ad.ahead[p.id]))})`).join(', ')) })
      : T('Set on a playlist\'s page: it keeps the next unwatched videos of that playlist on this phone.')}</span></span></div>
    <label class="setting"><span><b>${T('Use mobile data')}</b><span>${T('Off, automatic downloads wait for Wi-Fi.')}</span></span>
      <input type="checkbox" class="switch" data-adl="mobile" ${ad.mobile ? 'checked' : ''}></label>
    <label class="setting"><span><b>${T('Leave free')}</b><span>${T('Automatic downloads stop before the phone has less space free than this.')}</span></span>
      ${sel('reserve', t('Leave free'), [1, 2, 5, 10].map(g => [g, g + ' GB']), ad.reserve)}</label>
    ${when ? `<p class="fine">${T('Last looked at {when}.', { when })}${ad.error ? ' ' + T('The last try failed: {why}', { why: ad.error }) : ''}</p>` : ''}`;
}

function pageSetup() {
  const n = x => x.toLocaleString(LOC);
  const ext = (url, name) => H(`<a href="${url}" target="_blank" rel="noopener">${name}</a>`);   // a link out, inside a sentence
  const sw = (key, name, text) => `<label class="setting"><span><b>${name}</b><span>${text}</span></span>
      <input type="checkbox" class="switch" data-set="${key}" ${B.settings[key] ? 'checked' : ''}></label>`;
  const imp = B.imported;
  // names of buttons on Google's own pages stay as Google writes them (in English)
  const b = s => H(`<b>${s}</b>`), c = s => H(`<code>${s}</code>`);
  main(`<div class="pagehead"><h2>${T('Settings')}</h2></div>
    <div class="about">
    ${sw('ask_intent', T('Ask what I am here for'), T('Before the first video of a sitting, one tap: learn something, unwind, or just this video. The answer is shown back when a video ends, counted on the Review page, and "just this video" checks with you before playing a second one.'))}
    ${sw('calm', T('Calm presentation'), T('No view counts, and no "new" dots or badges asking for attention. Uploads from followed channels still arrive in your queue.'))}
    ${sw('hide_watched', T('Hide played videos'), T('Watched videos disappear from the home page, Discover, search and channel pages instead of showing dimmed. The Library and playlists still list them.'))}
    ${sw('dearrow', T('Video frames and plain titles (DeArrow)'), T("Show a frame from the video instead of the uploader's thumbnail, and the community-written title from {dearrow} where one exists. Hover a title to see the original. Video ids are looked up on DeArrow's servers (by hash prefix).", { dearrow: ext('https://dearrow.ajay.app', 'DeArrow') }))}
    ${NATIVE ? '' : sw('captions', T('Captions'), T('Show captions in the player, where the video has them. The CC button and the c key in the player change this too.'))}
    ${NATIVE ? sw('mining', T('Subtitle mining'), T("For learning the language: the video's subtitles show under the player as text, with the whole transcript to follow along and tap. Long-press a word to look it up in a dictionary app; Copy takes the line with a link to that moment."))
      : `${sw('mining', T('Subtitle mining'), T("For learning the language: the player leaves the picture to YouTube's frame, so a pop-up dictionary such as {yomitan} can read YouTube's captions (turn them on with CC), and {asbplayer} can show its own subtitles over the video and make Anki cards from them. The control bar then shows when the mouse is at the bottom edge.", { yomitan: ext('https://yomitan.wiki/', 'Yomitan'), asbplayer: ext('https://asbplayer.dev/', 'asbplayer') }))}
    <details class="howto"><summary>${T('How to set up subtitle mining')}</summary><ol>
      <li>${T('Install {yomitan} in this browser and import a dictionary (JMdict for Japanese). Hold {shift} over a word in the captions to look it up.', { yomitan: ext('https://yomitan.wiki/', 'Yomitan'), shift: c('Shift') })}</li>
      <li>${T("For cards: install {ankiconnect} in Anki (add-on {code}), then in Yomitan's settings turn on Anki and pick a deck and note type. Its {plus} button adds the word with the caption line as the sentence.", { ankiconnect: ext('https://ankiweb.net/shared/info/2055492159', 'AnkiConnect'), code: c('2055492159'), plus: b('+') })}</li>
      <li>${T("For sentence cards with audio and a screenshot, add {asbplayer}: it finds the subtitles of the video here by itself (allow it on all sites). Turn YouTube's captions off while it shows its own; if they sit behind the control bar, raise them in its settings.", { asbplayer: ext('https://asbplayer.dev/', 'asbplayer') })}</li>
    </ol></details>`}
    ${sw('sponsorblock', T('Skip sponsor segments (SponsorBlock)'), T('Sponsor reads, intros, reminders to subscribe and the like, as marked by viewers on {sponsorblock}. Each kind is skipped (with an undo), offered with a Skip button, or left alone, as set below. Video ids are looked up by hash prefix; nothing is sent back.', { sponsorblock: ext('https://sponsor.ajay.app', 'SponsorBlock') }))}
    <details class="howto sbcats"><summary>${T('What to do with each kind of segment')}</summary>
      ${Object.entries(B.sb_cats).map(([k, c]) => `<label class="setting"><span><b><i class="sbdot" style="background:${esc(c.color)}"></i>${esc(c.name)}</b></span>
        <select class="field" data-sb="${k}" aria-label="${esc(c.name)}">${[['skip', t('Skip it')], ['ask', t('Show a Skip button')], ['off', t('Leave it')]].map(([v, label]) => `<option value="${v}" ${B.sb[k] === v ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select></label>`).join('')}
    </details>
    <label class="setting"><span><b>${T('Playback speed')}</b><span>${T('The speed every video starts at. You can still change it in the player.')}</span></span>
      <select class="field" data-num="speed" aria-label="${esc(t('Playback speed'))}">${[1, 1.25, 1.5, 1.75, 2].map(v => `<option value="${v}" ${B.speed === v ? 'selected' : ''}>${v === 1 ? esc(t('Normal')) : v + '×'}</option>`).join('')}</select></label>
    ${NATIVE ? `<label class="setting"><span><b>${T('Download quality')}</b><span>${T('The tallest picture a download may have. Higher takes more space: an hour at 720p is about 1 GB.')}</span></span>
      <select class="field" data-num="dl_quality" aria-label="${esc(t('Download quality'))}">${[360, 480, 720, 1080].map(v => `<option value="${v}" ${B.dl_quality === v ? 'selected' : ''}>${v}p</option>`).join('')}</select></label>
    ${nativeSettings()}` : ''}
    <label class="setting"><span><b>${T('Keep long uploads off Home')}</b><span>${T('New videos from channels you follow that run longer than this stay on the Following page and never enter the home page queue. To keep one channel off Home altogether, use the house button next to it on Following.')}</span></span>
      <select class="field" data-num="home_max_len" aria-label="${esc(t('Longest upload shown on Home'))}">${[[0, t('No limit')], [3600, t('Over 1 hour')], [7200, t('Over 2 hours')], [10800, t('Over 3 hours')]].map(([v, label]) => `<option value="${v}" ${B.home_max_len === v ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select></label>

    ${PT.profiles.length > 1 ? `<h3 class="sechead">${T('Language')}</h3>
    <p class="fine">${T('Each language has its own follows, playlists, history and settings; its menus are in that language, and YouTube searches and suggested channels keep to it.')}</p>
    <div class="chips">${PT.profiles.map(p => `<a class="pill${p.base === PT.base ? ' on' : ''}" href="${esc(p.base)}/" lang="${esc(p.lang)}" title="${esc(p.english)}">${esc(p.name)}</a>`).join(' ')}</div>` : ''}

    <h3 class="sechead">${T('Bring in your YouTube data')}</h3>
    <p class="fine">${T('Watch history, likes, subscriptions and playlists, from a Google Takeout export. You see what is in it before anything changes. The files go only to your own server.')}</p>
    <div class="drop" id="todrop">
      <span>${T('Drop the Takeout .zip or folder here, or')}</span>
      <label class="pill solid">${T('Choose .zip')}<input type="file" id="tofiles" accept=".zip,.csv,.json,.html" multiple hidden></label>
      <label class="pill">${T('Choose folder')}<input type="file" id="todir" webkitdirectory hidden></label>
    </div>
    <details class="howto"><summary>${T('How to get the export')}</summary><ol>
      <li>${T('On {site}, click {deselect}, then tick {youtube}.', { site: ext('https://takeout.google.com/', 'takeout.google.com'), deselect: b('Deselect all'), youtube: b('YouTube and YouTube Music') })}</li>
      <li>${T('Under {all}, untick {videos} so the download stays small.', { all: b('All YouTube data included'), videos: b('videos') })}</li>
      <li>${T('{create}. Google emails a link when it is ready.', { create: b('Next step &rarr; Create export') })}</li>
      <li>${T('Drop the downloaded .zip here as it is; no need to unzip it.')}</li>
    </ol></details>
    <div id="takeoutres"></div>
    ${imp.watched || imp.ratings ? `<p class="fine undoimp">${T('{watched} watched marks and {likes} likes here came from Takeout.', { watched: n(imp.watched), likes: n(imp.ratings) })}
      <button class="pill danger" data-act="forgetimport" title="${esc(t('What you did in this app stays. Followed channels and playlists stay too.'))}">${T('Take them back')}</button></p>` : ''}

    <h3 class="sechead">${T('YouTube API key')}</h3>
    <p class="fine">${B.has_key
      ? T('Connected.')
      : T('Not set. A free key adds video lengths, the older videos of the channels you follow, suggestions from the channels they feature, playlists and channels by link, and YouTube results under searches. New uploads, your playlists and the rest work without one.')}</p>
    <details class="howto"><summary>${T('How to get a key')}</summary>
    <ol class="steps">
      <li>${T('Open {site} and sign in.', { site: ext('https://console.cloud.google.com/', 'console.cloud.google.com') })}</li>
      <li>${T('Top bar → project picker → {new} (any name, e.g. "mytube").', { new: b('New project') })}</li>
      <li>${T('{library}, search {api}, click {enable}.', { library: b('APIs &amp; Services &rarr; Library'), api: b('YouTube Data API v3'), enable: b('Enable') })}</li>
      <li>${T('{path}. Copy the key.', { path: b('APIs &amp; Services &rarr; Credentials &rarr; Create credentials &rarr; API key') })}</li>
      <li>${T('Click the new key → {path} → Save.', { path: b('API restrictions &rarr; Restrict key &rarr; YouTube Data API v3') })}</li>
      <li>${T("Put it in the server's {env} as {line}, then restart it with {cmd} in {dir} there.", { env: c('~/mytube/.env'), line: c('YOUTUBE_API_KEY=…'), cmd: c('docker compose up -d'), dir: c('~/mytube') })}</li>
      <li>${T('For the local copy on the laptop ({cmd}), keep it in the login keyring instead:', { cmd: c('pixi run start') })}
        <pre>secret-tool store --label="MyTube YouTube API key" service mytube name YOUTUBE_API_KEY</pre></li>
    </ol>
    <p class="fine">${T("Free quota is 10,000 units a day. Checking uploads costs about 1 unit per 50 new videos, twice a day at most; listing a followed channel's older videos about 20 units, once a month; suggestions about 1 unit per followed channel, once a week; a search 100 units.")}</p></details>

    <h3 class="sechead">${T('Keyboard')}</h3>
    <p class="fine">${T('Press {key} anywhere for the list of shortcuts.', { key: c('?') })}</p></div>`);
}

// The last seven days, laid out for you to judge rather than to keep you going.
async function pageReview() {
  const d = await pg('/review');
  const max = Math.max(...d.days.map(x => x.secs), 1);
  const rated = d.worth + d.not_worth;
  const diff = d.total - d.prev;
  const came = Object.entries(d.intents).filter(([, n]) => n).map(([k, n]) => T(INTENT_TIMES[k], { n })).join(esc(t(', ')));
  const list = (title, rows) => rows.length ? `<div><h4>${title}</h4>${rows.map(r => `<div class="rrow"><span>${esc(r.name)}</span><span class="muted">${fmtMin(r.secs)}</span></div>`).join('')}</div>` : '';
  main(`<div class="pagehead"><h2>${T('Review')}</h2></div>
    <div class="review">
    <div class="stats">
      <div class="stat"><b>${fmtMin(d.total)}</b><span>${T('played this week')}${d.prev ? ` &middot; ${diff >= 0 ? T('{time} more than the week before', { time: fmtMin(Math.abs(diff)) }) : T('{time} less than the week before', { time: fmtMin(Math.abs(diff)) })}` : ''}</span></div>
      <div class="stat"><b>${d.finished.length}</b><span>${d.finished.length === 1 ? T('video finished') : T('videos finished')}</span></div>
      <div class="stat"><b>${rated ? T('{n} of {total}', { n: d.worth, total: rated }) : '&ndash;'}</b><span>${T('rated worth your time')}${d.unrated ? ` &middot; ${T('{n} not rated', { n: d.unrated })}` : ''}</span></div>
    </div>
    ${d.total ? '' : `<p class="note">${T('Playback time is counted from now on, so this fills in as you watch.')}</p>`}
    <div class="days">${d.days.map(x => `<div class="rrow"><span>${new Date(x.day + 'T12:00').toLocaleDateString(LOC, { weekday: 'short', day: 'numeric' })}</span>
      <span class="progress"><i style="width:${100 * x.secs / max}%"></i></span><span class="muted">${x.secs ? fmtMin(x.secs) : '&ndash;'}</span></div>`).join('')}</div>
    ${came ? `<p class="came">${T('You came {list}.', { list: H(came) })}</p>` : ''}
    <div class="where">${list(T('Where the time went'), d.channels)}</div>
    </div>
    ${d.finished.length ? `<h3 class="sechead">${T('Finished this week')}</h3>` + grid(d.finished) : ''}`);
}

// Where "Done for now" leads: nothing to click on.
async function pageDone() {
  await fresh(reboot());
  main(`<div class="donepage"><h2>${T("That's it for now.")}</h2>
    ${tallyText(B.tally) ? `<p>${T('{tally}.', { tally: tallyText(B.tally) })}</p>` : ''}
    <p class="muted">${T('Your queue will still be here. You can close this tab.')}</p>
    <p><a class="link" href="#/review">${T('This week in review')}</a></p></div>`);
}

// ---------------------------------------------------------------- router

const notFound = () => main(`<div class="pagehead"><h2>${T('Page not found')}</h2><p class="sub">${T('There is nothing at this address.')} <a class="link" href="#/">${T('Back to home')}</a></p></div>`);
const routeName = () => location.hash.replace(/^#\/?/, '').split(/[/?]/)[0];

// The tab title: a page sets pageTitle for a name of its own (a video, a channel, a playlist); the rest are fixed
// (English keys, translated when used).
let pageTitle = '';
const TITLES = { discover: 'Discover', following: 'Following', playlists: 'Playlists', review: 'Review', setup: 'Settings', done: 'Done for now' };

async function route() {
  const my = ++routeSeq;
  stopPlayer();
  closePopup();
  if (NATIVE) dlNative();   // what is downloaded on this phone, for the cards about to be drawn
  pageTitle = '';
  const slow = setTimeout(() => { if (my === routeSeq) document.body.classList.add('loading'); }, 150);   // a thin bar, only when a page is slow to arrive
  document.body.classList.remove('drawer');
  const [path, qs = ''] = location.hash.replace(/^#\/?/, '').split('?');
  const p = Object.fromEntries(new URLSearchParams(qs));
  const [name, ...rest] = path.split('/');
  const tab = { '': 'mix', discover: 'discover', channel: 'following', following: 'following', playlists: 'playlists', playlist: 'playlists', library: 'library', review: 'review', setup: 'setup' }[name];
  document.querySelectorAll('#side .nav a').forEach(a => a.classList.toggle('on', a.dataset.tab === tab));
  $('#search input').value = name === 'browse' ? (p.q || '') : '';
  try {
    const arg = decodeURIComponent(rest.join('/'));
    if (name === '') await pageMix(p);
    else if (name === 'browse') await pageBrowse(p);
    else if (name === 'channel') await pageBrowse(p, { channel: arg });
    else if (name === 'v') await pageVideo(arg, !!p.play, p.pl);
    else if (name === 'following') await pageFollowing(arg);
    else if (name === 'playlists') await pagePlaylists();
    else if (name === 'playlist') await pagePlaylist(arg);
    else if (name === 'library') await pageLibrary(arg);
    else if (name === 'discover') await pageDiscover();
    else if (name === 'review') await pageReview();
    else if (name === 'done') await pageDone();
    else if (name === 'setup') pageSetup();
    else notFound();
  } catch (e) {
    if (my !== routeSeq) return clearTimeout(slow);   // a later route() owns the page now
    main(`<p class="note err">${esc(e.message)}</p>`);
  }
  clearTimeout(slow);
  if (my !== routeSeq) return;
  document.body.classList.remove('loading');
  const title = pageTitle || (TITLES[routeName()] && t(TITLES[routeName()]));
  document.title = title ? `${title} · MyTube` : 'MyTube';
  dearrow();
}

// Ask the server for DeArrow titles/frames of the videos on screen that it has not cached yet, then patch them in.
async function dearrow() {
  if (!B.settings.dearrow) return;
  const vids = [...new Set([...document.querySelectorAll('#main [data-vid]')].map(el => el.dataset.vid))]
    .filter(v => CARDS[v] && CARDS[v].da === undefined);
  for (let i = 0; i < vids.length; i += 50) {
    let r;
    try { r = await api('/dearrow', { vids: vids.slice(i, i + 50) }); } catch { return; }
    for (const [vid, da] of Object.entries(r)) {
      const v = CARDS[vid];
      if (!v) continue;
      v.da = da;
      document.querySelectorAll(`#main [data-vid="${vid}"]`).forEach(el => {
        el.querySelectorAll(`img[data-tv="${vid}"]`).forEach(im => { const u = thumb(v, im.dataset.q); if (im.getAttribute('src') !== u) im.src = u; });
        if (da.title) el.querySelectorAll('[data-tt]').forEach(t => { if (t.closest('[data-vid]') === el) { t.textContent = ttl(v); t.title = tip(v); } });
      });
    }
  }
}
// A frame that fails to load falls back: DeArrow's frame -> YouTube's automatic frame -> the normal thumbnail.
document.addEventListener('error', e => {
  const im = e.target;
  if (!(im instanceof HTMLImageElement) || !im.dataset.tv) return;
  const frame = yti(im.dataset.tv, frameOf(im.dataset.q)), orig = yti(im.dataset.tv, im.dataset.q);
  const cur = im.getAttribute('src');
  if (cur.includes('dearrow-thumb')) im.src = frame;
  else if (cur === frame) im.src = orig;
}, true);
const refresh = async () => { await reboot(); await route(); };

// ---------------------------------------------------------------- actions

function markSeen(vid, on) {
  if (CARDS[vid]) CARDS[vid].watched = on;
  document.querySelectorAll(`[data-vid="${vid}"]`).forEach(el => {
    el.classList.toggle('seen', on);
    el.querySelectorAll('[data-act="seen"]').forEach(b => {
      b.title = seenTitle(on);
      if (b.hasAttribute('aria-label')) b.setAttribute('aria-label', seenTitle(on));
      if (!b.classList.contains('tbtn')) b.classList.toggle('on', on);
      const lbl = $('.lbl', b);
      if (lbl) lbl.innerHTML = seenLabel(on);
    });
  });
}
function markLater(vid, on) {
  if (CARDS[vid]) CARDS[vid].later = on;
  document.querySelectorAll(`[data-vid="${vid}"] [data-act="later"]`).forEach(b => {
    b.classList.toggle('on', on);
    b.title = laterTitle(on);
    if (b.hasAttribute('aria-label')) b.setAttribute('aria-label', laterTitle(on));
  });
}
function markRated(vid, r) {
  if (CARDS[vid]) CARDS[vid].rating = r;
  document.querySelectorAll(`[data-vid="${vid}"]`).forEach(el => {
    el.querySelectorAll('[data-act="like"]').forEach(b => b.classList.toggle('on', r > 0));
    el.querySelectorAll('[data-act="dislike"]').forEach(b => b.classList.toggle('on', r < 0));
  });
}
// pages where the "hide played videos" setting removes a video as soon as it is marked watched
const hidesWatched = () => B.settings.hide_watched && !/^#\/(v|playlist|library|history|liked|review|setup)/.test(location.hash);
async function setWatched(vid, on) {
  await api('/watched/' + vid, { watched: on });
  if (on && hidesWatched()) {
    toast(t('Marked watched and hidden.'), async () => { await api('/watched/' + vid, { watched: false }); await refresh(); });
    return refresh();
  }
  markSeen(vid, on);
  await reboot().catch(() => { /* the sidebar's counts catch up on the next page */ });
}

// ---- popup: the per-video menu and the "save to playlist" picker share one floating panel

let popHost = null, popAnchor = null;
function closePopup() { $('#popup').hidden = true; popHost = popAnchor = null; }
function openPopup(html, vid, anchor, host) {
  const pop = $('#popup');
  pop.innerHTML = html;
  pop.dataset.pv = vid;
  popHost = host; popAnchor = anchor;
  pop.hidden = false;
  const r = anchor.getBoundingClientRect(), w = pop.offsetWidth, ht = pop.offsetHeight;
  let left = r.left;
  if (left + w > innerWidth - 8) left = r.right - w;
  let top = r.bottom + 4;
  if (top + ht > innerHeight - 8 && r.top - ht - 4 > 60) top = r.top - ht - 4;
  pop.style.left = Math.max(8, left) + scrollX + 'px';
  pop.style.top = top + scrollY + 'px';
}
function menuPopup(vid, anchor, host) {
  const on = !!(CARDS[vid] && CARDS[vid].watched), r = (CARDS[vid] && CARDS[vid].rating) || 0;
  const why = CARDS[vid] && CARDS[vid].reason, nextIn = why && why.kind === 'next' ? why : null;   // a playlist's card on Home
  // (the playlist's name from the sidebar's list: the reason's text may be in another language)
  const plName = nextIn && ((B.playlists.find(p => p.id === nextIn.playlist) || {}).name || nextIn.text.replace(/^Next in: /, ''));
  openPopup(`<button class="mi" data-act="watch">${I.play}<span>${T('Play now')}</span></button>
    <button class="mi" data-act="like">${I.like}<span>${r > 0 ? T('Remove like') : T('More like this')}</span></button>
    <button class="mi" data-act="dislike">${I.dislike}<span>${r < 0 ? T('Remove dislike') : T('Fewer like this')}</span></button>
    <button class="mi" data-act="seen">${I.check}<span>${seenTitle(on, T)}</span></button>
    <button class="mi" data-act="later">${I.clock}<span>${laterTitle(!!(CARDS[vid] && CARDS[vid].later), T)}</span></button>
    <button class="mi" data-act="list">${I.save}<span>${T('Save to playlist')}</span></button>
    ${!NATIVE ? '' : CARDS[vid] && CARDS[vid].dl ? `<button class="mi" data-act="dlrm">${I.dl}<span>${T('Remove the download')}</span></button>`
      : DLJOBS[vid] && DLJOBS[vid].state !== 'error' ? '' : `<button class="mi" data-act="dl">${I.dl}<span>${T('Download')}</span></button>`}
    ${nextIn ? `<button class="mi" data-act="plpin" data-id="${nextIn.playlist}" data-q="${nextIn.pin ? 1 : 0}" data-name="${esc(plName)}">${I.pin}<span>${nextIn.pin ? T('Unpin this playlist from Home') : T('Pin this playlist to Home')}</span></button>
      <button class="mi" data-act="plquiet" data-id="${nextIn.playlist}" data-q="0" data-name="${esc(plName)}">${I.home}<span>${T('Keep this playlist off Home')}</span></button>` : ''}
    <button class="mi" data-act="hide">${I.hide}<span>${T('Hide video forever')}</span></button>`, vid, anchor, host);
}
// The picker ticks the playlists that already hold the video; clicking one adds or removes it and the picker stays.
async function listPopup(vid, anchor, host) {
  let ids = [];
  try { ids = (await api('/playlists/of/' + vid)).ids; } catch { /* no ticks this time */ }
  openPopup(`<div class="mh">${T('Save to playlist')}</div>
    ${B.playlists.map(p => { const on = ids.includes(p.id); return `<button class="mi ${on ? 'in' : ''}" data-addto="${p.id}" role="menuitemcheckbox" aria-checked="${on}">${on ? I.check : I.list}<span>${esc(p.name)}</span></button>`; }).join('') || `<div class="mnone">${T('No playlists yet')}</div>`}
    <form id="popnew"><input class="field" type="text" name="name" placeholder="${esc(t('New playlist'))}" aria-label="${esc(t('New playlist name'))}"><button class="pill">${T('Add')}</button></form>`, vid, anchor, host);
}

document.addEventListener('click', async e => {
  const pop = $('#popup');
  const tg = e.target.closest('[data-act],[data-follow],[data-addto]');
  if (!tg) { if (!e.target.closest('#popup')) closePopup(); return; }
  const inPop = pop.contains(tg);
  const host = inPop ? popHost : tg.closest('[data-vid]');
  const vid = inPop ? pop.dataset.pv : host && host.dataset.vid;
  const anchor = inPop ? popAnchor : tg;
  if (inPop && tg.dataset.act && tg.dataset.act !== 'list') closePopup();
  else if (!inPop && !pop.hidden && tg.dataset.act !== 'menu' && tg.dataset.act !== 'list') closePopup();
  try {
    if (tg.dataset.follow !== undefined) {
      const on = tg.dataset.on !== '1';
      await api('/follow', { channel: tg.dataset.follow, cid: tg.dataset.cid, follow: on });
      const channel = tg.dataset.follow;
      toast(on ? (B.has_key ? t('Following {channel}. Its older videos arrive in a while.', { channel }) : t('Following {channel}', { channel })) : t('Unfollowed {channel}', { channel }));
      if (!location.hash.startsWith('#/v/')) return await refresh();
      tg.dataset.on = on ? 1 : 0;           // keep the player running: update in place
      tg.innerHTML = followLabel(on);
      tg.classList.toggle('solid', !on);
      return await reboot();
    }
    if (tg.dataset.addto !== undefined) {
      const on = !tg.classList.contains('in'), pid = +tg.dataset.addto, pv = pop.dataset.pv, at = popAnchor, ph = popHost;
      await api(`/playlists/${pid}/${on ? 'add' : 'remove'}`, { vid: pv });
      if (pid === B.watch_later) markLater(pv, on);
      toast(on ? t('Saved to playlist') : t('Removed from playlist'));
      await reboot();
      if (!pop.hidden && pop.dataset.pv === pv) await listPopup(pv, at, ph);
      return;
    }
    switch (tg.dataset.act) {
      case 'undo': {
        const fn = toastUndo;
        toastUndo = null; $('#toast').classList.remove('on', 'act');
        if (fn) await fn();
        return;
      }
      case 'later': {
        const on = !(CARDS[vid] && CARDS[vid].later);
        const set = async to => {
          B.watch_later = (await api('/later/' + vid, { on: to })).id;
          markLater(vid, to);
          await (location.hash === '#/playlist/' + B.watch_later ? refresh() : reboot());
        };
        // taken out on the Watch later playlist's own page: Undo puts it back where it was, as "Remove" does
        const row = !on && host && +host.dataset.pl === B.watch_later ? host : null, wl = B.watch_later;
        const before = row && row.nextElementSibling ? row.nextElementSibling.dataset.vid || null : null;
        await set(on);
        return toast(on ? t('Saved to Watch later') : t('Removed from Watch later'), async () => {
          if (!row) return set(!on);
          await api('/later/' + vid, { on: true });
          await api(`/playlists/${wl}/move`, { vid, before });
          markLater(vid, true);
          await refresh();
        });
      }
      case 'sugno': case 'sugyes': {
        const no = tg.dataset.act === 'sugno', cid = tg.dataset.cid, name = tg.dataset.name;
        await api('/suggest/dismiss', { cid, name, dismissed: no });
        if (no) toast(t('No more suggestions of {channel}.', { channel: name }), async () => { await api('/suggest/dismiss', { cid, name, dismissed: false }); await route(); });
        return route();
      }
      case 'sugrefresh': {
        tg.disabled = true; tg.textContent = t('Looking…');
        const r = await api('/suggest/refresh', {});
        toast(tn(r.channels, '{n} channel to suggest', '{n} channels to suggest') + (r.errors.length ? t('; {n} problem(s): {first}', { n: r.errors.length, first: r.errors[0] }) : ''));
        return await route();
      }
      case 'quiet': {
        const quiet = tg.dataset.q !== '1';
        await api('/follow/quiet', { channel: tg.dataset.ch, quiet });
        toast(quiet ? t('{channel} stays off the home page. Still on Following.', { channel: tg.dataset.ch }) : t('{channel} is back on the home page.', { channel: tg.dataset.ch }));
        return route();
      }
      case 'plpin': {
        const pin = tg.dataset.q !== '1';
        await api(`/playlists/${tg.dataset.id}/pin`, { pin });
        toast(pin ? t('{name} is pinned to the home page.', { name: tg.dataset.name }) : t('{name} is no longer pinned.', { name: tg.dataset.name }));
        return route();
      }
      case 'plquiet': {
        const id = tg.dataset.id, name = tg.dataset.name, quiet = tg.dataset.q !== '1';
        await api(`/playlists/${id}/quiet`, { quiet });
        toast(quiet ? t('{name} stays off the home page.', { name }) : t('{name} is back on the home page.', { name }),
          quiet ? async () => { await api(`/playlists/${id}/quiet`, { quiet: false }); await route(); } : undefined);
        return route();
      }
      case 'seek': {
        const secs = +tg.dataset.t;
        $('#player').scrollIntoView({ block: 'nearest' });
        if (player) { player.seek(secs); player.play(); return; }
        if (CARDS[vid]) CARDS[vid].resume = secs;
        return startPlayer(vid);
      }
      case 'subseek': {           // a line of the transcript (no scrolling to the player: on the phone it is above anyway)
        const secs = +tg.dataset.t;
        if (player) { player.seek(secs); player.play(); return; }
        if (CARDS[vid]) CARDS[vid].resume = secs;
        return startPlayer(vid);
      }
      case 'subgo': {             // the line before, this one again, or the next
        if (!SUBS || !SUBS.cues || !player || player !== SUBS.p) return;
        const c = SUBS.cues[Math.max(0, Math.min(SUBS.cues.length - 1, SUBS.k + +tg.dataset.d))];
        if (c) { player.seek(c.s); player.play(); setTimeout(subsTick, 100); }
        return;
      }
      case 'subcopy': return await subsCopy(vid);
      case 'sublist': {
        const list = $('#subs .sublist'), open = list.hidden;
        list.hidden = !open;
        tg.setAttribute('aria-expanded', open);
        tg.classList.toggle('on', open);
        const li = open && SUBS && SUBS.k >= 0 && list.children[SUBS.k];
        if (li) { SUBS.userAt = 0; list.scrollTop = li.offsetTop - list.clientHeight / 3; }
        return;
      }
      case 'moredesc': {
        const box = $('#main .ytdesc'), open = box.classList.toggle('clamp');
        tg.innerHTML = open ? T('Show more') : T('Show less');
        return;
      }
      case 'jumpnext': { const li = $('#main .plrows .nextup'); if (li) li.scrollIntoView({ block: 'center' }); return; }
      case 'closekeys': $('#keys').close(); return;
      case 'ytsignin': NATIVE.youtubeSignIn(); return;     // the app answers through ptNative('youtube', …)
      case 'ytsignout': NATIVE.youtubeSignOut(); return;
      case 'takeoutgo': return await takeoutImport(tg);
      case 'takeoutcancel': $('#takeoutres').innerHTML = ''; return;
      case 'forgetimport':
        if (tg.dataset.sure) {
          const r = await api('/takeout/forget', {});
          toast(t('Took back {watched} watched marks and {likes} likes', { watched: r.watched.toLocaleString(LOC), likes: r.ratings.toLocaleString(LOC) }));
          await reboot(); return route();
        }
        tg.dataset.sure = 1; tg.textContent = t('Really take it back? Click again');
        return;
      case 'menu':
        e.stopPropagation();
        if (!pop.hidden && popAnchor === tg) return closePopup();
        return menuPopup(vid, tg, host);
      case 'watch': location.hash = vhref({ ...(CARDS[vid] || { vid }), ...(host && host.dataset.pl ? { pl: host.dataset.pl } : {}) }, true); return;
      case 'play': e.preventDefault(); return startPlayer(vid);
      case 'intent': {
        api('/intent', { intent: tg.dataset.kind }).catch(() => { /* only a count for the Review page */ });
        setIntent(tg.dataset.kind, vid);
        $('#player').dataset.asked = 1;
        return startPlayer(vid);
      }
      case 'sbskip': if (player) player.seek(+tg.dataset.t); tg.remove(); return;
      case 'dl': return await dlStart(vid);
      case 'dlstop': return await dlRemove(vid, true);
      case 'dlrm': return await dlRemove(vid, false);
      case 'dlkeep': NATIVE.keepDownload(vid); toast(t('Kept until you remove it.')); return route();
      case 'showrel': tg.remove(); $('.watch').classList.remove('playing'); return;
      case 'seen': return await setWatched(vid, !(CARDS[vid] && CARDS[vid].watched));
      case 'list': e.stopPropagation(); return listPopup(vid, anchor, host);
      case 'like': case 'dislike': case 'unrate': {
        const want = { like: 1, dislike: -1, unrate: 0 }[tg.dataset.act];
        const r = (CARDS[vid] && CARDS[vid].rating) === want ? 0 : want;
        await api('/rate/' + vid, { rating: r });
        markRated(vid, r);
        toast(r > 0 ? t('Liked. Home leans towards its channel.') : r < 0 ? t('Disliked. Its channel comes up less.') : t('Rating removed.'));
        if (/^#\/(library\/liked|liked)/.test(location.hash) || (r < 0 && routeName() === '')) return route();
        return;
      }
      case 'hide':
        await api('/hide/' + vid, { hidden: true });
        toast(t('Hidden. It is listed at the end of History.'), async () => { await api('/hide/' + vid, { hidden: false }); await route(); });
        if (location.hash.startsWith('#/v/')) history.back(); else if (host) host.remove();
        return;
      case 'unhide': await api('/hide/' + vid, { hidden: false }); return route();
      case 'filters': {
        const panel = $('#main .filters');
        panel.hidden = !panel.hidden;
        tg.classList.toggle('on', !panel.hidden); tg.setAttribute('aria-expanded', !panel.hidden);
        return;
      }
      case 'reshuffle':
        await api('/reshuffle', {});
        if (routeName() === '') await route(); else location.hash = '#/';
        return toast(t('Different suggestions dealt.'));
      case 'refresh': {
        tg.disabled = true; tg.textContent = t('Checking…');
        const r = await api('/refresh_uploads', {});
        toast(tn(r.added, '{n} new upload found', '{n} new uploads found') + (r.errors.length ? t('; {n} problem(s): {first}', { n: r.errors.length, first: r.errors[0] }) : ''));
        return await refresh();
      }
      case 'plall': case 'plnone':
        document.querySelectorAll('#plresults .plpick:not(:disabled)').forEach(b => { b.checked = tg.dataset.act === 'plall'; });
        return plCount();
      case 'plgo': {
        const picked = [...document.querySelectorAll('#plresults .plpick:checked')].map(b => chanLists[b.dataset.i]);
        tg.disabled = true; tg.textContent = t('Importing…');
        let ok = 0, videos = 0, last, err;            // a channel's playlists: fetched from YouTube one at a time
        for (const [i, p] of picked.entries()) {
          tg.textContent = t('Importing {i} of {n}…', { i: i + 1, n: picked.length });
          try { const r = await api('/playlists/import', { url: p.yt_id }); ok++; videos += r.count; last = r.id; }
          catch (e2) { err = e2.message; if (/key|quota/i.test(err)) break; }
        }
        toast(tn(ok, 'Imported {n} playlist: {videos} videos', 'Imported {n} playlists: {videos} videos', { videos }) + (err ? t('. {n} failed: {why}', { n: picked.length - ok, why: err }) : ''));
        await reboot();
        if (ok === 1 && picked.length === 1) location.hash = '#/playlist/' + last; else await route();
        return;
      }
      case 'plsync': {
        tg.disabled = true; tg.textContent = t('Syncing…');
        const r = await api(`/playlists/${tg.dataset.id}/sync`, {});
        toast(syncMsg(r));
        return await refresh();
      }
      case 'up': case 'down':
        await api(`/playlists/${host.dataset.pl}/move`, { vid, dir: e.shiftKey ? (tg.dataset.act === 'up' ? 'top' : 'bottom') : tg.dataset.act });
        return route();
      case 'unlist': {
        const pl = host.dataset.pl, next = host.nextElementSibling, before = next ? next.dataset.vid : null;
        await api(`/playlists/${pl}/remove`, { vid });
        if (+pl === B.watch_later) markLater(vid, false);
        toast(t('Removed from the playlist.'), async () => {   // back where it was
          await api(`/playlists/${pl}/add`, { vid });
          await api(`/playlists/${pl}/move`, { vid, before });
          await refresh();
        });
        return await refresh();
      }
      case 'delpl':
        if (tg.dataset.sure) { await api('/playlists/' + tg.dataset.id, undefined, 'DELETE'); await reboot(); location.hash = '#/playlists'; }
        else { tg.dataset.sure = 1; tg.textContent = t('Really delete? Click again'); }
        return;
    }
  } catch (err) { fail(err); if (['refresh', 'plsync', 'plgo', 'sugrefresh'].includes(tg.dataset.act)) route(); }
});

let chanLists = [];                 // a channel's playlists, offered in #plresults to pick from
const plCount = () => {
  const n = document.querySelectorAll('#plresults .plpick:checked').length;
  const b = $('#plgo');
  b.textContent = t('Import {n} selected', { n }); b.disabled = !n;
};
const syncMsg = r => {
  const bits = [r.added && t('{n} added', { n: r.added }), r.removed && t('{n} removed', { n: r.removed }), r.unavailable && t('{n} no longer on YouTube', { n: r.unavailable })].filter(Boolean);
  return t('"{name}": {changes}', { name: r.name, changes: bits.join(t(', ')) || t('already up to date') });
};

document.addEventListener('change', async e => {
  if (e.target.id === 'tofiles' || e.target.id === 'todir') {
    const picked = [...e.target.files].map(f => ({ file: f, path: f.webkitRelativePath || f.name }));
    e.target.value = '';
    return takeoutScan(picked);
  }
  if (e.target.classList.contains('tokind')) {      // a whole part on or off: its channels or playlists follow
    document.querySelectorAll(`#takeoutres .topick[data-part="${e.target.dataset.part}"]:not(:disabled)`).forEach(b => { b.checked = e.target.checked; });
    return takeoutCount();
  }
  if (e.target.classList.contains('topick')) {
    const k = $(`#to-${e.target.dataset.part}`);
    k.checked = !!document.querySelector(`#takeoutres .topick[data-part="${e.target.dataset.part}"]:checked`);
    return takeoutCount();
  }
  if (e.target.dataset.num) {
    const k = e.target.dataset.num, n = +e.target.value;
    try { await api('/settings', { [k]: n }); B[k] = n; toast(t('Saved.')); } catch (err) { fail(err); }
    return;
  }
  if (e.target.dataset.sb) {
    const k = e.target.dataset.sb, a = e.target.value;
    try { await api('/settings', { sb: { [k]: a } }); B.sb[k] = a; toast(t('Saved.')); } catch (err) { fail(err); }
    return;
  }
  if (e.target.dataset.adl) {
    NATIVE.setAutoDownload(e.target.dataset.adl, e.target.type === 'checkbox' ? String(e.target.checked) : e.target.value);
    return toast(t('Saved.'));
  }
  if (e.target.dataset.ahead) {
    const v = e.target.value;
    NATIVE.setAutoDownload('pl:' + e.target.dataset.ahead, v);
    e.target.closest('.pill').classList.toggle('on', v !== '0');
    $('.lbl', e.target.closest('.pill')).innerHTML = aheadLabel(+v);
    return toast(v === '0' ? t('Download ahead is off. Its downloads are removed, unless you kept them.')
      : autoDl().mobile ? t('Downloading ahead.') : t('Downloading ahead, on Wi-Fi.'));
  }
  if (e.target.dataset.nat) {
    NATIVE.setPref(e.target.dataset.nat, e.target.type === 'checkbox' ? String(e.target.checked) : e.target.value);
    return toast(t('Saved.'));
  }
  if (e.target.classList.contains('plpick')) return plCount();
  if (e.target.dataset.set) {
    try { B.settings = await api('/settings', { [e.target.dataset.set]: e.target.checked }); renderSide(); toast(t('Saved.')); }
    catch (err) { e.target.checked = !e.target.checked; fail(err); }
  }
});

document.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, data = Object.fromEntries(new FormData(f));
  try {
    if (f.id === 'search') { location.hash = '#/browse?q=' + enc(data.q.trim()); }
    else if (f.id === 'plnew') { await api('/playlists', { name: data.name }); await refresh(); }
    else if (f.id === 'popnew') {
      await api('/playlists', { name: data.name, vid: $('#popup').dataset.pv });
      closePopup(); toast(t('Playlist created')); await reboot();
    } else if (f.id === 'plimport' && !/[?&]list=/.test(data.url) && /@|\/(channel|c|user)\/|^\s*UC[\w-]{22}\s*$/.test(data.url)) {
      const d = await api('/playlists/channel', { url: data.url });
      chanLists = d.items;
      $('#plresults').innerHTML = d.items.length ? `<div class="rows">
        <div class="r plain subhead"><div class="name"><b>${Tn(d.items.length, '{n} public playlist by {channel}', '{n} public playlists by {channel}', { channel: d.channel })}</b>
          <div class="sub">${T('Tick the ones to import')}</div></div>
          <button class="pill" data-act="plall">${T('All')}</button><button class="pill" data-act="plnone">${T('None')}</button>
          <button class="pill solid" data-act="plgo" id="plgo"></button></div>
        ${d.items.map((p, i) => `<label class="r plain"><input type="checkbox" class="plpick" data-i="${i}" ${p.existing ? 'disabled' : ''}>
          <div class="name"><b>${esc(p.name)}</b><div class="sub">${Tn(p.total, '{n} video', '{n} videos')}</div></div>
          ${p.existing ? `<span class="muted">${T('Already imported')}</span>` : ''}</label>`).join('')}</div>`
        : `<p class="empty">${T('{channel} has no public playlists.', { channel: d.channel })}</p>`;
      if (d.items.length) plCount();
    } else if (f.id === 'plimport') {
      toast(t('Importing from YouTube…'));
      const r = await api('/playlists/import', { url: data.url });
      toast(r.synced ? t('Already imported. {changes}', { changes: syncMsg(r) }) : t('Imported "{name}": {n} videos', { name: r.name, n: r.count }) + (r.skipped ? t(' ({n} unavailable)', { n: r.skipped }) : ''));
      await reboot(); location.hash = '#/playlist/' + r.id;
    } else if (f.id === 'chanurl') {
      const r = await api('/follow_url', { url: data.url }); toast(t('Following {channel}', { channel: r.channel })); await refresh();
    }
  } catch (err) { fail(err); }
});

// ---------------------------------------------------------------- chrome: menu, theme, shortcuts

// The fixed text of index.html is English there, marked for translation: data-t on an element whose text is a
// string (a <kbd> inside it stands as {0}, {1}… in the key and is kept as it is), data-t-title, data-t-placeholder
// and data-t-aria-label on one whose attribute is.
function translateStatic() {
  document.documentElement.lang = PT.lang;
  if (!PT.dict) return;
  document.documentElement.style.setProperty('--t-watched', JSON.stringify(t('Watched')));   // style.css's label on a watched thumbnail
  document.querySelectorAll('[data-t]').forEach(el => {
    const kids = [...el.children];
    let i = 0;
    const key = [...el.childNodes].map(x => x.nodeType === Node.TEXT_NODE ? x.textContent : x.nodeType === Node.ELEMENT_NODE ? `{${i++}}` : '').join('').replace(/\s+/g, ' ').trim();
    const tr = tdict(key);
    if (tr === null) return;
    el.dataset.en = el.textContent.replace(/\s+/g, ' ').trim();
    el.replaceChildren(...tr.split(/\{(\d+)\}/).map((x, j) => j % 2 ? kids[+x] : document.createTextNode(x)).filter(Boolean));
  });
  for (const a of ['title', 'placeholder', 'aria-label'])
    document.querySelectorAll(`[data-t-${a}]`).forEach(el => el.setAttribute(a, t(el.getAttribute(a))));
}
translateStatic();

// The English of a translated piece ([data-en]): shown in a small bubble when the mouse rests on it, or on a long
// press on a touch screen. The long press that shows it does nothing else (no click, no link menu); a press inside
// the player is left alone, as is text selection outside links and buttons.
const enTip = (() => {
  let box = null, el = null, timer = null, hideT = null, press = null, pressShown = false;
  const hide = () => { clearTimeout(timer); clearTimeout(hideT); el = null; if (box) box.hidden = true; };
  const show = (target, ms) => {
    if (!box) { box = document.createElement('div'); box.id = 'entip'; box.setAttribute('role', 'tooltip'); document.body.appendChild(box); }
    box.textContent = target.dataset.en;
    box.hidden = false;
    const r = target.getBoundingClientRect(), w = box.offsetWidth, h = box.offsetHeight;
    box.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px';
    box.style.top = (r.top - h - 6 >= 8 ? r.top - h - 6 : r.bottom + 6) + 'px';
    clearTimeout(hideT);
    if (ms) hideT = setTimeout(hide, ms);
  };
  const of = e => PT.dict && e.target.closest && !e.target.closest('.pshield, .pbar') ? e.target.closest('[data-en]') : null;
  document.addEventListener('pointerover', e => {
    if (e.pointerType !== 'mouse') return;
    const x = of(e);
    if (x === el) return;
    hide();
    if (x) { el = x; timer = setTimeout(() => { if (el === x && x.isConnected) show(x); }, 500); }
  });
  const long = x => { clearTimeout(timer); pressShown = true; show(x, 2500); };
  document.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse') return hide();
    const x = of(e);
    clearTimeout(timer);
    pressShown = false;
    press = x ? { x: e.clientX, y: e.clientY, el: x } : null;
    if (x) timer = setTimeout(() => long(x), 450);
  });
  document.addEventListener('pointermove', e => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) { clearTimeout(timer); press = null; }
  });
  for (const ev of ['pointerup', 'pointercancel']) document.addEventListener(ev, e => {
    if (e.pointerType === 'mouse') return;
    clearTimeout(timer); press = null;
    if (pressShown) setTimeout(() => { pressShown = false; }, 400);   // after the click this press may still make
  });
  // the browser's own long press (a link's menu) may come first: it shows the English instead
  document.addEventListener('contextmenu', e => {
    if (press && !pressShown) long(press.el);
    if (pressShown && e.target.closest && e.target.closest('a, button, label')) e.preventDefault();
  });
  document.addEventListener('click', e => { if (pressShown) { e.preventDefault(); e.stopPropagation(); pressShown = false; } }, true);
  addEventListener('scroll', hide, { passive: true });
  addEventListener('hashchange', hide);
  return { hide };
})();

$('#menu').addEventListener('click', () => {
  if (matchMedia('(max-width: 800px)').matches) { document.body.classList.toggle('drawer'); return; }
  const on = document.documentElement.classList.toggle('collapsed');
  try { localStorage.setItem('pt-collapsed', on ? '1' : '0'); } catch { /* ignore */ }
});
$('#scrim').addEventListener('click', () => document.body.classList.remove('drawer'));
$('#theme').addEventListener('click', () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('pt-theme', root.dataset.theme); } catch { /* ignore */ }
});
// ---- keyboard. j / k walk the videos on a page (focus moves to the title, so Enter opens it); the letter keys
// act on the focused video, or on the video of a video page; "g" then a letter goes to a page. "?" lists them.
const GO = { h: '#/', f: '#/following', d: '#/discover', p: '#/playlists', l: '#/library', r: '#/review', s: '#/setup' };
const KEY_ACT = { w: 'later', m: 'seen', l: 'like', p: 'watch' };
let goAt = 0;
// While a video plays, its keys are YouTube's: they take over j, k, l and m from the page until it stops.
const PLAYER_KEYS = {
  ' ': ['toggle'], k: ['toggle'], j: ['seekBy', -10], l: ['seekBy', 10], ArrowLeft: ['seekBy', -5], ArrowRight: ['seekBy', 5],
  ArrowUp: ['volBy', 0.05], ArrowDown: ['volBy', -0.05], m: ['mute'], f: ['fs'], c: ['cc'], '<': ['rateBy', -1], '>': ['rateBy', 1],
};
function playerKey(k) {
  // the phone's player has no bar here; give it the basic ones
  const c = pctl || {
    toggle: () => player.playing() ? player.pause() : player.play(),
    seekBy: s => player.seek(Math.max(0, player.time() + s)),
    jump: x => player.seek(x * player.dur()),
  };
  const [fn, arg] = PLAYER_KEYS[k] || (/^[0-9]$/.test(k) ? ['jump', k / 10] : []);
  if (!fn) return false;
  if (c[fn]) c[fn](arg);   // a player key the phone's player has nothing for still is no page key
  return true;
}
// run a data-act on a video as if a button inside its card had been clicked
function runAct(act, host) {
  const b = document.createElement('button');
  b.dataset.act = act; b.hidden = true;
  host.appendChild(b); b.click(); b.remove();
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closePopup(); document.body.classList.remove('drawer'); return; }
  const el = document.activeElement, k = e.key;
  if (e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || $('#keys').open) return;
  if (k === '/') { e.preventDefault(); $('#search input').focus(); return; }
  if (k === '?') { $('#keys').showModal(); return; }
  if (Date.now() - goAt < 1500) {
    goAt = 0;
    if (GO[k] !== undefined) { e.preventDefault(); location.hash = GO[k]; return; }
  }
  if (k === 'g') { goAt = Date.now(); return; }
  const onVideo = routeName() === 'v', host = el.closest('#main [data-vid]') || (onVideo && $('#main .primary[data-vid]'));
  if (onVideo && (el === document.body || el.closest('#player'))) {   // the player, while nothing else has the focus
    if (k === ' ' && !player) {
      if (el.closest('button, input, a:not(.poster)')) return;   // a focused button of the end screen or the question: Space presses it
      e.preventDefault(); return host && startPlayer(host.dataset.vid);
    }
    if (player && playerKey(k)) { e.preventDefault(); return; }
  }
  if (k === 'j' || k === 'k') {
    const all = [...document.querySelectorAll('#main a.vt')].filter(a => a.offsetParent);
    if (!all.length) return;
    let i = all.indexOf(el);
    if (i < 0) i = Math.max(0, all.findIndex(a => a.getBoundingClientRect().bottom > 64)) - (k === 'j' ? 1 : 0);   // start at the first one in view
    const to = all[Math.max(0, Math.min(all.length - 1, i + (k === 'j' ? 1 : -1)))];
    to.focus({ preventScroll: true });
    (to.closest('[data-vid]') || to).scrollIntoView({ block: 'nearest' });
    return;
  }
  if (!host) return;
  if (k === 's') { e.preventDefault(); return listPopup(host.dataset.vid, el === document.body ? $('[data-act="list"]', host) || host : el, host); }
  if (KEY_ACT[k]) {
    e.preventDefault();
    if (k === 'p' && onVideo && host.classList.contains('primary')) return startPlayer(host.dataset.vid);
    runAct(KEY_ACT[k], host);
  }
});
$('#keys').addEventListener('click', e => { if (e.target.id === 'keys') e.target.close(); });   // a click on the backdrop

// ---- reordering a playlist by dragging a row's handle
let dragVid = null, onGrip = false;
const dropMarks = () => document.querySelectorAll('.dropbefore, .dropafter, .dragging').forEach(x => x.classList.remove('dropbefore', 'dropafter', 'dragging'));
document.addEventListener('mousedown', e => { onGrip = !!e.target.closest('.grip'); });
document.addEventListener('dragstart', e => {
  const li = e.target.closest && e.target.closest('.plrows li');
  if (!li) return;
  if (!onGrip) { e.preventDefault(); return; }
  dragVid = li.dataset.vid;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', dragVid);
  setTimeout(() => li.classList.add('dragging'));
});
document.addEventListener('dragover', e => {
  const li = dragVid && e.target.closest && e.target.closest('.plrows li');
  if (!li) return;
  e.preventDefault();
  const r = li.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
  document.querySelectorAll('.dropbefore, .dropafter').forEach(x => x.classList.remove('dropbefore', 'dropafter'));
  if (li.dataset.vid !== dragVid) li.classList.add(after ? 'dropafter' : 'dropbefore');
});
document.addEventListener('drop', async e => {
  const li = dragVid && e.target.closest && e.target.closest('.plrows li');
  if (!li) return;
  e.preventDefault();
  const vid = dragVid, after = li.classList.contains('dropafter');
  const next = after ? li.nextElementSibling : li, before = next ? next.dataset.vid : null;
  dragVid = null; dropMarks();
  if (li.dataset.vid === vid || before === vid) return;
  try { await api(`/playlists/${li.dataset.pl}/move`, { vid, before }); await route(); } catch (err) { fail(err); }
});
document.addEventListener('dragend', () => { dragVid = null; dropMarks(); });

// ---------------------------------------------------------------- Google Takeout import (Settings)
// The export arrives as a .zip (or the parts of a split one), its unzipped folder, or single files from it. The
// files go to the server one at a time under one token; it says what they hold, and nothing changes until Import.
const TO_WANT = /\.(csv|json|html?)$/i;
const TO_MAX = 300e6;                // the server's limit for one file

// The entries of a zip worth sending, as { path, size, open() -> Blob }. The archive is read in place from its
// central directory, so only those entries are inflated (an export can hold gigabytes of uploaded videos).
async function zipEntries(file) {
  const view = async (at, len) => new DataView(await file.slice(at, at + len).arrayBuffer());
  const tl = Math.min(file.size, 65557), tail = await view(file.size - tl, tl);
  let e = -1;
  for (let i = tl - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error(t('{file} is not a zip file, or is not complete', { file: file.name }));
  let count = tail.getUint16(e + 10, true), size = tail.getUint32(e + 12, true), off = tail.getUint32(e + 16, true);
  if (e >= 20 && tail.getUint32(e - 20, true) === 0x07064b50) {     // zip64: over 4 GB or 65,535 entries
    const z = await view(Number(tail.getBigUint64(e - 12, true)), 56);
    count = Number(z.getBigUint64(32, true)); size = Number(z.getBigUint64(40, true)); off = Number(z.getBigUint64(48, true));
  }
  const cd = await view(off, size), dec = new TextDecoder(), out = [];
  for (let at = 0, k = 0; k < count && at + 46 <= size && cd.getUint32(at, true) === 0x02014b50; k++) {
    const method = cd.getUint16(at + 10, true), nl = cd.getUint16(at + 28, true), xl = cd.getUint16(at + 30, true);
    let csize = cd.getUint32(at + 20, true), usize = cd.getUint32(at + 24, true), local = cd.getUint32(at + 42, true);
    const path = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + at + 46, nl));
    for (let x = at + 46 + nl; x + 4 <= at + 46 + nl + xl; x += 4 + cd.getUint16(x + 2, true)) {
      if (cd.getUint16(x, true) !== 1) continue;                    // the zip64 field: the sizes that did not fit
      let y = x + 4;
      if (usize === 0xFFFFFFFF) { usize = Number(cd.getBigUint64(y, true)); y += 8; }
      if (csize === 0xFFFFFFFF) { csize = Number(cd.getBigUint64(y, true)); y += 8; }
      if (local === 0xFFFFFFFF) local = Number(cd.getBigUint64(y, true));
    }
    at += 46 + nl + xl + cd.getUint16(at + 32, true);
    if (!TO_WANT.test(path) || (method !== 0 && method !== 8)) continue;
    out.push({ path, size: usize, open: async () => {
      const h = await view(local, 30), start = local + 30 + h.getUint16(26, true) + h.getUint16(28, true);
      const raw = file.slice(start, start + csize);
      return method === 0 ? raw : new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
    } });
  }
  return out;
}

// picked: [{ file, path }] from a file picker or a drop. Zips are opened up; a whole Google export holds other
// products too, so when there is a YouTube folder only its files are kept.
async function takeoutFiles(picked) {
  let out = [];
  for (const { file, path } of picked) {
    if (/\.zip$/i.test(file.name)) out.push(...await zipEntries(file));
    else if (TO_WANT.test(file.name)) out.push({ path, size: file.size, open: async () => file });
  }
  if (out.some(f => /youtube/i.test(f.path))) out = out.filter(f => /youtube/i.test(f.path));
  const big = out.filter(f => f.size > TO_MAX);
  if (big.length) toast(t('Left out, too large to be part of a YouTube export: {files}', { files: big.map(f => f.path.split('/').pop()).join(', ') }));
  return out.filter(f => f.size <= TO_MAX);
}

async function takeoutScan(picked) {
  const box = $('#takeoutres');
  if (!picked.length || !box) return;
  box.innerHTML = `<p class="note">${T('Reading…')}</p>`;
  try {
    const files = await takeoutFiles(picked);
    if (!files.length) throw new Error(t('nothing from YouTube in there. Pick the Takeout .zip, its unzipped folder, or files from its "YouTube and YouTube Music" folder.'));
    const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
    for (const [i, f] of files.entries()) {
      box.innerHTML = `<p class="note">${T('Reading {i} of {n} files…', { i: i + 1, n: files.length })}</p>`;
      const r = await fetch(PT.base + '/api/takeout/file?' + qs({ token, name: f.path }), { method: 'POST', body: await f.open() });
      if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(typeof d.detail === 'string' ? d.detail : r.statusText); }
    }
    takeoutShow(token, await api('/takeout/summary?' + qs({ token })));
  } catch (err) { box.innerHTML = ''; fail(err); }
}

// One row per kind of data found, ticked when it would bring something new; channels and playlists can be
// picked one by one under "Choose".
function takeoutShow(token, d) {
  const n = x => x.toLocaleString(LOC), s = (x, one, many) => Tn(x, one, many, { n: n(x) });   // markup
  const mon = day => new Date(day + 'T12:00').toLocaleDateString(LOC, { month: 'short', year: 'numeric' });
  const part = (key, title, bits, fresh, picks) => `<div class="r plain">
    <input type="checkbox" class="tokind" id="to-${key}" data-part="${key}" ${fresh ? 'checked' : 'disabled'}>
    <div class="name"><label for="to-${key}"><b>${title}</b></label><div class="sub">${bits.filter(Boolean).join(' &middot; ')}</div>
      ${picks && fresh ? `<details><summary>${T('Choose')}</summary><div class="topicks">${picks}</div></details>` : ''}</div></div>`;
  const pick = (key, v, on, name, note) => `<label><input type="checkbox" class="topick" data-part="${key}" data-v="${esc(v)}" ${on ? 'checked' : 'disabled'}>
    <span>${esc(name)}</span><span class="muted">${note}</span></label>`;
  let h = '';
  if (d.history) {
    const x = d.history;
    h += part('history', T('Watch history'), [s(x.videos, '{n} video', '{n} videos') + (x.first ? T(', {from} to {to}', { from: mon(x.first), to: mon(x.last) }) : ''),
      x.new ? T('{n} not marked watched here yet', { n: n(x.new) }) : T('all marked watched already')], x.new);
  }
  if (d.likes) {
    const x = d.likes;
    h += part('likes', T('Liked videos'), [s(x.videos, '{n} video', '{n} videos'), x.new ? T('{n} not liked here yet', { n: n(x.new) }) : T('all liked already')], x.new);
  }
  if (d.subs) {
    const fresh = d.subs.filter(c => !c.followed);
    h += part('subs', T('Subscriptions'), [s(d.subs.length, '{n} channel', '{n} channels'), fresh.length ? T('{n} not followed yet', { n: n(fresh.length) }) : T('all followed already')],
      fresh.length, d.subs.map(c => pick('subs', c.id, !c.followed, c.name, c.followed ? T('following') : '')).join(''));
  }
  if (d.playlists) {
    const fresh = d.playlists.filter(p => p.new), videos = fresh.reduce((t, p) => t + p.new, 0);
    const unknown = !B.has_key && fresh.reduce((t, p) => t + p.unknown, 0);
    h += part('playlists', T('Playlists'), [s(d.playlists.length, '{n} playlist', '{n} playlists'), fresh.length ? T('{videos} to add', { videos: H(s(videos, '{n} video', '{n} videos')) }) : T('all here already'),
      unknown && T('{n} not known here yet show once a YouTube key is set', { n: n(unknown) })], fresh.length,
      d.playlists.map(p => pick('playlists', p.i, p.new, p.name, !p.new ? T('here already') : p.existing ? T('adds {n} to yours', { n: p.new }) : s(p.total, '{n} video', '{n} videos'))).join(''));
  }
  const box = $('#takeoutres');
  box.dataset.token = token;
  box.innerHTML = `<div class="rows takeout">${h}
    <div class="r plain"><button class="pill solid" data-act="takeoutgo" id="takeoutgo">${T('Import')}</button><button class="pill" data-act="takeoutcancel">${T('Cancel')}</button></div></div>`;
  takeoutCount();
}
const takeoutCount = () => { $('#takeoutgo').disabled = !document.querySelector('#takeoutres .tokind:checked'); };

async function takeoutImport(btn) {
  const box = $('#takeoutres'), on = k => !!(box.querySelector(`#to-${k}`) || {}).checked;
  const picks = k => on(k) ? [...box.querySelectorAll(`.topick[data-part="${k}"]:checked`)].map(b => b.dataset.v) : [];
  btn.disabled = true; btn.textContent = t('Importing…');
  let r;
  try {
    r = await api('/takeout/import', { token: box.dataset.token, history: on('history'), likes: on('likes'),
      subs: picks('subs'), playlists: picks('playlists').map(Number) });
  } catch (err) { btn.disabled = false; btn.innerHTML = T('Import'); throw err; }
  const n = x => x.toLocaleString(LOC), pl = r.playlists;
  const bits = [r.watched && t('{n} marked watched', { n: n(r.watched) }), r.liked && t('{n} liked', { n: n(r.liked) }),
    r.followed && tn(r.followed, 'following {n} more channel', 'following {n} more channels', { n: n(r.followed) }),
    pl && pl.videos && t(pl.videos === 1 ? (pl.ids.length === 1 ? '{n} video in {k} playlist' : '{n} video in {k} playlists') : (pl.ids.length === 1 ? '{n} videos in {k} playlist' : '{n} videos in {k} playlists'),
      { n: n(pl.videos), k: n(pl.ids.length) })].filter(Boolean);
  toast(bits.length ? t('Brought in: {what}.', { what: bits.join(t(', ')) }) + (pl && pl.pending ? t(' {n} playlist videos wait for a YouTube key.', { n: n(pl.pending) }) : '') : t('Nothing new to bring in.'));
  await reboot();
  return route();
}

// dropping a zip, files or a folder on the Settings drop area
const readDir = async rd => { const all = []; for (;;) { const b = await new Promise((ok, no) => rd.readEntries(ok, no)); if (!b.length) return all; all.push(...b); } };
const dropWalk = async en => en.isFile
  ? [await new Promise((ok, no) => en.file(file => ok({ file, path: en.fullPath.replace(/^\//, '') }), no))]
  : (await Promise.all((await readDir(en.createReader())).map(dropWalk))).flat();
for (const ev of ['dragenter', 'dragover']) document.addEventListener(ev, e => {
  const zone = e.target.closest && e.target.closest('#todrop');
  if (!zone || dragVid) return;
  e.preventDefault(); zone.classList.add('over');
});
document.addEventListener('dragleave', e => { const z = $('#todrop'); if (z && e.target === z && !z.contains(e.relatedTarget)) z.classList.remove('over'); });
document.addEventListener('drop', async e => {
  const zone = e.target.closest && e.target.closest('#todrop');
  if (!zone || dragVid) return;
  e.preventDefault(); zone.classList.remove('over');
  const entries = [...e.dataTransfer.items].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  try {
    takeoutScan(entries.length ? (await Promise.all(entries.map(dropWalk))).flat()
      : [...e.dataTransfer.files].map(file => ({ file, path: file.name })));
  } catch (err) { fail(err); }
});

document.addEventListener('input', e => {
  if (e.target.id === 'chanfilter') { chanFilter = e.target.value; applyChanFilter(); }
});

// Scroll positions are kept per history entry, so Back returns to where you were on a long page and a new page
// starts at the top (once it has arrived, not before). Without the Navigation API every page starts at the top.
try { history.scrollRestoration = 'manual'; } catch { /* old browser */ }
const SCROLLS = new Map();
const navKey = () => (window.navigation && navigation.currentEntry && navigation.currentEntry.key) || null;
let curKey = navKey();
addEventListener('scroll', () => { if (curKey) SCROLLS.set(curKey, scrollY); }, { passive: true });
window.addEventListener('hashchange', async () => {
  curKey = navKey();
  const y = (curKey && SCROLLS.get(curKey)) || 0;
  await route();
  scrollTo(0, y);
});

(async () => {
  if (NATIVE && NATIVE.profile) NATIVE.profile(PT.base);   // the phone opens this profile next time, and reports watching to it
  try {
    await reboot();
    if (NATIVE) {                   // downloads left running by an earlier visit
      const d = dlNative();
      Object.assign(DLJOBS, d.jobs);
      if (Object.values(d.jobs).some(j => j.state !== 'error')) dlWatch();
    }
    await route();
  } catch (e) { main(`<p class="note err">${T('Could not reach the MyTube server: {why}', { why: e.message })}</p>`); }
})();
