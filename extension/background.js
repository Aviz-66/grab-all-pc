// GrabAll Background Service Worker (Manifest V3)

const DEFAULT_CONFIG = {
  daemonUrl: 'http://127.0.0.1:17890',
  authToken: '',
  interceptDownloads: false,
  autoSniff: true,
};

// In-memory cache of sniffed media per tab: tabId -> Array<{ url, type, time }>
const tabMedia = new Map();

// Initialize configuration & auto-sync cookies to GrabAll
chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(null);
  const updated = { ...DEFAULT_CONFIG, ...existing };
  await chrome.storage.local.set(updated);
  setupContextMenus();
  await autoPairToken(updated.daemonUrl || 'http://127.0.0.1:17890');
});

chrome.runtime.onStartup.addListener(async () => {
  setupContextMenus();
  const cfg = await chrome.storage.local.get(DEFAULT_CONFIG);
  await autoPairToken(cfg.daemonUrl || 'http://127.0.0.1:17890');
});

// Setup Context Menus
function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'graball-link-direct',
      title: '⚡ Download Link with GrabAll (Direct)',
      contexts: ['link'],
    });

    chrome.contextMenus.create({
      id: 'graball-page-best',
      title: '🎬 Download Video — Best Quality',
      contexts: ['page', 'link', 'video'],
    });

    chrome.contextMenus.create({
      id: 'graball-page-1080',
      title: '📺 Download Video — 1080p',
      contexts: ['page', 'link', 'video'],
    });

    chrome.contextMenus.create({
      id: 'graball-page-720',
      title: '📺 Download Video — 720p',
      contexts: ['page', 'link', 'video'],
    });

    chrome.contextMenus.create({
      id: 'graball-page-audio',
      title: '🎵 Download Audio Only (MP3)',
      contexts: ['page', 'link', 'video', 'audio'],
    });

    chrome.contextMenus.create({
      id: 'graball-playlist',
      title: '📑 Download Entire Playlist',
      contexts: ['page', 'link'],
    });
  });
}

// Handle Context Menu Clicks
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  let targetUrl = '';
  let engine = 'ytdlp';
  let quality = 'best';
  let playlist = false;

  const stored = await chrome.storage.local.get({ preferredQuality: 'best' });
  if (stored.preferredQuality) {
    quality = stored.preferredQuality;
  }

  if (info.menuItemId === 'graball-link-direct') {
    targetUrl = info.linkUrl;
    engine = 'direct';
  } else if (info.menuItemId === 'graball-page-best') {
    targetUrl = info.linkUrl || info.srcUrl || tab?.url;
    quality = 'best';
  } else if (info.menuItemId === 'graball-page-1080') {
    targetUrl = info.linkUrl || info.srcUrl || tab?.url;
    quality = '1080';
  } else if (info.menuItemId === 'graball-page-720') {
    targetUrl = info.linkUrl || info.srcUrl || tab?.url;
    quality = '720';
  } else if (info.menuItemId === 'graball-page-audio') {
    targetUrl = info.linkUrl || info.srcUrl || tab?.url;
    quality = 'audio-mp3';
  } else if (info.menuItemId === 'graball-playlist') {
    targetUrl = info.linkUrl || tab?.url;
    playlist = true;
  }

  if (targetUrl) {
    try {
      await sendToDaemon({
        url: targetUrl,
        pageUrl: tab?.url,
        referer: tab?.url,
        title: tab?.title,
        engine: engine,
        quality: quality,
        playlist: playlist,
      });
      showBadgeSuccess(tab?.id);
    } catch (err) {
      console.error('Failed to send download:', err);
      showBadgeError(tab?.id);
    }
  }
});

// Sniff media stream requests (.m3u8, .mpd, .mp4, etc.)
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;

    const url = details.url;
    const lower = url.toLowerCase();

    let mediaType = null;
    if (lower.includes('.m3u8') || lower.includes('playlist.m3u8')) {
      mediaType = 'HLS (m3u8)';
    } else if (lower.includes('.mpd') || lower.includes('manifest.mpd')) {
      mediaType = 'DASH (mpd)';
    } else if (lower.endsWith('.mp4') || lower.includes('.mp4?')) {
      mediaType = 'MP4 Video';
    } else if (lower.endsWith('.webm') || lower.includes('.webm?')) {
      mediaType = 'WebM Video';
    }

    if (mediaType) {
      let list = tabMedia.get(details.tabId) || [];
      if (!list.some((item) => item.url === url)) {
        list.push({
          url: url,
          type: mediaType,
          time: Date.now(),
        });
        if (list.length > 25) list.shift();
        tabMedia.set(details.tabId, list);

        // Update badge
        chrome.action.setBadgeText({
          text: list.length.toString(),
          tabId: details.tabId,
        });
        chrome.action.setBadgeBackgroundColor({
          color: '#3b82f6',
          tabId: details.tabId,
        });
      }
    }
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] }
);

// Clean up tab media cache when tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  tabMedia.delete(tabId);
});

// Intercept browser downloads if enabled
chrome.downloads.onCreated.addListener(async (downloadItem) => {
  const config = await chrome.storage.local.get(DEFAULT_CONFIG);
  if (!config.interceptDownloads) return;

  // Don't intercept downloads originating from localhost daemon
  if (downloadItem.url.includes('127.0.0.1') || downloadItem.url.includes('localhost')) {
    return;
  }

  // Cancel and erase browser's native download
  try {
    await chrome.downloads.cancel(downloadItem.id);
    await chrome.downloads.erase({ id: downloadItem.id });
  } catch (err) {
    // Might fail if already completed or canceled
  }

  // Forward to GrabAll daemon
  try {
    await sendToDaemon({
      url: downloadItem.url,
      pageUrl: downloadItem.referrer,
      referer: downloadItem.referrer,
      fileName: downloadItem.filename ? downloadItem.filename.split(/[\\/]/).pop() : '',
      engine: 'direct',
    });
  } catch (err) {
    console.error('Failed to intercept download:', err);
  }
});

const NATIVE_HOST_NAME = 'com.graball.launcher';
let activeLaunchPromise = null;

async function isDaemonOnline(daemonUrl, timeoutMs = 1200) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${daemonUrl}/api/ping`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function launchViaNativeHost(showWindow = false) {
  return new Promise((resolve) => {
    if (!chrome.runtime || typeof chrome.runtime.sendNativeMessage !== 'function') {
      resolve(false);
      return;
    }
    try {
      chrome.runtime.sendNativeMessage(
        NATIVE_HOST_NAME,
        { action: 'launch', show: Boolean(showWindow) },
        (resp) => {
          if (chrome.runtime.lastError || !resp || !resp.ok) {
            resolve(false);
            return;
          }
          resolve(true);
        }
      );
    } catch {
      resolve(false);
    }
  });
}

async function launchViaProtocolHandler(showWindow = false) {
  const protoUrl = showWindow ? 'graball://show' : 'graball://start';
  try {
    const tab = await chrome.tabs.create({ url: protoUrl, active: false });
    if (tab && tab.id) {
      setTimeout(() => {
        chrome.tabs.get(tab.id, (cur) => {
          if (chrome.runtime.lastError || !cur) return;
          const u = String(cur.url || cur.pendingUrl || '');
          if (u === '' || u === 'about:blank' || u.startsWith('graball://')) {
            chrome.tabs.remove(tab.id).catch(() => {});
          }
        });
      }, 2500);
    }
    return true;
  } catch {
    return false;
  }
}

// Automatically launch graball.exe (silently via Native Messaging, falling back to graball://)
// and wait until its local HTTP server responds to /api/ping.
async function ensureDaemonRunning(daemonUrl, { showWindow = false } = {}) {
  const cleanUrl = (daemonUrl || DEFAULT_CONFIG.daemonUrl).replace(/\/+$/, '');
  if (await isDaemonOnline(cleanUrl, 800)) {
    return true;
  }

  if (activeLaunchPromise) {
    return await activeLaunchPromise;
  }

  activeLaunchPromise = (async () => {
    let triggered = await launchViaNativeHost(showWindow);
    if (!triggered) {
      triggered = await launchViaProtocolHandler(showWindow);
    }
    if (!triggered) {
      return false;
    }

    const deadline = Date.now() + 7500;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      if (await isDaemonOnline(cleanUrl, 800)) {
        await autoPairToken(cleanUrl);
        return true;
      }
    }
    return false;
  })();

  try {
    return await activeLaunchPromise;
  } finally {
    activeLaunchPromise = null;
  }
}

// Auto-pair extension with local GrabAll app (zero manual token copy-pasting)
async function autoPairToken(daemonUrl) {
  try {
    const res = await fetch(`${daemonUrl}/api/pair`, {
      method: 'POST',
      headers: {
        'X-GrabAll-Ext': chrome.runtime.id || 'graball-mv3',
      },
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.token) {
        await chrome.storage.local.set({ authToken: data.token });
        syncYouTubeCookies(daemonUrl, data.token);
        return data.token;
      }
    }
  } catch (e) {
    // Daemon offline or older version
  }
  return '';
}

function isYouTubeLikeUrl(u) {
  if (!u) return false;
  const lower = u.toLowerCase();
  return lower.includes('youtube.com') || lower.includes('youtu.be') || lower.includes('googlevideo.com');
}

async function collectBrowserCookies(url, pageUrl, storeId) {
  const seen = new Set();
  const cookies = [];
  const addUnique = (list) => {
    for (const c of list || []) {
      const key = `${c.domain}|${c.path}|${c.name}`;
      if (!seen.has(key)) {
        seen.add(key);
        cookies.push(c);
      }
    }
  };

  const baseFilter = storeId ? { storeId } : {};

  try {
    if (url) {
      addUnique(await chrome.cookies.getAll({ ...baseFilter, url }));
    }
    if (pageUrl && pageUrl !== url) {
      addUnique(await chrome.cookies.getAll({ ...baseFilter, url: pageUrl }));
    }
    // For YouTube / youtu.be links, always include full .youtube.com + .google.com login cookies
    if (isYouTubeLikeUrl(url) || isYouTubeLikeUrl(pageUrl)) {
      addUnique(await chrome.cookies.getAll({ ...baseFilter, domain: 'youtube.com' }));
      addUnique(await chrome.cookies.getAll({ ...baseFilter, domain: 'google.com' }));
      if (storeId && cookies.length === 0) {
        addUnique(await chrome.cookies.getAll({ domain: 'youtube.com' }));
        addUnique(await chrome.cookies.getAll({ domain: 'google.com' }));
      }
    }
  } catch (err) {
    console.warn('Could not read cookies for URL:', url, err);
  }
  return cookies;
}

// Keep fresh YouTube/Google cookies synced to GrabAll whenever YouTube rotates auth cookies
const YT_AUTH_COOKIE_NAMES = new Set([
  'LOGIN_INFO',
  'SID',
  'SAPISID',
  '__Secure-1PSID',
  '__Secure-3PSID',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
  '__Secure-1PSIDTS',
  '__Secure-3PSIDTS',
  'SIDCC',
  '__Secure-1PSIDCC',
  '__Secure-3PSIDCC',
]);

let ytCookieSyncTimer = null;
if (chrome.cookies && chrome.cookies.onChanged) {
  chrome.cookies.onChanged.addListener((changeInfo) => {
    const c = changeInfo?.cookie;
    if (!c || changeInfo.removed) return;
    const dom = String(c.domain || '').toLowerCase();
    if (!dom.includes('youtube.com')) return;
    if (!YT_AUTH_COOKIE_NAMES.has(c.name)) return;

    if (ytCookieSyncTimer) clearTimeout(ytCookieSyncTimer);
    ytCookieSyncTimer = setTimeout(async () => {
      ytCookieSyncTimer = null;
      const cfg = await chrome.storage.local.get(DEFAULT_CONFIG);
      const daemonUrl = (cfg.daemonUrl || DEFAULT_CONFIG.daemonUrl).replace(/\/+$/, '');
      let token = cfg.authToken || '';
      if (!token) token = await autoPairToken(daemonUrl);
      await syncYouTubeCookies(daemonUrl, token, c.storeId || null);
    }, 2500);
  });
}

// Keep fresh YouTube/Google cookies synced to GrabAll so even "+ Add URL" inside graball.exe works on YouTube!
async function syncYouTubeCookies(daemonUrl, token, storeId = null) {
  try {
    const cookies = await collectBrowserCookies('https://www.youtube.com/', '', storeId);
    if (!cookies.length) return { success: true, signedIn: false, count: 0 };
    const res = await fetch(`${daemonUrl}/api/sync-cookies`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Daemon-Token': token || '',
        'X-GrabAll-Ext': chrome.runtime.id || 'graball-mv3',
      },
      body: JSON.stringify({ cookies }),
    });
    if (res.ok) {
      return await res.json().catch(() => ({ success: true }));
    }
  } catch (e) {
    // Ignore when GrabAll is closed
  }
  return null;
}

// Send request to local Go daemon
async function sendToDaemon({
  url,
  pageUrl,
  referer,
  title,
  fileName,
  engine = 'auto',
  quality = 'best',
  videoCodec = '',
  speedMode = '',
  playlist = false,
  playlistStart = 0,
  playlistEnd = 0,
  playlistCount = 0,
  playlistItems = null,
  embedSubs = false,
  subLangs = '',
  embedChapters = false,
  storeId = null,
}) {
  const config = await chrome.storage.local.get({
    ...DEFAULT_CONFIG,
    preferredSpeedMode: '',
    preferredVideoCodec: 'h264',
    preferredEmbedSubs: false,
    preferredSubLangs: 'en',
    preferredEmbedChapters: false,
  });
  const daemonUrl = config.daemonUrl || 'http://127.0.0.1:17890';
  let token = config.authToken || '';
  if (!token) {
    token = await autoPairToken(daemonUrl);
  }

  // Collect relevant cookies (including .youtube.com + .google.com for YouTube/youtu.be)
  const cookies = await collectBrowserCookies(url, pageUrl, storeId);

  const payload = {
    url: url,
    title: title || '',
    fileName: fileName || '',
    engine: engine,
    quality: quality || 'best',
    videoCodec: videoCodec || config.preferredVideoCodec || 'h264',
    speedMode: speedMode || config.preferredSpeedMode || '',
    playlist: Boolean(playlist),
    playlistStart: Number(playlistStart) || 0,
    playlistEnd: Number(playlistEnd) || 0,
    playlistCount: Number(playlistCount) || 0,
    playlistItems: Array.isArray(playlistItems) ? playlistItems : undefined,
    embedSubs: Boolean(embedSubs),
    subLangs: subLangs || config.preferredSubLangs || 'en',
    embedChapters: Boolean(embedChapters),
    userAgent: navigator.userAgent,
    referer: referer || pageUrl || '',
    cookies: cookies,
  };

  const postAdd = async (tok) =>
    fetch(`${daemonUrl}/api/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Daemon-Token': tok,
        'X-GrabAll-Ext': chrome.runtime.id || 'graball-mv3',
      },
      body: JSON.stringify(payload),
    });

  let response;
  try {
    response = await postAdd(token);
  } catch (netErr) {
    // GrabAll is not running — silently launch graball.exe and retry automatically!
    const started = await ensureDaemonRunning(daemonUrl, { showWindow: false });
    if (!started) {
      throw netErr;
    }
    const freshCfg = await chrome.storage.local.get(DEFAULT_CONFIG);
    token = freshCfg.authToken || (await autoPairToken(daemonUrl));
    response = await postAdd(token);
  }

  // If token rotated or missing, auto-pair once and retry transparently
  if (response.status === 401) {
    const refreshed = await autoPairToken(daemonUrl);
    if (refreshed) {
      response = await postAdd(refreshed);
    }
  }

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || `HTTP ${response.status}`);
  }

  return await response.json();
}

// Reusable authenticated RPC helper for popup / background daemon requests.
async function daemonRequest(path, { method = 'GET', body = null, autoLaunch = false, showWindow = false } = {}) {
  const cfg = await chrome.storage.local.get(DEFAULT_CONFIG);
  const daemonUrl = (cfg.daemonUrl || DEFAULT_CONFIG.daemonUrl).replace(/\/+$/, '');
  let token = cfg.authToken || '';
  if (!token) {
    token = await autoPairToken(daemonUrl);
  }

  const buildHeaders = (tok) => {
    const h = {
      'X-Daemon-Token': tok || '',
      'X-GrabAll-Ext': chrome.runtime.id || 'graball-mv3',
    };
    if (body !== null) {
      h['Content-Type'] = 'application/json';
    }
    return h;
  };

  const payloadStr = body !== null ? JSON.stringify(body) : undefined;
  let res;
  try {
    res = await fetch(`${daemonUrl}${path}`, {
      method,
      headers: buildHeaders(token),
      body: payloadStr,
    });
  } catch (netErr) {
    if (!autoLaunch) {
      throw netErr;
    }
    const started = await ensureDaemonRunning(daemonUrl, { showWindow });
    if (!started) {
      throw netErr;
    }
    const freshCfg = await chrome.storage.local.get(DEFAULT_CONFIG);
    token = freshCfg.authToken || (await autoPairToken(daemonUrl));
    res = await fetch(`${daemonUrl}${path}`, {
      method,
      headers: buildHeaders(token),
      body: payloadStr,
    });
  }

  if (res.status === 401) {
    const refreshed = await autoPairToken(daemonUrl);
    if (refreshed) {
      token = refreshed;
      res = await fetch(`${daemonUrl}${path}`, {
        method,
        headers: buildHeaders(token),
        body: payloadStr,
      });
    }
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return { data, token, daemonUrl };
}

function showBadgeSuccess(tabId) {
  if (!tabId) return;
  chrome.action.setBadgeText({ text: '✓', tabId });
  chrome.action.setBadgeBackgroundColor({ color: '#10b981', tabId });
  setTimeout(() => {
    const count = (tabMedia.get(tabId) || []).length;
    chrome.action.setBadgeText({ text: count > 0 ? count.toString() : '', tabId });
    chrome.action.setBadgeBackgroundColor({ color: '#3b82f6', tabId });
  }, 2000);
}

function showBadgeError(tabId) {
  if (!tabId) return;
  chrome.action.setBadgeText({ text: '!', tabId });
  chrome.action.setBadgeBackgroundColor({ color: '#ef4444', tabId });
  setTimeout(() => {
    const count = (tabMedia.get(tabId) || []).length;
    chrome.action.setBadgeText({ text: count > 0 ? count.toString() : '', tabId });
    chrome.action.setBadgeBackgroundColor({ color: '#3b82f6', tabId });
  }, 2000);
}

// Runtime message listener for popup & content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'MEDIA_DETECTED_FROM_DOM') {
    const tabId = sender?.tab?.id;
    const item = message.media;
    if (tabId >= 0 && item && item.url) {
      const list = tabMedia.get(tabId) || [];
      if (!list.some((m) => m.url === item.url)) {
        list.push({ url: item.url, type: item.type || 'Video', time: Date.now() });
        if (list.length > 25) list.shift();
        tabMedia.set(tabId, list);
      }
    }
    sendResponse({ ok: true });
    return true;
  }

  if (message.type === 'GET_TAB_MEDIA') {
    const list = tabMedia.get(message.tabId) || [];
    sendResponse({ media: list });
    return true;
  }

  if (message.type === 'SEND_DOWNLOAD') {
    const payload = {
      ...message.payload,
      storeId: message.payload?.storeId || sender?.tab?.cookieStoreId || null,
    };
    sendToDaemon(payload)
      .then((res) => sendResponse({ success: true, data: res }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'PREVIEW_MEDIA') {
    (async () => {
      try {
        const storeId = message.payload?.storeId || sender?.tab?.cookieStoreId || null;
        const cookies = await collectBrowserCookies(message.payload?.url, message.payload?.pageUrl, storeId);
        const res = await daemonRequest('/api/media/preview', {
          method: 'POST',
          autoLaunch: true,
          body: {
            url: message.payload?.url || '',
            videoCodec: message.payload?.videoCodec || 'h264',
            userAgent: navigator.userAgent,
            referer: message.payload?.pageUrl || '',
            cookies,
          },
        });
        sendResponse({ success: true, preview: res.data?.preview });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'PREVIEW_PLAYLIST') {
    (async () => {
      try {
        const storeId = message.payload?.storeId || sender?.tab?.cookieStoreId || null;
        const cookies = await collectBrowserCookies(message.payload?.url, message.payload?.pageUrl, storeId);
        const res = await daemonRequest('/api/playlist/preview', {
          method: 'POST',
          autoLaunch: true,
          body: {
            url: message.payload?.url || '',
            title: message.payload?.title || '',
            playlistStart: Number(message.payload?.playlistStart) || 1,
            playlistEnd: Number(message.payload?.playlistEnd) || 0,
            playlistCount: Number(message.payload?.playlistCount) || 0,
            userAgent: navigator.userAgent,
            referer: message.payload?.pageUrl || '',
            cookies,
          },
        });
        sendResponse({ success: true, data: res.data });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'CHECK_DAEMON') {
    chrome.storage.local.get(DEFAULT_CONFIG).then(async (config) => {
      const daemonUrl = (config.daemonUrl || 'http://127.0.0.1:17890').replace(/\/+$/, '');
      const storeId = message.storeId || sender?.tab?.cookieStoreId || null;
      try {
        const res = await fetch(`${daemonUrl}/api/ping`);
        if (res.ok) {
          const data = await res.json();
          let token = config.authToken || '';
          if (!token) {
            token = await autoPairToken(daemonUrl);
          } else {
            const syncRes = await syncYouTubeCookies(daemonUrl, token, storeId);
            if (syncRes) {
              data.youtubeCookiesSynced = Boolean(syncRes.signedIn);
              data.youtubeCookiesCount = Number(syncRes.count) || 0;
              data.youtubeCookiesUpdatedAt = syncRes.updatedAt || '';
            }
          }
          sendResponse({ online: true, info: data, token, daemonUrl });
        } else {
          sendResponse({ online: false, daemonUrl });
        }
      } catch (e) {
        sendResponse({ online: false, daemonUrl });
      }
    });
    return true;
  }

  if (message.type === 'SYNC_COOKIES_NOW') {
    (async () => {
      try {
        const cfg = await chrome.storage.local.get(DEFAULT_CONFIG);
        const daemonUrl = (cfg.daemonUrl || DEFAULT_CONFIG.daemonUrl).replace(/\/+$/, '');
        let token = cfg.authToken || '';
        if (!token) token = await autoPairToken(daemonUrl);
        const storeId = message.storeId || sender?.tab?.cookieStoreId || null;
        const res = await syncYouTubeCookies(daemonUrl, token, storeId);
        if (!res) {
          sendResponse({ success: false, error: 'Daemon offline' });
          return;
        }
        sendResponse({ success: true, ...res });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'CHECK_YTDLP_UPDATE') {
    const force = message.force ? '1' : '0';
    daemonRequest(`/api/ytdlp/check?force=${force}`)
      .then((res) => sendResponse({ success: true, info: res.data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'GET_YTDLP_STATUS') {
    daemonRequest('/api/ytdlp/status')
      .then((res) => sendResponse({ success: true, info: res.data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'UPDATE_YTDLP') {
    daemonRequest('/api/ytdlp/update', {
      method: 'POST',
      body: { force: Boolean(message.force) },
    })
      .then((res) => sendResponse({ success: true, data: res.data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'GET_QUEUE') {
    daemonRequest('/api/queue')
      .then((res) =>
        sendResponse({
          success: true,
          tasks: Array.isArray(res.data) ? res.data : [],
          token: res.token,
          daemonUrl: res.daemonUrl,
        })
      )
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'GET_DAEMON_CONFIG') {
    daemonRequest('/api/config')
      .then((res) => sendResponse({ success: true, config: res.data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'TASK_ACTION') {
    const id = message.id || '';
    const actionMap = {
      pause: { path: '/api/pause', body: { id } },
      resume: { path: '/api/resume', body: { id } },
      cancel: { path: '/api/cancel', body: { id } },
      delete: { path: '/api/delete', body: { id, deleteFile: Boolean(message.deleteFile) } },
      open_file: { path: '/api/open-file', body: { id } },
      open_folder: { path: '/api/open-folder', body: { id } },
      clear_completed: { path: '/api/clear-completed', body: {} },
    };
    const spec = actionMap[message.action];
    if (!spec) {
      sendResponse({ success: false, error: `Unknown action: ${message.action}` });
      return true;
    }
    daemonRequest(spec.path, { method: 'POST', body: spec.body })
      .then((res) => sendResponse({ success: true, data: res.data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'UPDATE_DAEMON_CONFIG') {
    daemonRequest('/api/config', { method: 'POST', body: message.payload || {} })
      .then((res) => sendResponse({ success: true, data: res.data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'SET_WHEN_DONE') {
    daemonRequest('/api/when-done', {
      method: 'POST',
      body: { action: message.action || 'none' },
    })
      .then((res) => sendResponse({ success: true, data: res.data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'LAUNCH_GRABALL') {
    chrome.storage.local.get(DEFAULT_CONFIG).then(async (config) => {
      const daemonUrl = (config.daemonUrl || DEFAULT_CONFIG.daemonUrl).replace(/\/+$/, '');
      const ok = await ensureDaemonRunning(daemonUrl, { showWindow: Boolean(message.showWindow) });
      sendResponse({ success: ok, daemonUrl });
    });
    return true;
  }

  if (message.type === 'OPEN_GRABALL_APP') {
    chrome.storage.local.get(DEFAULT_CONFIG).then(async (config) => {
      const daemonUrl = (config.daemonUrl || 'http://127.0.0.1:17890').replace(/\/+$/, '');
      try {
        const res = await daemonRequest('/api/show-window', {
          method: 'POST',
          body: {},
          autoLaunch: true,
          showWindow: true,
        });
        sendResponse({
          success: true,
          nativeGui: Boolean(res.data?.nativeGui),
          daemonUrl: res.daemonUrl || daemonUrl,
        });
      } catch (e) {
        sendResponse({ success: false, nativeGui: false, daemonUrl });
      }
    });
    return true;
  }
});
