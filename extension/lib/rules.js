// Pure rule logic for Brainrot Buddy. No chrome.* APIs, so it is unit-testable.

const DELAY_FORGIVE_MS = 5 * 60 * 1000;

export function entryKey(list, entry) {
  return `${list.id}|${entry.site}`;
}

export function hostFromUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? stripDots(u.hostname) : null;
  } catch {
    return null;
  }
}

// "youtube.com." (fully qualified, trailing dot) is the same site, so it must not slip past a match.
const stripDots = (host) => String(host).toLowerCase().replace(/\.+$/, '');

const globCache = new Map();
function globRegex(p) {
  let re = globCache.get(p);
  if (!re) {
    const glob = p.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    re = new RegExp(`^(?:.*\\.)?${glob}$`);
    if (globCache.size > 500) globCache.clear();
    globCache.set(p, re);
  }
  return re;
}

// Pattern is host-only; without '*' it also matches subdomains; '*' is a glob.
export function hostMatchesPattern(host, pattern) {
  if (!host) return false;
  const h = stripDots(host);
  const p = String(pattern).split('/')[0].trim().toLowerCase();
  if (!p) return false;
  if (!p.includes('*')) return h === p || h.endsWith('.' + p);
  return globRegex(p).test(h);
}

const toMinutes = t => {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
};

// Empty/missing schedule = always active. Ranges are [start, end) and end may be '24:00'.
export function isScheduleActive(schedule, date) {
  if (!schedule?.length) return true;
  const day = date.getDay();
  const mins = date.getHours() * 60 + date.getMinutes();
  return schedule.some(s =>
    (s.days || []).includes(day) &&
    (s.ranges || []).some(([start, end]) => mins >= toMinutes(start) && mins < toMinutes(end)));
}

const SCHEDULE_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

// Keeps only well-formed schedule rows (days 0-6, "HH:MM" ranges with start before end, end may be "24:00").
// A malformed row would make isScheduleActive throw on every navigation, so the background cleans what it stores.
export function cleanSchedule(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows.slice(0, 50) : []) {
    const days = [...new Set(Array.isArray(row?.days) ? row.days : [])]
      .filter(d => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b);
    const ranges = (Array.isArray(row?.ranges) ? row.ranges : []).slice(0, 50)
      .filter(r => Array.isArray(r) && typeof r[0] === 'string' && typeof r[1] === 'string'
        && SCHEDULE_TIME.test(r[0]) && (r[1] === '24:00' || SCHEDULE_TIME.test(r[1])) && r[0] < r[1])
      .map(([s, e]) => [s, e]);
    if (days.length && ranges.length) out.push({ days, ranges });
  }
  return out;
}

const pad = n => String(n).padStart(2, '0');

export function todayString(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function normalizeUsage(usage, now) {
  const today = todayString(new Date(now));
  return usage?.date === today && usage.minutes ? usage : { date: today, minutes: {} };
}

// Video tabs of search engines, where results play inline instead of sending you to the video's own site.
// Returns the search host (so a grant for it lifts the block) or null. Video embeds on other sites are untouched.
export function searchVideoHost(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = stripDots(u.hostname);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const q = u.searchParams;
  const path = u.pathname;
  const is = (domain) => host === domain || host.endsWith('.' + domain);
  let hit = false;
  if (/^(www\.)?google\.[a-z.]{2,6}$/.test(host)) {
    // Videos tab (udm=7, udm=vids, tbm=vid), short videos (udm=39), and the inline player that Google opens from
    // any result page via the URL fragment (#fpstate=ive&vld=...).
    const udm = q.get('udm');
    hit = (path.startsWith('/search') && (q.get('tbm') === 'vid' || ['7', '39', 'vids'].includes(udm)))
      || /(^|[#&])(fpstate=ive|vld=)/.test(u.hash);
  } else if (is('bing.com')) {
    hit = path.startsWith('/videos');
  } else if (is('duckduckgo.com')) {
    hit = q.get('iax') === 'videos' || q.get('ia') === 'videos' || q.get('iar') === 'videos';
  } else if (is('search.brave.com')) {
    hit = path.startsWith('/videos');
  } else if (is('video.search.yahoo.com')) {
    hit = true;
  } else if (is('search.yahoo.com')) {
    hit = path.startsWith('/search/video') || path.startsWith('/video');
  } else if (is('startpage.com')) {
    hit = q.get('cat') === 'video';
  } else if (is('ecosia.org')) {
    hit = path.startsWith('/videos');
  } else if (is('qwant.com')) {
    hit = q.get('t') === 'videos';
  } else if (is('kagi.com')) {
    hit = path.startsWith('/videos');
  } else if (/^(www\.)?yandex\.[a-z.]{2,6}$/.test(host)) {
    hit = path.startsWith('/video');
  }
  return hit ? host : null;
}

// ---------- allowlist ----------
// Entries are strings: "@handle" or "channel/UC..." for a YouTube channel, otherwise a link (host + path, no query).
// An allowlisted page is always allowed, whatever the lists, budgets or timers say.

const YT_HOSTS = new Set(['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com']);
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

function bareHost(host) {
  return stripDots(host).replace(/^www\./, '');
}

// { videoId, channel } for a YouTube URL; channel is "@handle" or "channel/ID" on channel pages.
export function parseYouTube(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = bareHost(u.hostname);
  const parts = u.pathname.split('/').filter(Boolean);
  let videoId = null;
  let channel = null;
  if (host === 'youtu.be') {
    videoId = parts[0] || null;
  } else if (YT_HOSTS.has(host)) {
    if (parts[0] === 'watch') videoId = u.searchParams.get('v');
    else if (['shorts', 'embed', 'live', 'v'].includes(parts[0])) videoId = parts[1] || null;
    else if (parts[0]?.startsWith('@')) channel = parts[0].toLowerCase();
    else if (parts[0] === 'channel' && parts[1]) channel = `channel/${parts[1]}`;
  } else {
    return null;
  }
  return { videoId: videoId && VIDEO_ID.test(videoId) ? videoId : null, channel };
}

// Turns what the user typed into a stored entry, or null if it is not usable.
export function normalizeAllowEntry(raw) {
  const text = String(raw ?? '').trim();
  if (!text || /\s/.test(text)) return null;
  if (/^@[\w.-]{3,}$/.test(text)) return text.toLowerCase();
  let u;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname.includes('.')) return null;
  const yt = parseYouTube(u.href);
  if (yt?.channel) return yt.channel;
  if (yt?.videoId) return `youtube.com/watch?v=${yt.videoId}`;
  return bareHost(u.hostname) + u.pathname.replace(/\/+$/, '');
}

export const isChannelEntry = (e) => e.startsWith('@') || e.startsWith('channel/');

// channel is the uploader of the video at url (resolved by the background), or null when unknown.
export function isAllowlisted(allowlist, url, channel = null) {
  if (!allowlist?.length) return false;
  const yt = parseYouTube(url);
  const urlChannel = (yt?.channel || channel || '').toLowerCase() || null; // channel/UC… ids keep their case in entries
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = bareHost(u.hostname);
  const path = u.pathname.replace(/\/+$/, '').toLowerCase();
  return allowlist.some((entry) => {
    if (isChannelEntry(entry)) return !!urlChannel && urlChannel === entry.toLowerCase();
    const want = parseYouTube(`https://${entry}`);
    if (want?.videoId) return yt?.videoId === want.videoId;
    // Same host rule as the lists: the entry's host also covers its subdomains. A path must match whole segments.
    const slash = entry.indexOf('/');
    const entryHost = (slash === -1 ? entry : entry.slice(0, slash)).toLowerCase();
    const entryPath = slash === -1 ? '' : entry.slice(slash).replace(/\/+$/, '').toLowerCase();
    if (host !== entryHost && !host.endsWith('.' + entryHost)) return false;
    return !entryPath || path === entryPath || path.startsWith(entryPath + '/');
  });
}

export function evaluateUrl({ config, usage, delayState = {}, grants = [], url, now, companionHost = null, videoChannel = null, localBlock = null }) {
  const allow = {
    action: 'allow', reason: null, site: null, listName: null, message: null,
    budgetMinutes: null, usedMinutes: null, delaySeconds: 0, trackKeys: [], delayKeys: [],
  };
  const host = hostFromUrl(url);
  if (!host || host === companionHost || config.phase !== 'locked') return allow;

  if (grants.some(g => g.expiresAt > now && hostMatchesPattern(host, g.site))) return allow;

  // Optional rule added by this install (see extension/local/index.js): { reason, site } to block, else null.
  const extra = localBlock?.(host);
  if (extra) return { ...allow, action: 'block', reason: extra.reason, site: extra.site };

  const videoHost = searchVideoHost(url);
  if (videoHost) return { ...allow, action: 'block', reason: 'search-video', site: videoHost };

  if (isAllowlisted(config.allowlist, url, videoChannel)) return allow;

  // Every active list entry that covers this host.
  const date = new Date(now);
  const minutes = normalizeUsage(usage, now).minutes;
  const matches = [];
  for (const list of config.lists || []) {
    if (!isScheduleActive(list.schedule, date)) continue;
    for (const entry of list.sites || []) {
      if (hostMatchesPattern(host, entry.site)) matches.push({ list, entry, key: entryKey(list, entry) });
    }
  }

  for (const { list, entry, key } of matches) {
    const base = { ...allow, site: entry.site, listName: list.name, message: list.message ?? null };
    const budget = entry.dailyBudgetMinutes;
    // No budget means blocked while the list is active, unless the entry has a timer: then it is only delayed.
    if (!budget && !(entry.delaySeconds > 0)) return { ...base, action: 'block', reason: 'schedule' };
    if (!budget) continue;
    const used = minutes[key] || 0;
    if (used >= budget) return { ...base, action: 'block', reason: 'budget', budgetMinutes: budget, usedMinutes: used };
  }

  const trackKeys = matches.filter(m => m.entry.dailyBudgetMinutes).map(m => m.key);
  const delayKeys = matches.filter(m => m.entry.delaySeconds > 0).map(m => m.key);
  // Delay applies only to entries not seen in the last 5 minutes.
  const due = matches.filter(m => m.entry.delaySeconds > 0 && now - (delayState[m.key] || 0) > DELAY_FORGIVE_MS);
  if (!due.length) return { ...allow, trackKeys, delayKeys };

  const top = due.reduce((a, b) => (b.entry.delaySeconds > a.entry.delaySeconds ? b : a));
  return {
    ...allow, action: 'delay', site: top.entry.site, listName: top.list.name, message: top.list.message ?? null,
    delaySeconds: top.entry.delaySeconds, trackKeys, delayKeys,
  };
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every(k => deepEqual(a[k], b[k]));
}

// True if the change needs no partner approval: same schedule, no removed site,
// no budget increase, no delay decrease. Name, message and new sites are free.
export function isTightening(oldList, newList) {
  const sched = s => (s?.length ? s : null);
  if (!deepEqual(sched(oldList.schedule), sched(newList.schedule))) return false;
  const newSites = newList.sites || [];
  return (oldList.sites || []).every(o => {
    const n = newSites.find(s => s.site === o.site);
    return !!n &&
      (n.dailyBudgetMinutes || 0) <= (o.dailyBudgetMinutes || 0) &&
      (n.delaySeconds || 0) >= (o.delaySeconds || 0);
  });
}
