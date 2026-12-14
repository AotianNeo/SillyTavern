/**
 * VoidWaifu Web UI Entrypoint.
 * Parallel sub-100ms bootstrap, crisp top navigation, Cmd/Ctrl+K quick character filter,
 * and live 17-language SillyTavern-compatible i18n switching with zero page reloads.
 * Pure DOM construction only, zero external CDN calls, zero browser storage for secrets.
 */

import * as api from './api.js';
import { store, el, onState, emitState, showToast } from './state.js';
import {
  initI18n,
  setLanguage,
  getLanguage,
  getLanguages,
  normalizeLanguage,
  onLanguageChange,
  t,
} from './i18n.js';
import { createChatView } from './views/chat.js';
import { createRoomsView } from './views/rooms.js';
import { createCharactersView } from './views/characters.js';
import { createWorldInfoView } from './views/worldinfo.js';
import { createPresetsView, normalizeSecretsList, normalizeEngineStatus } from './views/presets.js';
import { createSyncView } from './views/sync.js';
import { createPocketAgentView } from './views/pocketagent.js';

function getNavItems() {
  return [
    { id: 'chat', label: t('Chat') },
    { id: 'rooms', label: t('Arena') },
    { id: 'characters', label: t('Characters') },
    { id: 'worldinfo', label: t('World Info') },
    { id: 'presets', label: t('Engines') },
    { id: 'sync', label: t('Cloud Sync') },
    { id: 'pocketagent', label: t('PocketAgent') },
  ];
}

function unwrapArray(res, ...keys) {
  if (Array.isArray(res)) return res;
  if (res && typeof res === 'object') {
    for (const k of keys) {
      if (Array.isArray(res[k])) return res[k];
    }
  }
  return [];
}

async function boot() {
  const appRoot = document.getElementById('app');
  if (!appRoot) return;

  // Auto-detect browser language & load active locale BEFORE first view mount
  await initI18n();

  let activeViewController = null;

  // ============================================================
  // Top Bar Shell
  // ============================================================
  const mobileMenuBtn = el('button', {
    type: 'button',
    className: 'vw-mobile-menu-btn',
    'aria-label': t('Toggle navigation drawer'),
    textContent: '☰',
    onClick: () => {
      if (store.view !== 'chat') {
        store.view = 'chat';
        emitState('view');
      }
      store.mobileDrawerOpen = !store.mobileDrawerOpen;
      emitState('drawer');
    },
  });

  const versionBadge = el('span', { className: 'vw-brand-version', textContent: 'v0' });

  const brand = el(
    'div',
    { className: 'vw-brand' },
    el('img', { className: 'vw-brand-logo', src: '/assets/logo.svg', alt: 'VoidWaifu' }),
    el('span', { textContent: 'VoidWaifu' }),
    versionBadge,
  );

  const navButtons = new Map();
  const nav = el('nav', { className: 'vw-nav', 'aria-label': t('Primary views') });
  for (const item of getNavItems()) {
    const btn = el('button', {
      type: 'button',
      className: item.id === store.view ? 'vw-nav-btn is-active' : 'vw-nav-btn',
      dataset: { view: item.id },
      textContent: item.label,
      onClick: () => {
        if (store.view !== item.id) {
          store.view = item.id;
          store.mobileDrawerOpen = false;
          emitState('drawer');
          emitState('view');
        }
      },
    });
    navButtons.set(item.id, btn);
    nav.appendChild(btn);
  }

  const statusDot = el('span', { className: 'vw-status-dot' });
  const statusLabel = el('span', { className: 'vw-status-text-hide-sm', textContent: t('connecting') });
  const statusPill = el(
    'div',
    { className: 'vw-status-pill', title: t('Backend health status') },
    statusDot,
    statusLabel,
  );

  const langSelect = el('select', {
    className: 'vw-select vw-lang-select',
    'aria-label': t('Language'),
    title: t('Language'),
  });
  for (const entry of getLanguages()) {
    const opt = el('option', { value: entry.lang, textContent: entry.display });
    if (entry.lang === getLanguage()) {
      opt.selected = true;
    }
    langSelect.appendChild(opt);
  }
  langSelect.addEventListener('change', () => {
    const nextLang = langSelect.value;
    if (store.settings && typeof store.settings === 'object') {
      store.settings.language = nextLang;
    }
    setLanguage(nextLang, true);
  });

  let currentTheme = document.documentElement.dataset.theme === 'obsidian' ? 'obsidian' : 'light';
  const themeBtn = el('button', {
    type: 'button',
    className: 'vw-btn vw-btn-sm vw-mono',
    title: t('Toggle Light / Dark theme'),
    textContent: currentTheme === 'light' ? `☾ ${t('Dark')}` : `☀ ${t('Light')}`,
    onClick: () => {
      applyTheme(currentTheme === 'light' ? 'obsidian' : 'light', true);
    },
  });

  function applyTheme(theme, persist) {
    currentTheme = theme === 'obsidian' ? 'obsidian' : 'light';
    document.documentElement.dataset.theme = currentTheme;
    themeBtn.textContent = currentTheme === 'light' ? `☾ ${t('Dark')}` : `☀ ${t('Light')}`;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', currentTheme === 'light' ? '#F4F5F8' : '#09090D');
    }
    if (persist) {
      api.patchSettings({ voidwaifu_theme: currentTheme }).catch(() => {});
    }
  }

  const quickJumpBtn = el('button', {
    type: 'button',
    className: 'vw-btn vw-btn-sm vw-mono',
    title: t('Quick character filter (Cmd/Ctrl+K)'),
    textContent: '⌘K',
    onClick: () => focusQuickFilter(),
  });

  const topbar = el(
    'header',
    { className: 'vw-topbar' },
    el('div', { className: 'vw-topbar-left' }, mobileMenuBtn, brand),
    nav,
    el('div', { className: 'vw-topbar-right' }, langSelect, themeBtn, quickJumpBtn, statusPill),
  );

  const workspace = el('div', { className: 'vw-workspace' });

  appRoot.replaceChildren(topbar, workspace);

  // ============================================================
  // View Mounting & Live i18n Re-Labeling
  // ============================================================
  function mountView(viewId) {
    for (const [id, btn] of navButtons.entries()) {
      btn.classList.toggle('is-active', id === viewId);
    }

    if (activeViewController && typeof activeViewController.destroy === 'function') {
      activeViewController.destroy();
      activeViewController = null;
    }

    if (viewId === 'rooms') {
      activeViewController = createRoomsView();
    } else if (viewId === 'characters') {
      activeViewController = createCharactersView();
    } else if (viewId === 'worldinfo') {
      activeViewController = createWorldInfoView();
    } else if (viewId === 'presets') {
      activeViewController = createPresetsView();
    } else if (viewId === 'sync') {
      activeViewController = createSyncView();
    } else if (viewId === 'pocketagent') {
      activeViewController = createPocketAgentView();
    } else {
      activeViewController = createChatView();
    }

    workspace.replaceChildren(activeViewController.root);
  }

  function updateHealthBadge() {
    statusDot.className = 'vw-status-dot';
    if (store.streaming || store.roomStreaming) {
      statusDot.classList.add('busy');
      statusLabel.textContent = t('streaming');
    } else if (store.health.ok) {
      statusDot.classList.add('ok');
      statusLabel.textContent = t('online');
    } else if (store.health.status === 'connecting') {
      statusLabel.textContent = t('connecting');
    } else {
      statusDot.classList.add('err');
      statusLabel.textContent = !store.health.status || store.health.status === 'offline'
        ? t('offline')
        : store.health.status;
    }
    if (store.health.version) {
      versionBadge.textContent = store.health.version;
    }
  }

  function updateTopbarLabels() {
    mobileMenuBtn.setAttribute('aria-label', t('Toggle navigation drawer'));
    nav.setAttribute('aria-label', t('Primary views'));
    for (const item of getNavItems()) {
      const btn = navButtons.get(item.id);
      if (btn) btn.textContent = item.label;
    }
    statusPill.title = t('Backend health status');
    themeBtn.title = t('Toggle Light / Dark theme');
    themeBtn.textContent = currentTheme === 'light' ? `☾ ${t('Dark')}` : `☀ ${t('Light')}`;
    quickJumpBtn.title = t('Quick character filter (Cmd/Ctrl+K)');
    langSelect.setAttribute('aria-label', t('Language'));
    langSelect.title = t('Language');
    langSelect.value = getLanguage();
    updateHealthBadge();
  }

  function focusQuickFilter() {
    if (store.view !== 'chat') {
      store.view = 'chat';
      emitState('view');
    }
    requestAnimationFrame(() => {
      if (activeViewController && typeof activeViewController.focusCharacterFilter === 'function') {
        activeViewController.focusCharacterFilter();
      }
    });
  }

  // Global keyboard shortcuts (Cmd/Ctrl+K)
  document.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      focusQuickFilter();
    }
  });

  onState('view', () => mountView(store.view));
  onState('streaming', updateHealthBadge);
  onState('health', updateHealthBadge);
  onLanguageChange(() => {
    updateTopbarLabels();
    mountView(store.view);
  });

  // Mount initial view immediately so first paint happens in <16ms
  mountView(store.view);

  // Parallel bootstrap of all backend resources
  Promise.allSettled([
    api.getHealth(),
    api.getVersion(),
    api.getSettings(),
    api.getSecrets(),
    api.listCharacters(),
    api.listWorlds(),
    api.listPresets(),
    api.getEngineStatus(),
  ]).then(([healthR, versionR, settingsR, secretsR, charsR, worldsR, presetsR, enginesR]) => {
    if (healthR.status === 'fulfilled') {
      store.health.ok = true;
      store.health.status = healthR.value?.status || 'ok';
    } else {
      store.health.ok = false;
      store.health.status = 'offline';
      showToast(t('Backend unreachable — check VoidWaifu server'), 'error');
    }

    if (versionR.status === 'fulfilled' && versionR.value) {
      store.health.version = versionR.value.version || versionR.value.tag || '';
    }
    emitState('health');

    if (settingsR.status === 'fulfilled' && settingsR.value && typeof settingsR.value === 'object') {
      store.settings = settingsR.value;
      if (settingsR.value.voidwaifu_theme === 'obsidian' || settingsR.value.voidwaifu_theme === 'light') {
        applyTheme(settingsR.value.voidwaifu_theme, false);
      }
      if (settingsR.value.language && typeof settingsR.value.language === 'string') {
        const savedLang = normalizeLanguage(settingsR.value.language);
        if (savedLang && savedLang !== getLanguage()) {
          setLanguage(savedLang, false);
        }
      }
      emitState('settings');
    }

    if (secretsR.status === 'fulfilled') {
      store.secrets = normalizeSecretsList(secretsR.value);
      emitState('secrets');
    }

    if (worldsR.status === 'fulfilled') {
      const rawW = unwrapArray(worldsR.value, 'worlds', 'books', 'items');
      store.worlds = rawW.map((w) => (typeof w === 'string' ? w : (w.name || w.file || ''))).filter(Boolean);
      emitState('worlds');
    }

    if (presetsR.status === 'fulfilled') {
      const rawP = unwrapArray(presetsR.value, 'presets', 'items');
      store.presets = rawP.map((p) => (typeof p === 'string' ? p : (p.name || ''))).filter(Boolean);
      emitState('presets');
    }

    if (enginesR.status === 'fulfilled' && enginesR.value) {
      store.engines = normalizeEngineStatus(enginesR.value);
      emitState('engines');
    }

    if (charsR.status === 'fulfilled') {
      store.characters = unwrapArray(charsR.value, 'characters', 'items');
      emitState('characters');
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
