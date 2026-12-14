// dev-reload-sw.js — Cliente de auto-reload em desenvolvimento via dev-watcher local
(() => {
  'use strict';

  const CONFIG = {
    ext: 'chat-continue-extension',
    watchUrl: 'http://127.0.0.1:45999/watch',
    autoReloadTab: true,
    activeTabOnly: false,
    urlPatterns: [
      'https://chatgpt.com/*',
      'https://*.chatgpt.com/*',
      'https://chat.openai.com/*',
      'https://claude.ai/*',
      'https://*.claude.ai/*',
      'https://gemini.google.com/*',
      'https://notebooklm.google.com/*',
      'https://notebooklm.google/*',
      'https://*.notebooklm.google/*',
      'https://notebook.google.com/*',
      'https://*.notebook.google.com/*',
      'https://www.perplexity.ai/*',
      'https://chat.deepseek.com/*',
      'https://aistudio.google.com/*',
    ],
    internalPages: ['picker.html'],
  };

  const BACKOFF_MS = [5000, 15000, 30000];
  const FETCH_TIMEOUT_MS = 35000;
  const STALL_THRESHOLD_MS = 45000;
  const STATE_KEY = '__devWatcherState';
  let _rev = 0;
  let _head = '';
  let _serverId = '';
  let _stateLoaded = false;
  let _failCount = 0;
  let _running = false;
  let _keepAliveTimer = null;
  let _activeAbort = null;
  let _lastPollActivityTs = 0;

  async function _loadWatcherState() {
    if (_stateLoaded || !chrome.storage?.local) return;
    _stateLoaded = true;
    try {
      const res = await chrome.storage.local.get(STATE_KEY);
      const st = res?.[STATE_KEY];
      if (st && typeof st === 'object') {
        if (typeof st.rev === 'number' && st.rev > 0) _rev = st.rev;
        if (typeof st.head === 'string') _head = st.head;
        if (typeof st.serverId === 'string') _serverId = st.serverId;
      }
    } catch (_) {}
  }

  async function _saveWatcherState() {
    if (!chrome.storage?.local) return;
    try {
      await chrome.storage.local.set({
        [STATE_KEY]: { rev: _rev, head: _head, serverId: _serverId },
      });
    } catch (_) {}
  }

  function _startKeepAlive() {
    if (_keepAliveTimer) return;
    _keepAliveTimer = setInterval(() => {
      try {
        chrome.runtime.getPlatformInfo?.(() => {});
      } catch (_) {}
    }, 20000);
  }

  function _stopKeepAlive() {
    if (!_keepAliveTimer) return;
    clearInterval(_keepAliveTimer);
    _keepAliveTimer = null;
  }

  async function _getTargetTabs(includeExternal) {
    const byId = new Map();
    try {
      if (includeExternal) {
        if (CONFIG.activeTabOnly) {
          const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          if (active?.id && /^https?:\/\//i.test(active.url || '')) {
            byId.set(active.id, { id: active.id, url: active.url || '' });
          }
        } else if (CONFIG.urlPatterns.length > 0) {
          const tabs = await chrome.tabs.query({ url: CONFIG.urlPatterns });
          for (const t of tabs) if (t.id) byId.set(t.id, { id: t.id, url: t.url || '' });
        }
      }
      for (const page of CONFIG.internalPages || []) {
        const pageUrl = chrome.runtime.getURL(page);
        const tabs = await chrome.tabs.query({ url: pageUrl });
        for (const t of tabs) if (t.id) byId.set(t.id, { id: t.id, url: t.url || '' });
      }
    } catch (_) {}
    return Array.from(byId.values());
  }

  async function _processPendingTabReload() {
    if (!chrome.storage?.local) return;
    try {
      const { __devPendingTabReload, __devReloadTs } = await chrome.storage.local.get([
        '__devPendingTabReload',
        '__devReloadTs',
      ]);
      if (!Array.isArray(__devPendingTabReload) || __devPendingTabReload.length === 0) return;
      await chrome.storage.local.remove(['__devPendingTabReload', '__devReloadTs']);
      for (const entry of __devPendingTabReload) {
        try {
          if (typeof entry === 'number') {
            if (__devReloadTs && Date.now() - __devReloadTs > 30000) continue;
            await chrome.tabs.reload(entry);
          } else if (entry && typeof entry.id === 'number') {
            const tab = await chrome.tabs.get(entry.id);
            if (tab && (!entry.url || tab.url === entry.url)) {
              await chrome.tabs.reload(entry.id);
            }
          }
        } catch (_) {}
      }
    } catch (_) {}
  }

  async function _hotSwapCss(changedFiles) {
    if (!chrome.scripting?.removeCSS || !chrome.scripting?.insertCSS) return false;
    const cssFiles = (changedFiles || []).filter((f) => f.toLowerCase().endsWith('.css'));
    if (cssFiles.length === 0) return false;
    const tabs = await _getTargetTabs(true);
    for (const tab of tabs) {
      const tabId = tab.id;
      for (const file of cssFiles) {
        try {
          await chrome.scripting.removeCSS({ target: { tabId }, files: [file] });
        } catch (_) {}
        try {
          await chrome.scripting.insertCSS({ target: { tabId }, files: [file] });
        } catch (_) {}
      }
    }
    return true;
  }

  async function _triggerReload(scope, changedFiles) {
    if (scope === 'css') {
      const swapped = await _hotSwapCss(changedFiles);
      if (swapped) return;
    }

    const includeExternal = scope !== 'extension-ui' && CONFIG.autoReloadTab;
    if (chrome.storage?.local && (includeExternal || (CONFIG.internalPages || []).length > 0)) {
      const tabs = await _getTargetTabs(includeExternal);
      if (tabs.length > 0) {
        try {
          await chrome.storage.local.set({
            __devPendingTabReload: tabs,
            __devReloadTs: Date.now(),
          });
        } catch (_) {}
      }
    }

    setTimeout(() => {
      try {
        chrome.runtime.reload();
      } catch (_) {}
    }, 60);
  }

  async function _pollLoop() {
    if (_running) return;
    _running = true;
    try {
      await _loadWatcherState();
      while (_running) {
        let fetchTimer = null;
        try {
          _lastPollActivityTs = Date.now();
          const controller = new AbortController();
          _activeAbort = controller;
          fetchTimer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
          const url = `${CONFIG.watchUrl}?ext=${encodeURIComponent(CONFIG.ext)}&rev=${_rev}&head=${encodeURIComponent(_head)}&serverId=${encodeURIComponent(_serverId)}`;
          const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
          clearTimeout(fetchTimer);
          fetchTimer = null;
          _activeAbort = null;
          _lastPollActivityTs = Date.now();
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          _failCount = 0;
          _startKeepAlive();

          if (data.initial) {
            _rev = data.rev || 1;
            _head = data.head || '';
            _serverId = data.serverId || '';
            await _saveWatcherState();
            continue;
          }
          if (data.changed) {
            _rev = data.rev || _rev + 1;
            _head = data.head || _head;
            _serverId = data.serverId || _serverId;
            await _saveWatcherState();
            await _triggerReload(data.reloadScope || 'full', data.changedFiles || []);
            if (data.reloadScope !== 'css') break;
          }
        } catch (_) {
          if (fetchTimer) clearTimeout(fetchTimer);
          _activeAbort = null;
          _stopKeepAlive();
          const delay = BACKOFF_MS[Math.min(_failCount, BACKOFF_MS.length - 1)];
          _failCount += 1;
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    } finally {
      _activeAbort = null;
      _stopKeepAlive();
      _running = false;
    }
  }

  if (chrome.alarms) {
    try {
      chrome.alarms.create('__devWatcherTick', { periodInMinutes: 0.5 });
      chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm?.name === '__devWatcherTick') {
          if (_running && _activeAbort && Date.now() - _lastPollActivityTs > STALL_THRESHOLD_MS) {
            try { _activeAbort.abort(); } catch (_) {}
          }
          _pollLoop();
        }
      });
    } catch (_) {}
  }

  chrome.runtime.onInstalled?.addListener(_processPendingTabReload);
  chrome.runtime.onStartup?.addListener(_processPendingTabReload);
  _processPendingTabReload();
  _pollLoop();
})();
