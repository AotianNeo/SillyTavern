/**
 * VoidWaifu AI Control Agent Drawer (/api/v1/agent/spec, /api/v1/agent/run).
 * Dockable right-side control window enabling natural-language execution against
 * VoidWaifu REST APIs and live UI actions with real-time DOM refresh badges.
 * Pure DOM node construction only; works cleanly in both Light and Obsidian themes.
 */

import * as api from '../api.js';
import { store, el, onState, emitState, openModal, showToast } from '../state.js';
import { t, onLanguageChange } from '../i18n.js';
import { renderMarkdown, extractInlineThink } from '../markdown.js';

const PROVIDERS = Object.freeze([
  { id: 'codex', label: 'Codex CLI' },
  { id: 'claude', label: 'Claude CLI' },
  { id: 'grok', label: 'Grok CLI' },
  { id: 'agy', label: 'Agy CLI' },
]);

const MAX_HISTORY_TURNS = 20;
const MAX_JSON_PREVIEW_CHARS = 16000;

function getQuickStartChips() {
  return [
    t('Create a cyberpunk hacker character + World Info lorebook and open chat'),
    t('Create a 3-agent debate room (Codex + Claude + Grok)'),
    t('Inspect my active characters and World Info books'),
    t('Switch UI theme and summarize current engine status'),
  ];
}

function unwrapEventData(ev) {
  if (ev && typeof ev.data === 'object' && ev.data !== null) {
    return ev.data;
  }
  return ev && typeof ev === 'object' ? ev : {};
}

function formatJsonPreview(value) {
  if (value === undefined || value === null) return '';
  let text = '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '';
    try {
      text = JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      text = value;
    }
  } else {
    try {
      text = JSON.stringify(value, null, 2);
    } catch {
      text = String(value);
    }
  }
  if (text.length > MAX_JSON_PREVIEW_CHARS) {
    return `${text.slice(0, MAX_JSON_PREVIEW_CHARS)}\n...`;
  }
  return text;
}

function detectDefaultProvider() {
  const detected = store.engines?.detected || {};
  for (const item of PROVIDERS) {
    if (detected[item.id]) {
      return item.id;
    }
  }
  return 'codex';
}

function formatProviderName(id) {
  const hit = PROVIDERS.find((p) => p.id === id);
  return hit ? hit.label : String(id || 'codex');
}

function buildReasoningBlock(reasoningText, streaming) {
  const details = document.createElement('details');
  details.className = 'vw-reasoning';
  if (streaming) {
    details.open = true;
  }

  const summary = document.createElement('summary');
  summary.textContent = streaming ? `◈ ${t('Thinking...')}` : `◈ ${t('Reasoning')}`;
  details.appendChild(summary);

  const body = document.createElement('div');
  body.className = 'vw-reasoning-body vw-md';
  body.appendChild(renderMarkdown(reasoningText));
  details.appendChild(body);

  return details;
}

function buildActionCardNode(action) {
  const isRunning = action.status === 'running';
  const isError = action.status === 'error';
  const card = el('div', {
    className: `vw-agent-action-card${isRunning ? ' is-running' : isError ? ' is-error' : ' is-ok'}`,
    dataset: { actionId: String(action.id || '') },
  });

  // Status badge
  const statusBadge = el('span', {
    className: isRunning
      ? 'vw-agent-status-badge is-running'
      : isError
        ? 'vw-agent-status-badge is-error'
        : 'vw-agent-status-badge is-ok',
  });
  if (isRunning) {
    statusBadge.appendChild(el('span', { className: 'vw-agent-spinner', 'aria-hidden': 'true' }));
    statusBadge.appendChild(document.createTextNode(t('Running')));
  } else if (isError) {
    const codePrefix = action.statusCode ? `${action.statusCode} ` : '';
    statusBadge.textContent = `${codePrefix}${t('ERR')}`;
  } else {
    const codePrefix = action.statusCode ? `${action.statusCode} ` : '';
    statusBadge.textContent = `${codePrefix}${t('OK')}`;
  }

  const isUIAction = action.kind === 'ui_action' || (!action.path && Boolean(action.ui_action));
  const methodLabel = isUIAction
    ? 'UI'
    : String(action.method || 'POST').toUpperCase();
  const methodClass = methodLabel === 'GET'
    ? 'vw-agent-method-badge is-get'
    : methodLabel === 'UI'
      ? 'vw-agent-method-badge is-ui'
      : 'vw-agent-method-badge is-post';
  const targetText = isUIAction
    ? String(action.ui_action || '')
    : String(action.path || action.ui_action || '');

  const headLeft = el(
    'div',
    { className: 'vw-agent-action-head-main' },
    statusBadge,
    el('span', { className: methodClass, textContent: methodLabel }),
    el('span', { className: 'vw-agent-action-path vw-mono', textContent: targetText, title: targetText }),
  );

  const durationText = !isRunning && typeof action.durationMs === 'number' && action.durationMs >= 0
    ? `${Math.round(action.durationMs)}ms`
    : '';
  const head = el(
    'div',
    { className: 'vw-agent-action-head' },
    headLeft,
    durationText ? el('span', { className: 'vw-agent-action-dur vw-mono', textContent: durationText }) : null,
  );
  card.appendChild(head);

  if (action.description) {
    card.appendChild(el('div', { className: 'vw-agent-action-desc', textContent: String(action.description) }));
  }

  if (action.error) {
    card.appendChild(el('div', { className: 'vw-agent-action-err', textContent: String(action.error) }));
  }

  const reqPayload = action.requestBody !== undefined ? action.requestBody : action.params;
  const reqText = formatJsonPreview(reqPayload);
  const resText = formatJsonPreview(action.response);

  if (reqText || resText) {
    const details = el('details', { className: 'vw-agent-action-details' });
    details.appendChild(el('summary', { textContent: t('Inspect Request / Response') }));
    const body = el('div', { className: 'vw-agent-action-payloads' });
    if (reqText) {
      body.appendChild(
        el(
          'div',
          { className: 'vw-agent-payload-block' },
          el('div', { className: 'vw-agent-payload-label', textContent: t('Request') }),
          el('pre', { className: 'vw-agent-payload-pre vw-mono', textContent: reqText }),
        ),
      );
    }
    if (resText) {
      body.appendChild(
        el(
          'div',
          { className: 'vw-agent-payload-block' },
          el('div', { className: 'vw-agent-payload-label', textContent: t('Response') }),
          el('pre', { className: 'vw-agent-payload-pre vw-mono', textContent: resText }),
        ),
      );
    }
    details.appendChild(body);
    card.appendChild(details);
  }

  return card;
}

function buildRefreshBadgeNode(refreshItem) {
  const parts = [];
  const tip = refreshItem.sourcePath ? String(refreshItem.sourcePath) : '';
  if (Array.isArray(refreshItem.resources) && refreshItem.resources.length > 0) {
    parts.push(
      el('span', {
        className: 'vw-agent-refresh-badge is-resource',
        title: tip || undefined,
        textContent: `↻ ${t('UI Updated: ${list}', { list: refreshItem.resources.join(', ') })}`,
      }),
    );
  }
  if (refreshItem.uiAction) {
    parts.push(
      el('span', {
        className: 'vw-agent-refresh-badge is-ui-action',
        title: tip || undefined,
        textContent: `→ ${t('UI Action: ${action}', { action: refreshItem.uiAction })}`,
      }),
    );
  }
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  return el('div', { className: 'vw-agent-refresh-group' }, ...parts);
}

/**
 * Creates the dockable AI Control Agent Drawer.
 * @param {{
 *   getUIContext?: () => Record<string, any>,
 *   onRefreshResources?: (resources: string[]) => void,
 *   onUIAction?: (action: string, params?: Record<string, any>) => void,
 *   onClose?: () => void,
 * }} [opts]
 */
export function createAgentDrawer(opts = {}) {
  let selectedProvider = detectDefaultProvider();
  let userPickedProvider = false;
  let activeAbortController = null;
  let activeCardRefs = null; // { entry, node, metaEl, reasoningSlot, actionsEl, refreshesEl, replyEl, errorEl, rafId }

  /** @type {Array<Record<string, any>>} */
  const timelineItems = [];

  // ============================================================
  // Root Shell
  // ============================================================
  const root = el('aside', {
    className: store.agentDrawerOpen ? 'vw-agent-drawer is-open' : 'vw-agent-drawer',
    dataset: { testid: 'agent-drawer' },
    'aria-label': t('AI Control Agent'),
  });

  // Header
  const titleTextEl = el('span', { className: 'vw-agent-title-text', textContent: `✦ ${t('AI Control Agent')}` });
  const statusDotEl = el('span', { className: 'vw-status-dot ok' });
  const statusTextEl = el('span', { textContent: t('Idle') });
  const statusPillEl = el('span', { className: 'vw-agent-status-pill' }, statusDotEl, statusTextEl);

  const apiDocsBtn = el('button', {
    type: 'button',
    className: 'vw-btn vw-btn-xs vw-btn-cyan',
    dataset: { testid: 'agent-api-docs-btn' },
    textContent: t('API Docs'),
    onClick: () => openApiSpecModal(),
  });

  const clearBtn = el('button', {
    type: 'button',
    className: 'vw-btn vw-btn-xs',
    dataset: { testid: 'agent-clear-btn' },
    textContent: t('Clear'),
    onClick: () => handleClear(),
  });

  const closeBtn = el('button', {
    type: 'button',
    className: 'vw-btn vw-btn-xs vw-btn-ghost',
    dataset: { testid: 'agent-close-btn' },
    textContent: '×',
    title: t('Close'),
    'aria-label': t('Close'),
    onClick: () => {
      if (typeof opts.onClose === 'function') {
        opts.onClose();
      } else {
        setOpen(false);
      }
    },
  });

  const headerTopRow = el(
    'div',
    { className: 'vw-agent-header-top' },
    el('div', { className: 'vw-agent-title-group' }, titleTextEl, statusPillEl),
    el('div', { className: 'vw-agent-header-ops' }, apiDocsBtn, clearBtn, closeBtn),
  );

  // Engine selector bar
  const engineLabelEl = el('span', { className: 'vw-agent-engine-label', textContent: t('CLI Engine') });
  const providerSelect = el('select', {
    className: 'vw-select vw-agent-provider-select',
    dataset: { testid: 'agent-provider-select' },
    'aria-label': t('CLI Engine'),
  });
  providerSelect.addEventListener('change', () => {
    selectedProvider = providerSelect.value || 'codex';
    userPickedProvider = true;
    updateProviderStatusBadge();
  });

  const providerBadgeEl = el('span', { className: 'vw-pill' });

  const headerControlsRow = el(
    'div',
    { className: 'vw-agent-header-controls' },
    el('div', { className: 'vw-agent-engine-wrap' }, engineLabelEl, providerSelect),
    providerBadgeEl,
  );

  const header = el('div', { className: 'vw-agent-header' }, headerTopRow, headerControlsRow);

  // Timeline
  const timelineEl = el('div', {
    className: 'vw-agent-timeline',
    dataset: { testid: 'agent-timeline' },
    role: 'log',
    'aria-live': 'polite',
  });

  // Composer
  const inputEl = el('textarea', {
    className: 'vw-agent-input',
    dataset: { testid: 'agent-input' },
    rows: 2,
    placeholder: t('Describe any action in natural language...'),
  });

  const sendBtn = el('button', {
    type: 'button',
    className: 'vw-btn vw-btn-primary vw-agent-send-btn',
    dataset: { testid: 'agent-send-btn' },
    textContent: t('Send'),
    onClick: () => {
      if (store.agentBusy) {
        stopActiveRun();
      } else {
        submitPrompt(inputEl.value);
      }
    },
  });

  const composerHintEl = el('div', {
    className: 'vw-agent-composer-hint',
    textContent: t('Enter to send · Shift+Enter newline · Cmd/Ctrl+J toggle'),
  });

  const composerBox = el('div', { className: 'vw-agent-composer-box' }, inputEl, sendBtn);
  const composer = el('div', { className: 'vw-agent-composer' }, composerBox, composerHintEl);

  inputEl.addEventListener('input', autoResizeInput);
  inputEl.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      if (!store.agentBusy) {
        submitPrompt(inputEl.value);
      }
    }
  });

  root.replaceChildren(header, timelineEl, composer);

  // ============================================================
  // UI Helper Functions
  // ============================================================
  function autoResizeInput() {
    inputEl.style.height = 'auto';
    const nextHeight = Math.min(160, Math.max(44, inputEl.scrollHeight));
    inputEl.style.height = `${nextHeight}px`;
  }

  function isNearBottom() {
    return timelineEl.scrollHeight - timelineEl.scrollTop - timelineEl.clientHeight < 96;
  }

  function scrollToBottom() {
    timelineEl.scrollTop = timelineEl.scrollHeight;
  }

  function renderProviderSelect() {
    if (!userPickedProvider) {
      selectedProvider = detectDefaultProvider();
    }
    const detected = store.engines?.detected || {};
    const frag = document.createDocumentFragment();
    for (const item of PROVIDERS) {
      const opt = el('option', { value: item.id, textContent: item.label });
      if (item.id === selectedProvider) {
        opt.selected = true;
      }
      if (store.engines?.loaded && detected[item.id]) {
        opt.textContent = `${item.label} ●`;
      }
      frag.appendChild(opt);
    }
    providerSelect.replaceChildren(frag);
    providerSelect.value = selectedProvider;
    updateProviderStatusBadge();
  }

  function updateProviderStatusBadge() {
    const loaded = Boolean(store.engines?.loaded);
    const online = Boolean(store.engines?.detected?.[selectedProvider]);
    if (!loaded) {
      providerBadgeEl.className = 'vw-pill';
      providerBadgeEl.textContent = t('Auto');
    } else if (online) {
      providerBadgeEl.className = 'vw-pill vw-pill-green';
      providerBadgeEl.textContent = t('CLI Ready');
    } else {
      providerBadgeEl.className = 'vw-pill vw-pill-warn';
      providerBadgeEl.textContent = t('CLI Offline');
    }
  }

  function updateBusyUI() {
    const busy = Boolean(store.agentBusy);
    statusDotEl.className = busy ? 'vw-status-dot busy' : 'vw-status-dot ok';
    statusTextEl.textContent = busy ? t('Executing...') : t('Idle');
    statusPillEl.classList.toggle('is-busy', busy);

    providerSelect.disabled = busy;
    sendBtn.className = busy
      ? 'vw-btn vw-btn-danger vw-agent-send-btn'
      : 'vw-btn vw-btn-primary vw-agent-send-btn';
    sendBtn.textContent = busy ? t('Stop') : t('Send');
  }

  function updateStaticLabels() {
    root.setAttribute('aria-label', t('AI Control Agent'));
    titleTextEl.textContent = `✦ ${t('AI Control Agent')}`;
    apiDocsBtn.textContent = t('API Docs');
    clearBtn.textContent = t('Clear');
    closeBtn.title = t('Close');
    closeBtn.setAttribute('aria-label', t('Close'));
    engineLabelEl.textContent = t('CLI Engine');
    providerSelect.setAttribute('aria-label', t('CLI Engine'));
    inputEl.placeholder = t('Describe any action in natural language...');
    composerHintEl.textContent = t('Enter to send · Shift+Enter newline · Cmd/Ctrl+J toggle');
    renderProviderSelect();
    updateBusyUI();
  }

  function buildAssistantMetaText(entry) {
    const parts = [];
    const via = entry.routedVia || formatProviderName(entry.provider || selectedProvider);
    if (via) parts.push(via);

    if (entry.streaming) {
      if (entry.step > 0) {
        parts.push(
          entry.maxSteps > 0
            ? t('Step ${step}/${max}', { step: entry.step, max: entry.maxSteps })
            : t('Step ${step}', { step: entry.step }),
        );
      }
    } else if (entry.stepsCount > 0 || entry.durationMs > 0) {
      const steps = entry.stepsCount || entry.step || 1;
      const ms = Math.round(entry.durationMs || 0);
      parts.push(
        steps === 1
          ? t('${steps} step · ${ms}ms', { steps, ms })
          : t('${steps} steps · ${ms}ms', { steps, ms }),
      );
    }
    return parts.join(' · ');
  }

  function populateAssistantContent(entry, reasoningSlot, replyEl, errorEl) {
    const inline = extractInlineThink(entry.content || '');
    const combinedReasoning = [entry.reasoning, inline.reasoning].filter(Boolean).join('\n\n').trim();

    if (combinedReasoning) {
      reasoningSlot.replaceChildren(buildReasoningBlock(combinedReasoning, entry.streaming || inline.thinkingOpen));
      reasoningSlot.hidden = false;
    } else {
      reasoningSlot.replaceChildren();
      reasoningSlot.hidden = true;
    }

    replyEl.replaceChildren();
    if (inline.body) {
      replyEl.appendChild(renderMarkdown(inline.body));
    }
    if (entry.streaming) {
      replyEl.appendChild(el('span', { className: 'vw-stream-cursor' }));
    }

    if (entry.error) {
      errorEl.textContent = String(entry.error);
      errorEl.hidden = false;
    } else {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  }

  function buildTimelineNode(entry) {
    if (entry.kind === 'user') {
      return el(
        'div',
        { className: 'vw-agent-msg is-user' },
        el(
          'div',
          { className: 'vw-agent-msg-head' },
          el('span', { className: 'vw-agent-msg-role', textContent: t('You') }),
        ),
        el('div', { className: 'vw-agent-msg-text', textContent: entry.text }),
      );
    }

    const metaEl = el('span', {
      className: 'vw-agent-msg-meta vw-mono',
      textContent: buildAssistantMetaText(entry),
    });

    const reasoningSlot = el('div', { className: 'vw-agent-reasoning-slot', hidden: true });
    const actionsEl = el('div', { className: 'vw-agent-actions-list' });
    const refreshesEl = el('div', { className: 'vw-agent-refreshes-list' });
    const replyEl = el('div', { className: 'vw-agent-msg-body vw-md' });
    const errorEl = el('div', { className: 'vw-agent-error-banner', hidden: true });

    for (const action of entry.actions || []) {
      actionsEl.appendChild(buildActionCardNode(action));
    }
    for (const refItem of entry.refreshes || []) {
      const badge = buildRefreshBadgeNode(refItem);
      if (badge) refreshesEl.appendChild(badge);
    }

    populateAssistantContent(entry, reasoningSlot, replyEl, errorEl);

    const card = el(
      'div',
      { className: entry.streaming ? 'vw-agent-msg is-assistant is-streaming' : 'vw-agent-msg is-assistant' },
      el(
        'div',
        { className: 'vw-agent-msg-head' },
        el('span', { className: 'vw-agent-msg-role', textContent: `✦ ${t('AI Control Agent')}` }),
        metaEl,
      ),
      reasoningSlot,
      actionsEl,
      refreshesEl,
      replyEl,
      errorEl,
    );

    return {
      node: card,
      metaEl,
      reasoningSlot,
      actionsEl,
      refreshesEl,
      replyEl,
      errorEl,
    };
  }

  function renderEmptyWelcome() {
    const chipsWrap = el('div', { className: 'vw-agent-chips' });
    for (const promptText of getQuickStartChips()) {
      chipsWrap.appendChild(
        el('button', {
          type: 'button',
          className: 'vw-agent-chip',
          textContent: promptText,
          onClick: () => {
            if (!store.agentBusy) {
              submitPrompt(promptText);
            }
          },
        }),
      );
    }

    const welcome = el(
      'div',
      { className: 'vw-agent-welcome' },
      el('div', { className: 'vw-agent-welcome-icon', 'aria-hidden': 'true', textContent: '✦' }),
      el('div', { className: 'vw-agent-welcome-title', textContent: t('Control VoidWaifu with natural language') }),
      el('div', {
        className: 'vw-agent-welcome-sub',
        textContent: t('Ask the Agent to create characters, build World Info lorebooks, launch multi-agent rooms, or navigate the UI live.'),
      }),
      chipsWrap,
    );

    timelineEl.replaceChildren(welcome);
  }

  function renderTimeline() {
    if (timelineItems.length === 0) {
      activeCardRefs = null;
      renderEmptyWelcome();
      return;
    }

    const frag = document.createDocumentFragment();
    let rebuiltActive = null;

    for (const item of timelineItems) {
      if (item.kind === 'user') {
        frag.appendChild(buildTimelineNode(item));
      } else {
        const built = buildTimelineNode(item);
        frag.appendChild(built.node);
        if (activeCardRefs && activeCardRefs.entry === item) {
          rebuiltActive = { ...built, entry: item, rafId: activeCardRefs.rafId || 0 };
        }
      }
    }

    timelineEl.replaceChildren(frag);
    if (rebuiltActive) {
      activeCardRefs = rebuiltActive;
    }
    scrollToBottom();
  }

  function flushActiveCardStream() {
    if (!activeCardRefs) return;
    activeCardRefs.rafId = 0;
    const follow = isNearBottom();
    activeCardRefs.metaEl.textContent = buildAssistantMetaText(activeCardRefs.entry);
    populateAssistantContent(
      activeCardRefs.entry,
      activeCardRefs.reasoningSlot,
      activeCardRefs.replyEl,
      activeCardRefs.errorEl,
    );
    if (follow) {
      scrollToBottom();
    }
  }

  function scheduleActiveCardStream() {
    if (activeCardRefs && !activeCardRefs.rafId) {
      activeCardRefs.rafId = requestAnimationFrame(flushActiveCardStream);
    }
  }

  function upsertActionInActiveCard(actionPatch, isCompleted) {
    if (!activeCardRefs) return;
    const follow = isNearBottom();
    const { entry, actionsEl } = activeCardRefs;
    const id = String(actionPatch.id || `act-${entry.actions.length + 1}`);

    let idx = entry.actions.findIndex((a) => a.id === id);
    if (idx === -1 && isCompleted && entry.actions.length > 0) {
      // Fallback: match last running action with same path/ui_action if ID omitted
      idx = entry.actions.findIndex(
        (a) =>
          a.status === 'running' &&
          ((actionPatch.path && a.path === actionPatch.path) ||
            (actionPatch.ui_action && a.ui_action === actionPatch.ui_action)),
      );
    }

    let actionObj;
    if (idx === -1) {
      actionObj = {
        id,
        kind: actionPatch.kind || (actionPatch.ui_action ? 'ui_action' : 'api'),
        method: actionPatch.method || '',
        path: actionPatch.path || '',
        description: actionPatch.description || '',
        ui_action: actionPatch.ui_action || '',
        params: actionPatch.params,
        status: isCompleted ? 'ok' : 'running',
        statusCode: actionPatch.status_code ?? null,
        requestBody: actionPatch.request_body,
        response: actionPatch.response,
        resources: Array.isArray(actionPatch.resources) ? actionPatch.resources : [],
        error: actionPatch.error || '',
        durationMs: typeof actionPatch.duration_ms === 'number' ? actionPatch.duration_ms : null,
      };
      if (isCompleted && (actionObj.error || (actionObj.statusCode && actionObj.statusCode >= 400))) {
        actionObj.status = 'error';
      }
      entry.actions.push(actionObj);
      actionsEl.appendChild(buildActionCardNode(actionObj));
    } else {
      actionObj = entry.actions[idx];
      if (actionPatch.kind) actionObj.kind = actionPatch.kind;
      if (actionPatch.method) actionObj.method = actionPatch.method;
      if (actionPatch.path) actionObj.path = actionPatch.path;
      if (actionPatch.description) actionObj.description = actionPatch.description;
      if (actionPatch.ui_action) actionObj.ui_action = actionPatch.ui_action;
      if (actionPatch.params !== undefined) actionObj.params = actionPatch.params;
      if (actionPatch.status_code !== undefined) actionObj.statusCode = actionPatch.status_code;
      if (actionPatch.request_body !== undefined) actionObj.requestBody = actionPatch.request_body;
      if (actionPatch.response !== undefined) actionObj.response = actionPatch.response;
      if (Array.isArray(actionPatch.resources)) actionObj.resources = actionPatch.resources;
      if (actionPatch.error !== undefined) actionObj.error = actionPatch.error;
      if (typeof actionPatch.duration_ms === 'number') actionObj.durationMs = actionPatch.duration_ms;

      if (isCompleted) {
        actionObj.status =
          actionObj.error || (actionObj.statusCode && actionObj.statusCode >= 400) ? 'error' : 'ok';
      }

      const freshNode = buildActionCardNode(actionObj);
      const existingNode = actionsEl.children[idx];
      if (existingNode) {
        existingNode.replaceWith(freshNode);
      } else {
        actionsEl.appendChild(freshNode);
      }
    }

    if (follow) {
      scrollToBottom();
    }
  }

  function appendRefreshBadge(resources, uiAction, sourcePath = '') {
    if (!activeCardRefs) return;
    const cleanResources = Array.isArray(resources)
      ? resources.map((r) => String(r || '').trim()).filter(Boolean)
      : [];
    const cleanAction = String(uiAction || '').trim();
    if (cleanResources.length === 0 && !cleanAction) return;

    const follow = isNearBottom();
    const item = { resources: cleanResources, uiAction: cleanAction, sourcePath: String(sourcePath || '') };
    activeCardRefs.entry.refreshes.push(item);
    const badge = buildRefreshBadgeNode(item);
    if (badge) {
      activeCardRefs.refreshesEl.appendChild(badge);
    }
    if (follow) {
      scrollToBottom();
    }
  }

  // ============================================================
  // Execution & SSE Streaming
  // ============================================================
  function stopActiveRun() {
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
  }

  function handleClear() {
    stopActiveRun();
    timelineItems.length = 0;
    store.agentHistory = [];
    activeCardRefs = null;
    store.agentBusy = false;
    emitState('agent');
    updateBusyUI();
    renderTimeline();
    showToast(t('Conversation cleared'), 'info');
  }

  async function submitPrompt(rawText) {
    const text = String(rawText || '').trim();
    if (!text || store.agentBusy) return;

    if (timelineItems.length === 0) {
      timelineEl.replaceChildren();
    }

    inputEl.value = '';
    autoResizeInput();

    const userEntry = {
      kind: 'user',
      text,
      timestamp: new Date().toISOString(),
    };
    timelineItems.push(userEntry);
    timelineEl.appendChild(buildTimelineNode(userEntry));

    const assistantEntry = {
      kind: 'assistant',
      provider: selectedProvider,
      routedVia: '',
      step: 0,
      maxSteps: 5,
      streaming: true,
      reasoning: '',
      content: '',
      actions: [],
      refreshes: [],
      error: '',
      durationMs: 0,
      stepsCount: 0,
    };
    timelineItems.push(assistantEntry);
    const built = buildTimelineNode(assistantEntry);
    timelineEl.appendChild(built.node);
    activeCardRefs = { ...built, entry: assistantEntry, rafId: 0 };
    scrollToBottom();

    const historySnapshot = Array.isArray(store.agentHistory)
      ? store.agentHistory.slice(-MAX_HISTORY_TURNS)
      : [];

    const payload = {
      prompt: text,
      history: historySnapshot,
      ui_context: typeof opts.getUIContext === 'function' ? opts.getUIContext() : {},
      provider: selectedProvider,
      model: '',
      max_steps: 5,
    };

    const controller = new AbortController();
    activeAbortController = controller;
    store.agentBusy = true;
    emitState('agent');
    updateBusyUI();

    let completedReply = '';
    let hadStreamError = false;

    try {
      await api.runAgentStream(
        payload,
        (ev) => {
          const type = String(ev?.type || '');
          const data = unwrapEventData(ev);

          if (type === 'agent.started') {
            if (data.provider) assistantEntry.provider = String(data.provider);
            if (data.routed_via) assistantEntry.routedVia = String(data.routed_via);
            if (typeof data.max_steps === 'number') assistantEntry.maxSteps = data.max_steps;
            if (activeCardRefs) {
              activeCardRefs.metaEl.textContent = buildAssistantMetaText(assistantEntry);
            }
          } else if (type === 'agent.step') {
            if (typeof data.step === 'number') {
              assistantEntry.step = data.step;
            } else {
              assistantEntry.step += 1;
            }
            if (activeCardRefs) {
              activeCardRefs.metaEl.textContent = buildAssistantMetaText(assistantEntry);
            }
          } else if (type === 'agent.delta') {
            if (typeof data.content === 'string' && data.content.length > 0) {
              assistantEntry.content += data.content;
            }
            if (typeof data.reasoning === 'string' && data.reasoning.length > 0) {
              assistantEntry.reasoning += data.reasoning;
            }
            if (data.tool_event) {
              const note = typeof data.tool_event === 'string'
                ? data.tool_event
                : formatJsonPreview(data.tool_event);
              if (note) {
                assistantEntry.reasoning += (assistantEntry.reasoning ? '\n' : '') + note;
              }
            }
            scheduleActiveCardStream();
          } else if (type === 'agent.action.started') {
            upsertActionInActiveCard(data, false);
          } else if (type === 'agent.action.completed') {
            upsertActionInActiveCard(data, true);
            if (Array.isArray(data.resources) && data.resources.length > 0) {
              if (typeof opts.onRefreshResources === 'function') {
                opts.onRefreshResources(data.resources);
              }
            }
          } else if (type === 'agent.ui_refresh') {
            const resources = Array.isArray(data.resources) ? data.resources : [];
            const uiAction = typeof data.ui_action === 'string' ? data.ui_action : '';
            const params = data.params && typeof data.params === 'object' ? data.params : {};
            const sourcePath = typeof data.source_path === 'string' ? data.source_path : '';

            appendRefreshBadge(resources, uiAction, sourcePath);

            if (resources.length > 0 && typeof opts.onRefreshResources === 'function') {
              opts.onRefreshResources(resources);
            }
            if (uiAction && typeof opts.onUIAction === 'function') {
              opts.onUIAction(uiAction, params);
            }
          } else if (type === 'agent.completed') {
            if (typeof data.reply === 'string' && data.reply.trim().length > 0) {
              completedReply = data.reply;
              assistantEntry.content = data.reply;
            }
            if (Array.isArray(data.actions)) {
              for (const act of data.actions) {
                upsertActionInActiveCard(act, true);
              }
            }
            if (Array.isArray(data.resources) && data.resources.length > 0) {
              if (typeof opts.onRefreshResources === 'function') {
                opts.onRefreshResources(data.resources);
              }
            }
            if (typeof data.steps === 'number') {
              assistantEntry.stepsCount = data.steps;
            }
            if (typeof data.duration_ms === 'number') {
              assistantEntry.durationMs = data.duration_ms;
            }
            assistantEntry.streaming = false;
            if (activeCardRefs) {
              if (activeCardRefs.rafId) {
                cancelAnimationFrame(activeCardRefs.rafId);
                activeCardRefs.rafId = 0;
              }
              activeCardRefs.node.classList.remove('is-streaming');
              flushActiveCardStream();
            }
          } else if (type === 'error') {
            hadStreamError = true;
            const errMsg = String(data.error || data.message || ev?.error || t('AI Agent error'));
            assistantEntry.error = errMsg;
            assistantEntry.streaming = false;
            if (activeCardRefs) {
              if (activeCardRefs.rafId) {
                cancelAnimationFrame(activeCardRefs.rafId);
                activeCardRefs.rafId = 0;
              }
              activeCardRefs.node.classList.remove('is-streaming');
              flushActiveCardStream();
            }
            showToast(errMsg, 'error', 4800);
          }
        },
        controller.signal,
      );
    } catch (err) {
      if (err && err.name === 'AbortError') {
        assistantEntry.error = t('Agent run stopped');
        showToast(t('Agent run stopped'), 'info');
      } else {
        hadStreamError = true;
        const msg = err?.message || t('AI Agent request failed');
        assistantEntry.error = msg;
        showToast(msg, 'error', 4800);
      }
    } finally {
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
      assistantEntry.streaming = false;
      if (activeCardRefs) {
        if (activeCardRefs.rafId) {
          cancelAnimationFrame(activeCardRefs.rafId);
          activeCardRefs.rafId = 0;
        }
        activeCardRefs.node.classList.remove('is-streaming');
        flushActiveCardStream();
      }
      activeCardRefs = null;

      const finalText = String(completedReply || assistantEntry.content || '').trim();
      if (!hadStreamError && (finalText || assistantEntry.actions.length > 0)) {
        store.agentHistory = [
          ...historySnapshot,
          { role: 'user', content: text },
          { role: 'assistant', content: finalText || `[Executed ${assistantEntry.actions.length} action(s)]` },
        ].slice(-MAX_HISTORY_TURNS);
      }

      store.agentBusy = false;
      emitState('agent');
      updateBusyUI();
    }
  }

  // ============================================================
  // API Spec Modal (GET /api/v1/agent/spec)
  // ============================================================
  async function openApiSpecModal() {
    const body = el('div', { className: 'vw-field vw-agent-spec-body' });
    body.appendChild(el('div', { className: 'vw-field-hint', textContent: t('Loading API specification...') }));

    const closeModalBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-primary',
      textContent: t('Close'),
    });

    const modal = openModal({
      title: t('Agent API & UI Action Spec'),
      body,
      footer: [closeModalBtn],
      large: true,
    });
    closeModalBtn.addEventListener('click', modal.close);

    const loadSpec = async () => {
      body.replaceChildren(el('div', { className: 'vw-field-hint', textContent: t('Loading API specification...') }));
      try {
        const spec = await api.getAgentSpec();
        renderSpecContent(body, spec || {});
      } catch (err) {
        const retryBtn = el('button', {
          type: 'button',
          className: 'vw-btn vw-btn-sm vw-btn-cyan',
          textContent: t('Retry'),
          onClick: loadSpec,
        });
        body.replaceChildren(
          el(
            'div',
            { className: 'vw-field' },
            el('div', {
              className: 'vw-agent-error-banner',
              textContent: err?.message || t('Failed to load Agent API specification'),
            }),
            el('div', { className: 'vw-row' }, retryBtn),
          ),
        );
      }
    };

    loadSpec();
  }

  function renderSpecContent(container, spec) {
    const endpoints = Array.isArray(spec.endpoints) ? spec.endpoints : [];
    const uiActions = Array.isArray(spec.ui_actions) ? spec.ui_actions : [];

    const metaRow = el(
      'div',
      { className: 'vw-row-wrap' },
      spec.app ? el('span', { className: 'vw-pill vw-pill-magenta', textContent: String(spec.app) }) : null,
      spec.version ? el('span', { className: 'vw-pill vw-pill-cyan', textContent: String(spec.version) }) : null,
      spec.base_path ? el('span', { className: 'vw-pill vw-mono', textContent: String(spec.base_path) }) : null,
      el('span', { className: 'vw-pill vw-pill-violet', textContent: t('${count} endpoints', { count: endpoints.length }) }),
      el('span', { className: 'vw-pill vw-pill-green', textContent: t('${count} UI actions', { count: uiActions.length }) }),
    );

    const filterInput = el('input', {
      type: 'search',
      className: 'vw-input',
      placeholder: t('Filter endpoints or UI actions...'),
    });

    const listWrap = el('div', { className: 'vw-field vw-agent-spec-list' });

    const renderFiltered = () => {
      const q = filterInput.value.trim().toLowerCase();
      const matchedActions = uiActions.filter((ua) => {
        if (!q) return true;
        const hay = `${ua.type || ''} ${ua.summary || ''} ${formatJsonPreview(ua.params)}`.toLowerCase();
        return hay.includes(q);
      });
      const matchedEndpoints = endpoints.filter((ep) => {
        if (!q) return true;
        const hay = `${ep.method || ''} ${ep.path || ''} ${ep.category || ''} ${ep.summary || ''} ${ep.notes || ''}`.toLowerCase();
        return hay.includes(q);
      });

      const frag = document.createDocumentFragment();

      if (matchedActions.length === 0 && matchedEndpoints.length === 0) {
        frag.appendChild(el('div', { className: 'vw-field-hint', textContent: t('No matching endpoints or UI actions.') }));
        listWrap.replaceChildren(frag);
        return;
      }

      if (matchedActions.length > 0) {
        frag.appendChild(
          el('div', {
            className: 'vw-section-title',
            textContent: t('UI Actions (${count})', { count: matchedActions.length }),
          }),
        );
        for (const ua of matchedActions) {
          const paramsText = formatJsonPreview(ua.params);
          frag.appendChild(
            el(
              'div',
              { className: 'vw-agent-spec-item' },
              el(
                'div',
                { className: 'vw-row-wrap' },
                el('span', { className: 'vw-agent-method-badge is-ui', textContent: 'UI' }),
                el('span', { className: 'vw-mono vw-agent-spec-path', textContent: String(ua.type || '') }),
              ),
              ua.summary ? el('div', { className: 'vw-agent-spec-summary', textContent: String(ua.summary) }) : null,
              paramsText
                ? el(
                    'div',
                    { className: 'vw-agent-payload-block' },
                    el('div', { className: 'vw-agent-payload-label', textContent: t('Params') }),
                    el('pre', { className: 'vw-agent-payload-pre vw-mono', textContent: paramsText }),
                  )
                : null,
            ),
          );
        }
      }

      if (matchedEndpoints.length > 0) {
        frag.appendChild(
          el('div', {
            className: 'vw-section-title',
            textContent: t('REST Endpoints (${count})', { count: matchedEndpoints.length }),
          }),
        );

        for (const ep of matchedEndpoints) {
          const method = String(ep.method || 'GET').toUpperCase();
          const reqBodyText = formatJsonPreview(ep.request_body);
          let bodyDetails = null;
          if (reqBodyText) {
            bodyDetails = el('details', { className: 'vw-agent-action-details' });
            bodyDetails.appendChild(el('summary', { textContent: t('Request Body') }));
            bodyDetails.appendChild(el('pre', { className: 'vw-agent-payload-pre vw-mono', textContent: reqBodyText }));
          }

          frag.appendChild(
            el(
              'div',
              { className: 'vw-agent-spec-item' },
              el(
                'div',
                { className: 'vw-row-wrap' },
                el('span', {
                  className: method === 'GET' ? 'vw-agent-method-badge is-get' : 'vw-agent-method-badge is-post',
                  textContent: method,
                }),
                el('span', { className: 'vw-mono vw-agent-spec-path', textContent: String(ep.path || '') }),
                ep.category ? el('span', { className: 'vw-pill', textContent: String(ep.category) }) : null,
              ),
              ep.summary ? el('div', { className: 'vw-agent-spec-summary', textContent: String(ep.summary) }) : null,
              ep.notes ? el('div', { className: 'vw-field-hint', textContent: String(ep.notes) }) : null,
              bodyDetails,
            ),
          );
        }
      }

      listWrap.replaceChildren(frag);
    };

    filterInput.addEventListener('input', renderFiltered);
    renderFiltered();
    container.replaceChildren(metaRow, filterInput, listWrap);
  }

  // ============================================================
  // Lifecycle & Subscriptions
  // ============================================================
  function setOpen(open) {
    const next = Boolean(open);
    store.agentDrawerOpen = next;
    root.classList.toggle('is-open', next);
    emitState('agent');
    if (next) {
      requestAnimationFrame(() => inputEl.focus());
    }
  }

  const unsubs = [
    onState('engines', renderProviderSelect),
    onState('agent', () => {
      root.classList.toggle('is-open', Boolean(store.agentDrawerOpen));
      updateBusyUI();
    }),
    onLanguageChange(() => {
      updateStaticLabels();
      renderTimeline();
    }),
  ];

  updateStaticLabels();
  renderTimeline();

  return {
    root,
    setOpen,
    focusInput: () => {
      inputEl.focus();
    },
    destroy: () => {
      stopActiveRun();
      for (const fn of unsubs) fn();
    },
  };
}
