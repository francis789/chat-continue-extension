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
  let _rev = 0;
  let _failCount = 0;
  let _running = false;
  let _keepAliveTimer = null;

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
    const ids = new Set();
    try {
      if (includeExternal) {
        if (CONFIG.activeTabOnly) {
          const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          if (active?.id && /^https?:\/\//i.test(active.url || '')) {
            ids.add(active.id);
          }
        } else if (CONFIG.urlPatterns.length > 0) {
          const tabs = await chrome.tabs.query({ url: CONFIG.urlPatterns });
          for (const t of tabs) if (t.id) ids.add(t.id);
        }
      }
      for (const page of CONFIG.internalPages || []) {
        const pageUrl = chrome.runtime.getURL(page);
        const tabs = await chrome.tabs.query({ url: pageUrl });
        for (const t of tabs) if (t.id) ids.add(t.id);
      }
    } catch (_) {}
    return Array.from(ids);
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
      if (__devReloadTs && Date.now() - __devReloadTs > 30000) return;
      for (const tabId of __devPendingTabReload) {
        try {
          await chrome.tabs.reload(tabId);
        } catch (_) {}
      }
    } catch (_) {}
  }

  async function _hotSwapCss(changedFiles) {
    if (!chrome.scripting?.removeCSS || !chrome.scripting?.insertCSS) return false;
    const cssFiles = (changedFiles || []).filter((f) => f.toLowerCase().endsWith('.css'));
    if (cssFiles.length === 0) return false;
    const tabIds = await _getTargetTabs(true);
    for (const tabId of tabIds) {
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
      const tabIds = await _getTargetTabs(includeExternal);
      if (tabIds.length > 0) {
        try {
          await chrome.storage.local.set({
            __devPendingTabReload: tabIds,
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
      while (_running) {
        try {
          const url = `${CONFIG.watchUrl}?ext=${encodeURIComponent(CONFIG.ext)}&rev=${_rev}`;
          const res = await fetch(url, { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          _failCount = 0;
          _startKeepAlive();

          if (data.initial) {
            _rev = data.rev || 1;
            continue;
          }
          if (data.changed) {
            _rev = data.rev || _rev + 1;
            await _triggerReload(data.reloadScope || 'full', data.changedFiles || []);
            if (data.reloadScope !== 'css') break;
          }
        } catch (_) {
          _stopKeepAlive();
          const delay = BACKOFF_MS[Math.min(_failCount, BACKOFF_MS.length - 1)];
          _failCount += 1;
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    } finally {
      _stopKeepAlive();
      _running = false;
    }
  }

  if (chrome.alarms) {
    try {
      chrome.alarms.create('__devWatcherTick', { periodInMinutes: 0.5 });
      chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm?.name === '__devWatcherTick') {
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
