// Brainrot Buddy service worker. All state lives in chrome.storage.local because the worker is suspended
// between events.
import {
  evaluateUrl, hostFromUrl, hostMatchesPattern, normalizeUsage, isTightening, todayString,
  parseYouTube, normalizeAllowEntry, isChannelEntry, isAllowlisted, cleanSchedule,
} from './lib/rules.js';
import { SITE_RE } from './lib/options.js';
import local from './local/index.js'; // optional local additions; empty unless this install adds some
import { verify } from './shared/crypto.js';
import { parseFragment, approvalMessage, randomId, buildRequestUrl, isPublicKey, ACTIONS } from './shared/protocol.js';

const MIN = 60_000;
const MAX_INTERVAL_MS = 2 * MIN; // cap per flush so a sleeping computer doesn't count as browsing
const REQUEST_TTL_MS = 60 * MIN;
const KEYS = ['config', 'usage', 'delayState', 'grants', 'pending', 'tracking'];

const fail = (error) => ({ ok: false, error });
const defaultConfig = () => ({ phase: 'draft', blockIncognito: true, showTimer: true, allowlist: [], lists: [], pubKey: null, companionUrl: '', ...local.defaults });
// Private tabs are only skipped when the user turned "block in incognito" off.
const skipTab = (config, tab) => !!tab?.incognito && !config.blockIncognito;
const pageUrl = (page, u) => chrome.runtime.getURL(`pages/${page}?u=${encodeURIComponent(u)}`);
// What local additions may use from here.
const localApi = {
  read, skipTab, hostFromUrl, hostMatchesPattern,
  blockTab: (tab) => chrome.tabs.update(tab.id, { url: pageUrl('blocked.html', tab.url) }).catch(() => {}),
};
const statusUrl = (kind, text) => chrome.runtime.getURL(`pages/status.html?kind=${kind}&text=${encodeURIComponent(text)}`);
// Origin + path without index.html or trailing slashes, so the companion matches however it is hosted.
const pageKey = (u) => u.origin + u.pathname.replace(/index\.html$/, '').replace(/\/+$/, '');

// ---------- storage and lock ----------

// Serializes read-modify-write sections. Never call withLock from inside another withLock callback (deadlock).
let chain = Promise.resolve();
function withLock(fn) {
  const run = chain.then(fn);
  chain = run.catch(() => {});
  return run;
}

async function read(now = Date.now()) {
  const r = await chrome.storage.local.get(KEYS);
  const state = {
    config: { ...defaultConfig(), ...r.config },
    usage: normalizeUsage(r.usage || { date: todayString(new Date(now)), minutes: {} }, now),
    delayState: r.delayState || {},
    grants: (r.grants || []).filter((g) => g.expiresAt > now),
    pending: r.pending && r.pending.expiresAt > now ? r.pending : null,
    tracking: r.tracking || null,
  };
  // Snapshot of what is stored, so write() can skip keys that did not change.
  Object.defineProperty(state, 'stored', { value: Object.fromEntries(KEYS.map((k) => [k, JSON.stringify(r[k] ?? null)])) });
  return state;
}

async function write(s) {
  const changed = {};
  for (const k of KEYS) {
    if (!s.stored || JSON.stringify(s[k] ?? null) !== s.stored[k]) changed[k] = s[k];
  }
  if (Object.keys(changed).length) await chrome.storage.local.set(changed);
}

// Uploader of a YouTube video as "@handle" or "channel/ID", via YouTube's public oEmbed endpoint (no cookies sent).
// Cached in chrome.storage.session (survives worker restarts, cleared when the browser closes), capped in size.
// Null when unknown (offline, private video, unusual channel URL).
const CHANNEL_CACHE_MAX = 200;
const LOOKUP_RETRY_MS = 60_000;
const failedLookups = new Map(); // videoId -> when the lookup failed; avoids re-waiting on the timeout at every sync
async function channelOf(videoId) {
  const { channelCache = {} } = await chrome.storage.session.get('channelCache').catch(() => ({}));
  if (videoId in channelCache) return channelCache[videoId];
  if (Date.now() - (failedLookups.get(videoId) ?? -Infinity) < LOOKUP_RETRY_MS) return null;
  let channel = null;
  try {
    const watch = `https://www.youtube.com/watch?v=${videoId}`;
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`, {
      credentials: 'omit', signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) throw new Error(String(r.status));
    channel = parseYouTube((await r.json()).author_url)?.channel ?? null;
  } catch {
    if (failedLookups.size > 100) failedLookups.clear();
    failedLookups.set(videoId, Date.now());
    return null; // not cached, so a later check retries
  }
  const keys = Object.keys(channelCache);
  if (keys.length >= CHANNEL_CACHE_MAX) delete channelCache[keys[0]];
  channelCache[videoId] = channel;
  await chrome.storage.session.set({ channelCache }).catch(() => {});
  return channel;
}

async function decide(s, url, now = Date.now()) {
  const yt = s.config.allowlist.some(isChannelEntry) ? parseYouTube(url) : null;
  const videoChannel = yt?.videoId ? await channelOf(yt.videoId) : null;
  const prepared = await local.prepare?.(s.config, url);
  return evaluateUrl({
    config: s.config, usage: s.usage, delayState: s.delayState, grants: s.grants, url, now, videoChannel,
    localBlock: local.block ? (host) => local.block(prepared, { config: s.config, host, url }) : null,
    companionHost: hostFromUrl(s.config.companionUrl),
  });
}

// ---------- navigation enforcement (not locked: read-only) ----------

async function enforceNavigation(d, blockOnly = false) {
  if (d.frameId !== 0) return;
  const s = await read();
  if (s.config.phase !== 'locked') return;
  // Only look the tab up when private tabs can be skipped at all (saves a tabs.get on every navigation).
  if (!s.config.blockIncognito && skipTab(s.config, await chrome.tabs.get(d.tabId).catch(() => null))) return;
  const { action } = await decide(s, d.url);
  if (action === 'allow') {
    const to = local.rewrite?.({ config: s.config, grants: s.grants, url: d.url, now: Date.now() });
    if (to) chrome.tabs.update(d.tabId, { url: to }).catch(() => {});
  }
  if (action === 'block') chrome.tabs.update(d.tabId, { url: pageUrl('blocked.html', d.url) }).catch(() => {});
  if (action === 'delay' && !blockOnly) chrome.tabs.update(d.tabId, { url: pageUrl('delay.html', d.url) }).catch(() => {});
}

const httpFilter = { url: [{ schemes: ['http', 'https'] }] };
chrome.webNavigation.onBeforeNavigate.addListener(enforceNavigation, httpFilter);
// Search engines like DuckDuckGo switch to their Videos tab without a page load.
chrome.webNavigation.onHistoryStateUpdated.addListener((d) => enforceNavigation(d, true), httpFilter);

// ---------- time tracking ----------

// Adds the running interval's time to its usage keys and refreshes delay timestamps. Mutates s.
function flush(s, now) {
  const t = s.tracking;
  if (!t) return;
  s.tracking = null;
  const mins = Math.min(Math.max(now - t.since, 0), MAX_INTERVAL_MS) / MIN;
  for (const k of t.keys) s.usage.minutes[k] = (s.usage.minutes[k] || 0) + mins;
  for (const k of t.delayKeys) s.delayState[k] = now;
  // A delay is forgiven for 5 minutes, so older stamps (also those of deleted lists) are never read again.
  for (const k of Object.keys(s.delayState)) if (now - s.delayState[k] > 5 * MIN) delete s.delayState[k];
}

// Only the focused window's active tab counts.
async function activeTab() {
  const win = await chrome.windows.getLastFocused().catch(() => null);
  if (!win?.focused) return null;
  const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
  return tab?.url ? { id: tab.id, url: tab.url, incognito: tab.incognito } : null;
}

// Inside withLock. Closes the running interval, opens one for the active tab, returns the tab if it must be blocked.
async function syncLocked(now) {
  const s = await read(now);
  flush(s, now);
  const tab = await activeTab();
  let enforce = null;
  if (tab && s.config.phase === 'locked' && !skipTab(s.config, tab)) {
    const d = await decide(s, tab.url, now);
    // A tab that is already open when its delay lapses (e.g. after sleep, or after >5 min unfocused) never
    // navigates, so it would be neither delayed nor tracked. Send it through the delay page like a fresh visit.
    if (d.action === 'block') enforce = { ...tab, page: 'blocked.html' };
    else if (d.action === 'delay') enforce = { ...tab, page: 'delay.html' };
    else if (d.trackKeys.length || d.delayKeys.length) {
      s.tracking = { keys: d.trackKeys, delayKeys: d.delayKeys, since: now };
    }
  }
  await write(s);
  return enforce;
}

// Resolves the active video's channel (a network call, up to its timeout) before the lock is taken, so a slow
// lookup never holds up saves and requests. The result lands in the session cache that decide() reads.
async function warmChannel() {
  try {
    const { config } = await chrome.storage.local.get(['config']);
    if (config?.phase !== 'locked' || !config.allowlist?.some(isChannelEntry)) return;
    const tab = await activeTab();
    const videoId = tab && parseYouTube(tab.url)?.videoId;
    if (videoId) await channelOf(videoId);
  } catch { /* the locked sync decides without it */ }
}

// Tab events arrive in bursts (session restore, closing many tabs). A sync that is already queued but not yet
// started covers any later request, so those collapse into one.
let syncQueued = false;
async function syncAndEnforce() {
  if (syncQueued) return;
  syncQueued = true;
  try {
    await warmChannel();
    const tab = await withLock(() => {
      syncQueued = false;
      return syncLocked(Date.now());
    });
    if (tab) await chrome.tabs.update(tab.id, { url: pageUrl(tab.page, tab.url) }).catch(() => {});
  } catch (e) {
    syncQueued = false;
    console.error('Brainrot Buddy: sync failed', e);
  }
}

// The tick only matters once locked (budgets, delays, schedules), so setup mode never wakes the worker.
async function ensureAlarm() {
  try {
    const { config } = await chrome.storage.local.get('config');
    const has = !!(await chrome.alarms.get('tick'));
    if (config?.phase === 'locked' && !has) await chrome.alarms.create('tick', { periodInMinutes: 0.5 });
    else if (config?.phase !== 'locked' && has) await chrome.alarms.clear('tick');
  } catch (e) {
    console.error('Brainrot Buddy: alarm setup failed', e);
  }
}
ensureAlarm();
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'tick') syncAndEnforce(); });
chrome.tabs.onActivated.addListener(() => syncAndEnforce());
chrome.tabs.onRemoved.addListener(() => syncAndEnforce());
chrome.windows.onFocusChanged.addListener(() => syncAndEnforce());
chrome.runtime.onStartup.addListener(async () => {
  // An interval left open when the browser closed would otherwise be charged to the first tab after startup.
  await withLock(async () => {
    const s = await read();
    s.tracking = null;
    await write(s);
  }).catch(() => {});
  syncAndEnforce();
});
// Web pages plus the extension's own pages (a tab that lands on the blocked page must close its running interval).
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  checkApproval(d.tabId, d.url);
  syncAndEnforce();
}, { url: [{ schemes: ['http', 'https', 'chrome-extension'] }] });
chrome.webNavigation.onReferenceFragmentUpdated.addListener((d) => {
  if (d.frameId !== 0) return;
  checkApproval(d.tabId, d.url);
  enforceNavigation(d, true); // e.g. Google's inline video player opens through the URL fragment
});

// ---------- approval redemption ----------

async function checkApproval(tabId, url) {
  try {
    const u = new URL(url);
    if (!u.hash.startsWith('#a=')) return;
    const s = await read();
    if (!s.config.companionUrl || pageKey(u) !== pageKey(new URL(s.config.companionUrl))) return;
    const f = parseFragment(u.hash);
    const res = f.type === 'approval'
      ? await withLock(() => redeem(f)).catch((e) => fail(e.message))
      : fail('This approval link is not valid.');
    const target = res.ok && res.back ? res.back : statusUrl(res.ok ? 'ok' : 'error', res.ok ? res.text : res.error);
    await chrome.tabs.update(tabId, { url: target });
  } catch (e) {
    console.error('Brainrot Buddy: approval failed', e);
  }
}

// Inside withLock. Single use: the pending request is cleared only after a successful apply.
async function redeem(f) {
  const now = Date.now();
  const s = await read(now);
  const p = s.pending;
  if (!p) return fail('No pending request. Ask again from the blocked page.');
  if (p.id !== f.id) return fail('This approval is for another request.');
  if (!s.config.pubKey) return fail('No partner is paired.');
  const durationOk = p.action === 'EXTEND' ? f.minutes >= 1 && f.minutes <= 1440 : f.minutes === 0;
  if (!durationOk) return fail('Invalid duration.');
  const msg = approvalMessage({ id: p.id, action: p.action, site: p.site, minutes: f.minutes });
  if (!(await verify(s.config.pubKey, msg, f.signature))) {
    return fail('Signature does not match. Check the passphrase and the link.');
  }
  const text = applyAction(s, p, f.minutes, now);
  s.pending = null;
  await write(s);
  return { ok: true, text, back: p.action === 'EXTEND' && hostFromUrl(p.originUrl) ? p.originUrl : null };
}

const repairSite = (pubKey) => `partner ${String(pubKey).slice(0, 12)}`;

// Mutates s. Uses the signed site string where it matters, so the partner approves exactly what gets changed.
function applyAction(s, p, minutes, now) {
  const c = s.config;
  const find = (id) => {
    if (!c.lists.some((l) => l.id === id)) throw new Error('That list no longer exists.');
    return c.lists.find((l) => l.id === id);
  };
  switch (p.action) {
    case 'EXTEND':
      s.grants.push({ site: p.site, expiresAt: now + minutes * MIN });
      return `Unlocked ${p.site} for ${minutes} min.`;
    case 'REMOVE_SITE': {
      const l = find(p.payload.listId);
      l.sites = l.sites.filter((e) => e.site !== String(p.site).toLowerCase());
      return `Removed ${p.site}.`;
    }
    case 'REMOVE_LIST':
      find(p.payload.listId);
      c.lists = c.lists.filter((l) => l.id !== p.payload.listId);
      return 'List removed.';
    case 'EDIT_LIST': {
      const list = cleanList(p.payload.list);
      if (!list) throw new Error('That list is not valid.');
      find(list.id);
      c.lists = c.lists.map((l) => (l.id === list.id ? list : l));
      return 'List updated.';
    }
    case 'INCOGNITO_OFF':
      c.blockIncognito = false;
      return 'Blocking in incognito turned off.';
    case 'ALLOW_ADD': {
      const entry = normalizeAllowEntry(p.site); // the signed string, so the partner approves exactly this
      if (!entry) throw new Error('That is not a valid channel or link.');
      if (!c.allowlist.includes(entry)) c.allowlist.push(entry);
      return `Always allowing ${entry}.`;
    }
    case 'REPAIR':
      if (p.site !== repairSite(p.payload.pubKey)) throw new Error('This request does not match the new pairing code.');
      c.pubKey = p.payload.pubKey;
      return 'Partner re-paired.';
    default: {
      const extra = local.actions?.[p.action];
      if (!extra) throw new Error('Unknown action.');
      return extra.apply(c, p);
    }
  }
}

// ---------- config sanitizing and lock-in ----------

const newListId = () => 'l_' + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => (b % 36).toString(36)).join('');

// Budgets and delays: numbers (or numeric strings) >= 0, anything else is dropped.
function num(v, max) {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.min(n, max) : undefined;
}

function cleanSite(e) {
  const site = String(e?.site ?? '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '');
  if (!SITE_RE.test(site)) return null; // same host-pattern rule as imported files; a bare "*" would match every site
  const out = { site };
  const budget = num(e.dailyBudgetMinutes, 1440);
  const delay = num(e.delaySeconds, 3600);
  if (budget !== undefined) out.dailyBudgetMinutes = budget;
  if (delay !== undefined) out.delaySeconds = delay;
  return out;
}

const LIST_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

function cleanList(l) {
  if (!l || typeof l !== 'object') return null;
  const out = {
    id: typeof l.id === 'string' && LIST_ID_RE.test(l.id) ? l.id : newListId(), // no '|': ids are joined into usage keys
    name: String(l.name ?? '').trim().slice(0, 100),
    sites: (Array.isArray(l.sites) ? l.sites : []).slice(0, 500).map(cleanSite).filter(Boolean),
  };
  if (typeof l.message === 'string' && l.message.trim()) out.message = l.message.trim().slice(0, 500);
  const schedule = cleanSchedule(l.schedule);
  if (schedule.length) out.schedule = schedule;
  return out;
}

// phase is never taken from the client; only lockIn changes it.
function cleanConfig(input, prev) {
  const c = input || {};
  return {
    phase: prev.phase,
    blockIncognito: c.blockIncognito !== false,
    showTimer: c.showTimer !== false, // cosmetic, so it can be changed freely even when locked
    allowlist: [...new Set((Array.isArray(c.allowlist) ? c.allowlist : []).map(normalizeAllowEntry).filter(Boolean))].slice(0, 200),
    lists: (Array.isArray(c.lists) ? c.lists : []).slice(0, 100).map(cleanList).filter(Boolean),
    pubKey: isPublicKey(c.pubKey) ? c.pubKey : null,
    companionUrl: typeof c.companionUrl === 'string' ? c.companionUrl.trim() : '',
    ...local.cleanConfig?.(c),
  };
}

// True if a locked-mode change needs a signed grant. companionUrl is pinned too: it is exempt from blocking,
// so letting it change would open a bypass.
function lockedChangeBlocked(o, n) {
  if (n.pubKey !== o.pubKey || n.companionUrl !== o.companionUrl) return true;
  if (o.blockIncognito && !n.blockIncognito) return true;
  if (local.loosened?.(o, n)) return true;
  if (n.allowlist.some((e) => !o.allowlist.includes(e))) return true; // adding is loosening, removing is free
  return o.lists.some((ol) => {
    const nl = n.lists.find((x) => x.id === ol.id);
    return !nl || !isTightening(ol, nl);
  });
}

async function saveConfig(input) {
  const s = await read();
  const next = cleanConfig(input, s.config);
  if (s.config.phase === 'locked' && lockedChangeBlocked(s.config, next)) return fail('needs-grant');
  s.config = next;
  await write(s);
  return { ok: true };
}

async function lockIn() {
  const s = await read();
  const c = s.config;
  if (c.phase !== 'draft') return fail('Already locked.');
  if (!isPublicKey(c.pubKey)) return fail('Paste the pairing code from your partner first.');
  if (!hostFromUrl(c.companionUrl)) return fail('The companion URL is missing or invalid.');
  if (!c.lists.length && !local.hasProtection?.(c)) return fail(local.text?.('lockNeeds') ?? 'Add a list first.');
  c.phase = 'locked';
  await write(s);
  return { ok: true };
}

// ---------- requests ----------

// Validates the payload against current state, so a request that cannot apply is refused up front.
function checkPayload(action, p, c) {
  const data = p || {};
  const has = (id) => c.lists.some((l) => l.id === id);
  if (action === 'REMOVE_SITE' || action === 'REMOVE_LIST') {
    if (!has(data.listId)) throw new Error('That list no longer exists.');
    return { listId: data.listId };
  }
  if (action === 'EDIT_LIST') {
    const list = cleanList(data.list);
    if (!list || !has(list.id)) throw new Error('That list no longer exists.');
    return { list };
  }
  if (action === 'INCOGNITO_OFF') {
    if (!c.blockIncognito) throw new Error('Blocking in incognito is already off.');
    return {};
  }
  if (action === 'ALLOW_ADD') {
    const entry = normalizeAllowEntry(data.entry);
    if (!entry) throw new Error('That is not a valid channel or link.');
    if (c.allowlist.includes(entry)) throw new Error('That is already on the allowlist.');
    return { entry };
  }
  if (action === 'REPAIR') {
    if (!isPublicKey(data.pubKey)) throw new Error('Invalid pairing code.');
    return { pubKey: data.pubKey };
  }
  return local.actions?.[action]?.check(data, c) ?? {};
}

async function createRequest(m) {
  const s = await read();
  const c = s.config;
  if (!isPublicKey(c.pubKey)) return fail('No partner is paired yet.');
  if (!hostFromUrl(c.companionUrl)) return fail('The companion URL is missing or invalid.');
  if (!ACTIONS.includes(m.action) && !local.actions?.[m.action]) return fail('Unknown action.');
  let site = String(m.site || '').trim().slice(0, 200);
  if (!site) return fail('Missing target.');
  // The signed site string names the new key, so the partner approves exactly that pairing code.
  if (m.action === 'REPAIR') site = repairSite(m.payload?.pubKey);
  const asked = Math.round(Number(m.minutes));
  const minutes = m.action === 'EXTEND' ? (asked >= 1 ? Math.min(asked, 1440) : 10) : 0;
  const now = Date.now();
  const pending = {
    id: randomId(), action: m.action, site, minutes,
    note: String(m.note || '').slice(0, 500), desc: String(m.desc || '').slice(0, 500),
    createdAt: now, expiresAt: now + REQUEST_TTL_MS,
    originUrl: hostFromUrl(m.originUrl) ? m.originUrl : '',
    payload: checkPayload(m.action, m.payload, c),
  };
  s.pending = pending;
  await write(s);
  return { ok: true, url: buildRequestUrl(c.companionUrl, { ...pending, pub: c.pubKey }) };
}

// ---------- messages from extension pages ----------

// Time left for the page's tab, for the on-page countdown (content/timer.js). timer is null when nothing is timed.
async function timerInfo(tab) {
  const none = { ok: true, timer: null };
  const host = hostFromUrl(tab?.url);
  if (!host) return none;
  const now = Date.now();
  const s = await read(now);
  if (s.config.phase !== 'locked' || !s.config.showTimer || skipTab(s.config, tab)) return none;

  // Always-allowed pages never show a timer, not even one left over from an approval for the site.
  const yt = s.config.allowlist.some(isChannelEntry) ? parseYouTube(tab.url) : null;
  const videoChannel = yt?.videoId ? await channelOf(yt.videoId) : null;
  if (isAllowlisted(s.config.allowlist, tab.url, videoChannel)) return none;

  const grant = s.grants.filter((g) => hostMatchesPattern(host, g.site)).sort((a, b) => b.expiresAt - a.expiresAt)[0];
  if (grant) return { ok: true, timer: { kind: 'grant', remainingMs: grant.expiresAt - now } };

  const d = await decide(s, tab.url, now);
  if (d.action !== 'allow') return none;
  let remaining = Infinity;
  for (const key of d.trackKeys) {
    const [listId, ...rest] = key.split('|');
    const entry = s.config.lists.find((l) => l.id === listId)?.sites.find((e) => e.site === rest.join('|'));
    if (!entry?.dailyBudgetMinutes) continue;
    let used = s.usage.minutes[key] || 0;
    // The stored usage only advances on events, so add the interval that is still running.
    if (s.tracking?.keys.includes(key)) used += Math.min(Math.max(now - s.tracking.since, 0), MAX_INTERVAL_MS) / MIN;
    remaining = Math.min(remaining, (entry.dailyBudgetMinutes - used) * MIN);
  }
  return Number.isFinite(remaining) ? { ok: true, timer: { kind: 'budget', remainingMs: Math.max(0, remaining) } } : none;
}

// Content scripts run inside web pages, so they may only ask for what they draw. Everything else (settings,
// requests, state) is for the extension's own pages.
const CONTENT_MESSAGES = new Set(['timerInfo', ...Object.keys(local.content || {})]);
const fromContentScript = (sender) => !!sender.tab && !!sender.url && !sender.url.startsWith(chrome.runtime.getURL(''));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (fromContentScript(sender) && !CONTENT_MESSAGES.has(msg?.type)) {
    sendResponse(fail('Not allowed from a web page.'));
    return false;
  }
  handleMessage(msg || {}, sender).then(sendResponse, (e) => sendResponse(fail(String(e?.message || e))));
  return true; // async reply
});

async function handleMessage(msg, sender) {
  switch (msg.type) {
    case 'timerInfo':
      return timerInfo(sender?.tab);
    case 'getState': {
      const s = await read();
      return { ok: true, config: s.config, usage: s.usage, pending: s.pending, grants: s.grants, now: Date.now() };
    }
    case 'saveConfig':
      return withLock(() => saveConfig(msg.config));
    case 'lockIn': {
      const r = await withLock(lockIn);
      if (r.ok) {
        await ensureAlarm();
        syncAndEnforce();
      }
      return r;
    }
    case 'getBlockInfo': {
      const s = await read();
      const decision = await decide(s, String(msg.url || ''));
      return {
        ok: true,
        decision,
        config: { phase: s.config.phase, hasPartner: !!s.config.pubKey, companionUrl: s.config.companionUrl },
        pending: s.pending,
      };
    }
    case 'createRequest':
      return withLock(() => createRequest(msg));
    case 'cancelRequest':
      return withLock(async () => {
        const s = await read();
        s.pending = null;
        await write(s);
        return { ok: true };
      });
    case 'delayDone':
      return withLock(async () => {
        const s = await read();
        const { delayKeys } = await decide(s, String(msg.url || ''));
        const now = Date.now();
        for (const k of delayKeys) s.delayState[k] = now;
        await write(s);
        return { ok: true };
      });
    default: {
      const handler = local.content?.[msg.type];
      return handler ? handler(msg, sender?.tab, localApi) : fail('Unknown message type.');
    }
  }
}

// ---------- install ----------

chrome.runtime.onInstalled.addListener((d) => {
  if (d.reason === 'install') chrome.runtime.openOptionsPage();
});
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
