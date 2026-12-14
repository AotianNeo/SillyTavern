/**
 * VoidWaifu Web UI Entrypoint.
 * Parallel sub-100ms bootstrap, crisp top navigation, Cmd/Ctrl+K quick character filter.
 * Pure DOM construction only, zero external CDN calls, zero browser storage for secrets.
 */

import * as api from './api.js';
import { store, el, onState, emitState, showToast } from './state.js';
import { createChatView } from './views/chat.js';
import { createRoomsView } from './views/rooms.js';
import { createCharactersView } from './views/characters.js';
import { createWorldInfoView } from './views/worldinfo.js';
import { createPresetsView, normalizeSecretsList, normalizeEngineStatus } from './views/presets.js';
import { createSyncView } from './views/sync.js';
import { createPocketAgentView } from './views/pocketagent.js';

const NAV_ITEMS = [
  { id: 'chat', label: 'Chat' },
  { id: 'rooms', label: 'Arena' },
  { id: 'characters', label: 'Characters' },
  { id: 'worldinfo', label: 'World Info' },
  { id: 'presets', label: 'Engines' },
  { id: 'sync', label: 'Cloud Sync' },
  { id: 'pocketagent', label: 'PocketAgent' },
];

function unwrapArray(res, ...keys) {
  if (Array.isArray(res)) return res;
  if (res && typeof res === 'object') {
    for (const k of keys) {
      if (Array.isArray(res[k])) return res[k];
    }
  }
  return [];
}

function boot() {
  const appRoot = document.getElementById('app');
  if (!appRoot) return;

  let activeViewController = null;

  // ============================================================
  // Top Bar Shell
  // ============================================================
  const mobileMenuBtn = el('button', {
    type: 'button',
    className: 'vw-mobile-menu-btn',
    'aria-label': 'Toggle navigation drawer',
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
  const nav = el('nav', { className: 'vw-nav', 'aria-label': 'Primary views' });
  for (const item of NAV_ITEMS) {
    const btn = el('button', {
      type: 'button',
      className: item.id === store.view ? 'vw-nav-btn is-active' : 'vw-nav-btn',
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
  const statusLabel = el('span', { className: 'vw-status-text-hide-sm', textContent: 'connecting' });
  const statusPill = el('div', { className: 'vw-status-pill', title: 'Backend health status' }, statusDot, statusLabel);

  let currentTheme = document.documentElement.dataset.theme === 'obsidian' ? 'obsidian' : 'light';
  const themeBtn = el('button', {
    type: 'button',
    className: 'vw-btn vw-btn-sm vw-mono',
    title: 'Toggle Light / Dark theme',
    textContent: currentTheme === 'light' ? '☾ Dark' : '☀ Light',
    onClick: () => {
      applyTheme(currentTheme === 'light' ? 'obsidian' : 'light', true);
    },
  });

  function applyTheme(theme, persist) {
    currentTheme = theme === 'obsidian' ? 'obsidian' : 'light';
    document.documentElement.dataset.theme = currentTheme;
    themeBtn.textContent = currentTheme === 'light' ? '☾ Dark' : '☀ Light';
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
    title: 'Quick character filter (Cmd/Ctrl+K)',
    textContent: '⌘K',
    onClick: () => focusQuickFilter(),
  });

  const topbar = el(
    'header',
    { className: 'vw-topbar' },
    el('div', { className: 'vw-topbar-left' }, mobileMenuBtn, brand),
    nav,
    el('div', { className: 'vw-topbar-right' }, themeBtn, quickJumpBtn, statusPill),
  );

  const workspace = el('div', { className: 'vw-workspace' });

  appRoot.replaceChildren(topbar, workspace);

  // ============================================================
  // View Mounting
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
      statusLabel.textContent = 'streaming';
    } else if (store.health.ok) {
      statusDot.classList.add('ok');
      statusLabel.textContent = 'online';
    } else {
      statusDot.classList.add('err');
      statusLabel.textContent = store.health.status || 'offline';
    }
    if (store.health.version) {
      versionBadge.textContent = store.health.version;
    }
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
      showToast('Backend unreachable — check VoidWaifu server', 'error');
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
