/**
 * VoidWaifu CLI Engine Router, OpenAI Preset Manager, Masked Secrets Vault & User Persona Panel.
 * 100% CLI-Engine-Only Architecture: every provider routes exclusively to local CLI binaries
 * (codex, claude, grok, agy) with zero direct HTTP LLM SDK calls.
 * Zero secret persistence in browser storage — secrets live exclusively on backend /api/v1/secrets.
 * Pure DOM APIs and custom in-app modals only.
 */

import * as api from '../api.js';
import {
  store,
  el,
  onState,
  emitState,
  showToast,
  showConfirm,
  showPromptModal,
  getUserName,
  getUserPersona,
  getActivePresetName,
} from '../state.js';

const CLI_ENGINE_ROUTES = [
  {
    engine: 'codex',
    binary: 'codex',
    family: 'OpenAI / OpenAI-Compatible',
    providers: 'openai, codex, openrouter, deepseek, ollama, custom',
    accentClass: 'vw-pill-cyan',
  },
  {
    engine: 'claude',
    binary: 'claude',
    family: 'Anthropic / Claude-Compatible',
    providers: 'anthropic, claude, claude-cli',
    accentClass: 'vw-pill-violet',
  },
  {
    engine: 'grok',
    binary: 'grok',
    family: 'Grok / xAI',
    providers: 'grok, grok-cli, xai',
    accentClass: 'vw-pill-magenta',
  },
  {
    engine: 'agy',
    binary: 'agy',
    family: 'Antigravity / Google',
    providers: 'agy, agy-cli, google, gemini',
    accentClass: 'vw-pill-green',
  },
];

const PROVIDERS = [
  { id: 'openai', label: 'OpenAI / OpenAI-Compatible (via codex CLI)', engine: 'codex', secretKey: 'api_key_openai', defaultUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-5.4' },
  { id: 'codex', label: 'Codex CLI Direct Login (via codex CLI)', engine: 'codex', secretKey: 'api_key_openai', defaultUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-5.3-codex' },
  { id: 'anthropic', label: 'Anthropic / Claude-Compatible (via claude CLI)', engine: 'claude', secretKey: 'api_key_claude', defaultUrl: 'https://api.anthropic.com/v1', defaultModel: 'claude-sonnet-4-6' },
  { id: 'claude-cli', label: 'Claude Code CLI Direct Login (via claude CLI)', engine: 'claude', secretKey: 'api_key_claude', defaultUrl: 'https://api.anthropic.com/v1', defaultModel: 'claude-sonnet-4-6' },
  { id: 'grok-cli', label: 'Grok / xAI (via grok CLI)', engine: 'grok', secretKey: 'api_key_xai', defaultUrl: 'https://api.x.ai/v1', defaultModel: 'grok-4' },
  { id: 'agy-cli', label: 'Antigravity / Google (via agy CLI)', engine: 'agy', secretKey: 'api_key_makersuite', defaultUrl: 'https://generativelanguage.googleapis.com/v1beta', defaultModel: 'default' },
  { id: 'google', label: 'Google / Gemini-Compatible (via agy CLI)', engine: 'agy', secretKey: 'api_key_makersuite', defaultUrl: 'https://generativelanguage.googleapis.com/v1beta', defaultModel: 'default' },
  { id: 'openrouter', label: 'OpenRouter (via codex CLI)', engine: 'codex', secretKey: 'api_key_openrouter', defaultUrl: 'https://openrouter.ai/api/v1', defaultModel: 'anthropic/claude-sonnet-4-6' },
  { id: 'deepseek', label: 'DeepSeek (via codex CLI)', engine: 'codex', secretKey: 'api_key_deepseek', defaultUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat' },
  { id: 'ollama', label: 'Ollama Local (via codex CLI)', engine: 'codex', secretKey: '', defaultUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'llama3.2' },
  { id: 'custom', label: 'Custom OpenAI-Compatible (via codex CLI)', engine: 'codex', secretKey: 'api_key_custom', defaultUrl: 'http://127.0.0.1:8080/v1', defaultModel: '' },
];

const SECRET_SLOTS = [
  { key: 'api_key_openai', label: 'OpenAI / Codex Override (OPENAI_API_KEY)' },
  { key: 'api_key_claude', label: 'Anthropic / Claude Override (ANTHROPIC_API_KEY)' },
  { key: 'api_key_xai', label: 'Grok / xAI Override (XAI_API_KEY)' },
  { key: 'api_key_makersuite', label: 'Antigravity / Google Override (GEMINI_API_KEY)' },
  { key: 'api_key_openrouter', label: 'OpenRouter Override (via codex CLI)' },
  { key: 'api_key_deepseek', label: 'DeepSeek Override (via codex CLI)' },
  { key: 'api_key_custom', label: 'Custom Compatible Override (via codex CLI)' },
];

const SANDBOX_OPTIONS = [
  { value: 'read-only', label: 'read-only (Safe Default — no file writes or shell mutations)' },
  { value: 'workspace-write', label: 'workspace-write (Allow workspace edits only)' },
  { value: 'danger-full-access', label: 'danger-full-access (Full local tool access)' },
];

const REASONING_EFFORT_OPTIONS = [
  { value: '', label: 'CLI Default' },
  { value: 'low', label: 'low (Fast reasoning)' },
  { value: 'medium', label: 'medium (Balanced reasoning)' },
  { value: 'high', label: 'high (Deep reasoning)' },
  { value: 'minimal', label: 'minimal' },
  { value: 'none', label: 'none' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' },
];

/**
 * Normalizes GET /api/v1/engines responses into { loaded, detected: { codex, claude, grok, agy }, routing, raw }.
 * @param {any} raw
 */
export function normalizeEngineStatus(raw) {
  const detected = { codex: false, claude: false, grok: false, agy: false };
  let routing = {};
  if (raw && typeof raw === 'object') {
    const src = (raw.engines && typeof raw.engines === 'object' && !Array.isArray(raw.engines))
      ? raw.engines
      : (raw.detected && typeof raw.detected === 'object' ? raw.detected : raw);

    if (Array.isArray(raw.engines)) {
      for (const item of raw.engines) {
        const name = String(item?.name || item?.engine || item?.id || '').toLowerCase().replace(/-cli$/, '');
        if (name in detected) {
          detected[name] = Boolean(item?.available ?? item?.installed ?? item?.ok);
        }
      }
    } else if (src && typeof src === 'object') {
      for (const key of ['codex', 'claude', 'grok', 'agy']) {
        const val = src[key] ?? src[`${key}-cli`];
        if (typeof val === 'boolean') {
          detected[key] = val;
        } else if (val && typeof val === 'object') {
          detected[key] = Boolean(val.available ?? val.installed ?? val.ok ?? val.path);
        }
      }
    }

    if (raw.routing && typeof raw.routing === 'object') {
      routing = raw.routing;
    } else if (raw.routing_table && typeof raw.routing_table === 'object') {
      routing = raw.routing_table;
    }
  }
  return { loaded: true, detected, routing, raw: raw || null };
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

function getPromptOrderList(preset) {
  if (!preset) return [];
  if (!Array.isArray(preset.prompt_order)) {
    preset.prompt_order = [{ character_id: 100001, order: [] }];
  }
  let bucket = preset.prompt_order.find((b) => b && b.character_id === 100001)
    || preset.prompt_order.find((b) => b && b.character_id === 100000)
    || preset.prompt_order[0];
  if (!bucket) {
    bucket = { character_id: 100001, order: [] };
    preset.prompt_order.push(bucket);
  }
  if (!Array.isArray(bucket.order)) {
    bucket.order = [];
  }
  return bucket.order;
}

function defaultPresetTemplate() {
  return {
    temperature: 1.0,
    top_p: 1.0,
    frequency_penalty: 0,
    presence_penalty: 0,
    openai_max_context: 16384,
    openai_max_tokens: 1024,
    stream_openai: true,
    prompts: [
      {
        identifier: 'main',
        name: 'Main Prompt',
        system_prompt: true,
        role: 'system',
        content: 'Write {{char}}\'s next reply in a fictional roleplay chat between {{char}} and {{user}}.',
      },
      { identifier: 'worldInfoBefore', name: 'World Info (before)', system_prompt: true, marker: true },
      { identifier: 'personaDescription', name: 'Persona Description', system_prompt: true, marker: true },
      { identifier: 'charDescription', name: 'Char Description', system_prompt: true, marker: true },
      { identifier: 'charPersonality', name: 'Char Personality', system_prompt: true, marker: true },
      { identifier: 'scenario', name: 'Scenario', system_prompt: true, marker: true },
      { identifier: 'worldInfoAfter', name: 'World Info (after)', system_prompt: true, marker: true },
      { identifier: 'dialogueExamples', name: 'Chat Examples', system_prompt: true, marker: true },
      { identifier: 'chatHistory', name: 'Chat History', system_prompt: true, marker: true },
      {
        identifier: 'jailbreak',
        name: 'Post-History Instructions',
        system_prompt: true,
        role: 'system',
        content: '',
      },
    ],
    prompt_order: [
      {
        character_id: 100001,
        order: [
          { identifier: 'main', enabled: true },
          { identifier: 'worldInfoBefore', enabled: true },
          { identifier: 'personaDescription', enabled: true },
          { identifier: 'charDescription', enabled: true },
          { identifier: 'charPersonality', enabled: true },
          { identifier: 'scenario', enabled: true },
          { identifier: 'worldInfoAfter', enabled: true },
          { identifier: 'dialogueExamples', enabled: true },
          { identifier: 'chatHistory', enabled: true },
          { identifier: 'jailbreak', enabled: true },
        ],
      },
    ],
  };
}

export function createPresetsView() {
  let selectedPresetName = getActivePresetName();
  let presetData = null;
  let selectedPromptId = 'main';
  let fetchedModels = [];

  const root = el('div', { className: 'vw-view-split' });

  // ============================================================
  // Left Pane: Presets List
  // ============================================================
  const leftPane = el('aside', { className: 'vw-pane-left' });
  const presetListEl = el('div', { className: 'vw-scroll-list' });

  const newPresetBtn = el('button', {
    type: 'button',
    className: 'vw-btn vw-btn-primary vw-btn-sm',
    textContent: '+ New Preset',
    onClick: () => handleCreatePreset(),
  });

  leftPane.appendChild(
    el('div', { className: 'vw-section-title' }, el('span', { textContent: 'OpenAI Presets' }), newPresetBtn),
  );
  leftPane.appendChild(presetListEl);

  // ============================================================
  // Center Pane: Sampler & Prompt Order Editor
  // ============================================================
  const mainPane = el('main', { className: 'vw-pane-main' });

  // ============================================================
  // Right Pane: API Connection, Secrets Vault & User Persona
  // ============================================================
  const rightPane = el('aside', { className: 'vw-pane-right' });

  root.appendChild(leftPane);
  root.appendChild(mainPane);
  root.appendChild(rightPane);

  // ============================================================
  // Preset CRUD
  // ============================================================
  async function reloadPresets(selectName = null) {
    try {
      const res = await api.listPresets();
      const raw = unwrapArray(res, 'presets', 'items');
      store.presets = raw.map((p) => (typeof p === 'string' ? p : (p.name || ''))).filter(Boolean);
      emitState('presets');
      if (selectName) {
        await openPreset(selectName);
      } else {
        renderPresetList();
      }
    } catch (err) {
      showToast(err.message || 'Failed to list presets', 'error');
    }
  }

  async function openPreset(name) {
    if (!name) return;
    selectedPresetName = name;
    renderPresetList();
    try {
      const data = await api.getPreset(name);
      presetData = data && typeof data === 'object' ? data : defaultPresetTemplate();
      if (!Array.isArray(presetData.prompts)) presetData.prompts = [];
      store.activePresetName = name;
      store.activePresetData = presetData;
      const order = getPromptOrderList(presetData);
      if (order.length > 0 && !presetData.prompts.some((p) => p.identifier === selectedPromptId)) {
        selectedPromptId = order[0].identifier;
      }
      renderPresetEditor();
    } catch (err) {
      showToast(err.message || 'Failed to load preset', 'error');
    }
  }

  async function handleCreatePreset() {
    const name = await showPromptModal({
      title: 'Create OpenAI Preset',
      label: 'Preset name',
      placeholder: 'e.g. Claude-Roleplay-v2',
      confirmText: 'Create',
    });
    if (!name) return;
    const clean = name.replace(/\.json$/i, '').trim();
    if (!clean) return;
    try {
      const tpl = presetData ? structuredClone(presetData) : defaultPresetTemplate();
      await api.savePreset(clean, tpl);
      showToast(`Created preset "${clean}"`, 'success');
      await reloadPresets(clean);
    } catch (err) {
      showToast(err.message || 'Create preset failed', 'error');
    }
  }

  async function handleSavePreset() {
    if (!selectedPresetName || !presetData) return;
    try {
      await api.savePreset(selectedPresetName, presetData);
      await activatePreset(selectedPresetName, true);
      showToast(`Saved & activated preset "${selectedPresetName}"`, 'success');
    } catch (err) {
      showToast(err.message || 'Failed to save preset', 'error');
    }
  }

  async function activatePreset(name, silent = false) {
    const nextOai = {
      ...(store.settings.oai_settings || {}),
      preset_settings_openai: name,
    };
    try {
      const updated = await api.patchSettings({ oai_settings: nextOai });
      store.settings = updated && typeof updated === 'object' ? { ...store.settings, ...updated } : { ...store.settings, oai_settings: nextOai };
      store.activePresetName = name;
      emitState('settings');
      renderPresetList();
      if (!silent) showToast(`Active preset: "${name}"`, 'info');
    } catch (err) {
      showToast(err.message || 'Failed to set active preset', 'error');
    }
  }

  async function handleDeletePreset() {
    if (!selectedPresetName) return;
    const ok = await showConfirm({
      title: 'Delete Preset',
      message: `Permanently delete preset "${selectedPresetName}"?`,
      confirmText: 'Delete Preset',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deletePreset(selectedPresetName);
      showToast(`Deleted "${selectedPresetName}"`, 'info');
      selectedPresetName = null;
      presetData = null;
      await reloadPresets(null);
      renderPresetEditor();
    } catch (err) {
      showToast(err.message || 'Delete failed', 'error');
    }
  }

  // ============================================================
  // Rendering: Left Preset List & Center Editor
  // ============================================================
  function renderPresetList() {
    const frag = document.createDocumentFragment();
    const activeSettingName = store.settings?.oai_settings?.preset_settings_openai || '';

    if (store.presets.length === 0) {
      frag.appendChild(el('div', { className: 'vw-field-hint', textContent: 'No presets found.' }));
      presetListEl.replaceChildren(frag);
      return;
    }

    for (const name of store.presets) {
      const isSelected = name === selectedPresetName;
      const isActive = name === activeSettingName;

      frag.appendChild(
        el(
          'div',
          {
            className: isSelected ? 'vw-wi-book-item is-active' : 'vw-wi-book-item',
            onClick: () => openPreset(name),
          },
          el('span', { className: 'vw-char-name', textContent: name }),
          isActive ? el('span', { className: 'vw-pill vw-pill-magenta', textContent: 'ACTIVE' }) : null,
        ),
      );
    }

    presetListEl.replaceChildren(frag);
  }

  function makeNumberField(label, value, step, min, max, onChange) {
    const numInput = el('input', {
      type: 'number',
      className: 'vw-input vw-mono',
      step: String(step),
      min: String(min),
      max: String(max),
      value: String(value ?? 0),
    });
    numInput.addEventListener('input', () => {
      const parsed = Number(numInput.value);
      if (!Number.isNaN(parsed)) onChange(parsed);
    });
    return el(
      'div',
      { className: 'vw-field' },
      el('label', { className: 'vw-field-label', textContent: label }),
      numInput,
    );
  }

  function renderPresetEditor() {
    if (!selectedPresetName || !presetData) {
      mainPane.replaceChildren(
        el(
          'div',
          { className: 'vw-empty' },
          el('div', { className: 'vw-empty-title', textContent: 'OpenAI Preset Manager' }),
          el('div', { textContent: 'Select or create a preset to edit sampler parameters and prompt ordering.' }),
        ),
      );
      return;
    }

    const frag = document.createDocumentFragment();

    frag.appendChild(
      el(
        'div',
        { className: 'vw-section-title' },
        el('span', { textContent: `Preset: ${selectedPresetName}` }),
        el(
          'div',
          { className: 'vw-row-wrap' },
          el('button', {
            type: 'button',
            className: 'vw-btn vw-btn-sm vw-btn-cyan',
            textContent: 'Set Active',
            onClick: () => activatePreset(selectedPresetName),
          }),
          el('button', {
            type: 'button',
            className: 'vw-btn vw-btn-sm vw-btn-primary',
            textContent: 'Save Preset',
            onClick: handleSavePreset,
          }),
          el('button', {
            type: 'button',
            className: 'vw-btn vw-btn-sm vw-btn-danger',
            textContent: 'Delete',
            onClick: handleDeletePreset,
          }),
        ),
      ),
    );

    // Sampler Parameters Card
    const streamToggle = el('input', {
      type: 'checkbox',
      checked: presetData.stream_openai !== false,
    });
    streamToggle.addEventListener('change', () => {
      presetData.stream_openai = streamToggle.checked;
    });

    const samplerCard = el(
      'div',
      { className: 'vw-card vw-field' },
      el(
        'div',
        { className: 'vw-section-title' },
        el('span', { textContent: 'Sampler & Context Budget' }),
        el('label', { className: 'vw-toggle' }, streamToggle, 'Stream Responses (SSE)'),
      ),
      el(
        'div',
        { className: 'vw-grid-3' },
        makeNumberField('Temperature', presetData.temperature ?? 1.0, 0.05, 0, 2, (v) => {
          presetData.temperature = v;
        }),
        makeNumberField('Top P', presetData.top_p ?? 1.0, 0.01, 0, 1, (v) => {
          presetData.top_p = v;
        }),
        makeNumberField('Frequency Penalty', presetData.frequency_penalty ?? 0, 0.05, -2, 2, (v) => {
          presetData.frequency_penalty = v;
        }),
      ),
      el(
        'div',
        { className: 'vw-grid-3' },
        makeNumberField('Presence Penalty', presetData.presence_penalty ?? 0, 0.05, -2, 2, (v) => {
          presetData.presence_penalty = v;
        }),
        makeNumberField('Max Context (Tokens)', presetData.openai_max_context ?? 8192, 256, 512, 2000000, (v) => {
          presetData.openai_max_context = Math.round(v);
        }),
        makeNumberField('Max Response Tokens', presetData.openai_max_tokens ?? 1024, 64, 16, 128000, (v) => {
          presetData.openai_max_tokens = Math.round(v);
        }),
      ),
    );
    frag.appendChild(samplerCard);

    // Prompt Order + Prompt Editor Card
    const orderList = getPromptOrderList(presetData);
    const promptById = new Map((presetData.prompts || []).map((p) => [p.identifier, p]));

    const orderContainer = el('div', { className: 'vw-field' });
    const promptDetailContainer = el('div', { className: 'vw-field' });

    const renderOrderAndDetail = () => {
      const oFrag = document.createDocumentFragment();
      orderList.forEach((item, idx) => {
        const def = promptById.get(item.identifier) || { identifier: item.identifier, name: item.identifier, marker: true };
        const isSel = item.identifier === selectedPromptId;
        const rowCls = ['vw-prompt-row'];
        if (isSel) rowCls.push('is-selected');
        if (!item.enabled) rowCls.push('is-disabled');

        const chk = el('input', { type: 'checkbox', checked: Boolean(item.enabled) });
        chk.addEventListener('click', (ev) => ev.stopPropagation());
        chk.addEventListener('change', () => {
          item.enabled = chk.checked;
          renderOrderAndDetail();
        });

        const upBtn = el('button', {
          type: 'button',
          className: 'vw-btn vw-btn-xs',
          textContent: '↑',
          disabled: idx === 0,
          onClick: (ev) => {
            ev.stopPropagation();
            const tmp = orderList[idx - 1];
            orderList[idx - 1] = orderList[idx];
            orderList[idx] = tmp;
            renderOrderAndDetail();
          },
        });

        const downBtn = el('button', {
          type: 'button',
          className: 'vw-btn vw-btn-xs',
          textContent: '↓',
          disabled: idx === orderList.length - 1,
          onClick: (ev) => {
            ev.stopPropagation();
            const tmp = orderList[idx + 1];
            orderList[idx + 1] = orderList[idx];
            orderList[idx] = tmp;
            renderOrderAndDetail();
          },
        });

        oFrag.appendChild(
          el(
            'div',
            {
              className: rowCls.join(' '),
              onClick: () => {
                selectedPromptId = item.identifier;
                renderOrderAndDetail();
              },
            },
            el(
              'div',
              { className: 'vw-row', style: { 'min-width': '0' } },
              chk,
              el('span', { className: 'vw-char-name', textContent: def.name || item.identifier }),
              def.marker ? el('span', { className: 'vw-pill', textContent: 'MARKER' }) : el('span', { className: 'vw-pill vw-pill-violet', textContent: (def.role || 'system').toUpperCase() }),
            ),
            el('div', { className: 'vw-row' }, upBtn, downBtn),
          ),
        );
      });
      orderContainer.replaceChildren(oFrag);

      // Selected Prompt Editor
      const activeDef = promptById.get(selectedPromptId);
      if (!activeDef) {
        promptDetailContainer.replaceChildren(el('div', { className: 'vw-field-hint', textContent: 'Select a prompt entry above to inspect or edit.' }));
        return;
      }

      if (activeDef.marker) {
        promptDetailContainer.replaceChildren(
          el(
            'div',
            { className: 'vw-card' },
            el('div', { className: 'vw-section-title', textContent: `Dynamic Slot: ${activeDef.name || activeDef.identifier}` }),
            el('div', {
              className: 'vw-field-hint',
              textContent: 'This is a dynamic SillyTavern insertion marker. Toggle or reorder it in Prompt Order to control where it appears.',
            }),
          ),
        );
        return;
      }

      const nameIn = el('input', { type: 'text', className: 'vw-input', value: String(activeDef.name || '') });
      nameIn.addEventListener('input', () => {
        activeDef.name = nameIn.value;
      });

      const roleSel = el('select', { className: 'vw-select' });
      for (const r of ['system', 'user', 'assistant']) {
        const opt = el('option', { value: r, textContent: r.toUpperCase() });
        if ((activeDef.role || 'system') === r) opt.selected = true;
        roleSel.appendChild(opt);
      }
      roleSel.addEventListener('change', () => {
        activeDef.role = roleSel.value;
      });

      const contentIn = el('textarea', {
        className: 'vw-textarea vw-mono',
        rows: 7,
        value: String(activeDef.content || ''),
        placeholder: 'Prompt content (supports {{char}}, {{user}}, {{persona}} macros)…',
      });
      contentIn.addEventListener('input', () => {
        activeDef.content = contentIn.value;
      });

      promptDetailContainer.replaceChildren(
        el(
          'div',
          { className: 'vw-card vw-field' },
          el('div', { className: 'vw-section-title', textContent: `Edit Prompt: ${activeDef.identifier}` }),
          el(
            'div',
            { className: 'vw-grid-2' },
            el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Name' }), nameIn),
            el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Role' }), roleSel),
          ),
          el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Prompt Template' }), contentIn),
        ),
      );
    };

    const addCustomPromptBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-xs vw-btn-cyan',
      textContent: '+ Custom Prompt',
      onClick: async () => {
        const title = await showPromptModal({
          title: 'Add Custom Prompt',
          label: 'Prompt name',
          placeholder: 'e.g. Style Guidelines',
          confirmText: 'Add',
        });
        if (!title) return;
        const id = `custom_${Date.now()}`;
        const newDef = { identifier: id, name: title, role: 'system', system_prompt: false, marker: false, content: '' };
        presetData.prompts.push(newDef);
        promptById.set(id, newDef);
        orderList.push({ identifier: id, enabled: true });
        selectedPromptId = id;
        renderOrderAndDetail();
      },
    });

    renderOrderAndDetail();

    frag.appendChild(
      el(
        'div',
        { className: 'vw-card vw-field' },
        el('div', { className: 'vw-section-title' }, el('span', { textContent: 'Prompt Order Manager' }), addCustomPromptBtn),
        orderContainer,
        promptDetailContainer,
      ),
    );

    mainPane.replaceChildren(frag);
  }

  // ============================================================
  // Right Pane: CLI Engine Matrix + Execution Routing + Secrets Vault + User Persona
  // ============================================================
  async function refreshEngineStatus(silent = false) {
    try {
      const res = await api.getEngineStatus();
      store.engines = normalizeEngineStatus(res);
      emitState('engines');
      if (!silent) showToast('Refreshed local CLI engine detection', 'success');
    } catch (err) {
      if (!silent) showToast(err.message || 'Engine probe failed', 'error');
    }
  }

  function renderConnectionAndSecretsPane() {
    const s = store.settings || {};
    const oai = s.oai_settings || {};
    let currentProvider = oai.chat_completion_source || s.provider || 'openai';
    const providerMeta = PROVIDERS.find((p) => p.id === currentProvider) || PROVIDERS[0];
    const detected = store.engines?.detected || { codex: false, claude: false, grok: false, agy: false };

    const frag = document.createDocumentFragment();

    // 0. 100% CLI-Engine-Only Architecture & Live Binary Status Matrix
    const refreshEnginesBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-xs vw-btn-cyan',
      textContent: '↻ Probe CLIs',
      onClick: () => refreshEngineStatus(false),
    });

    const enginePillsRow = el('div', { className: 'vw-engine-pill-grid' });
    for (const item of CLI_ENGINE_ROUTES) {
      const available = Boolean(detected[item.engine]);
      const statusText = store.engines?.loaded
        ? (available ? 'INSTALLED' : 'NOT IN PATH')
        : 'CHECKING';
      const pillClass = !store.engines?.loaded
        ? 'vw-pill'
        : (available ? 'vw-pill vw-pill-green' : 'vw-pill vw-pill-warn');
      const dotClass = !store.engines?.loaded
        ? 'vw-status-dot'
        : (available ? 'vw-status-dot ok' : 'vw-status-dot warn');

      enginePillsRow.appendChild(
        el(
          'div',
          { className: 'vw-engine-route-row' },
          el(
            'div',
            { className: 'vw-engine-route-main' },
            el('div', { className: 'vw-engine-route-family', textContent: item.family }),
            el(
              'div',
              { className: 'vw-engine-route-sub' },
              el('span', { className: 'vw-mono', textContent: `→ ${item.binary} CLI` }),
              el('span', { className: 'vw-field-hint', textContent: `(${item.providers})` }),
            ),
          ),
          el('span', { className: pillClass }, el('span', { className: dotClass }), statusText),
        ),
      );
    }

    frag.appendChild(
      el(
        'div',
        { className: 'vw-card vw-field vw-engine-banner' },
        el(
          'div',
          { className: 'vw-section-title' },
          el('span', { textContent: 'CLI-Engine-Only Architecture' }),
          refreshEnginesBtn,
        ),
        el('div', {
          className: 'vw-field-hint',
          textContent: 'Zero direct HTTP LLM SDK calls. Every provider routes strictly through allow-listed local CLI engines (codex, claude, grok, agy) using your local CLI login or optional env overrides.',
        }),
        enginePillsRow,
      ),
    );

    // 1. CLI Provider, Model, Codex Sandbox & Reasoning Effort Card
    const providerSelect = el('select', { className: 'vw-select' });
    for (const p of PROVIDERS) {
      const opt = el('option', { value: p.id, textContent: p.label });
      if (p.id === currentProvider) opt.selected = true;
      providerSelect.appendChild(opt);
    }

    const activeRouteBadge = el('span', { className: 'vw-pill vw-pill-cyan' });
    const updateActiveRouteBadge = (pid) => {
      const meta = PROVIDERS.find((p) => p.id === pid) || PROVIDERS[0];
      const ok = Boolean(detected[meta.engine]);
      activeRouteBadge.className = !store.engines?.loaded
        ? 'vw-pill vw-pill-cyan'
        : (ok ? 'vw-pill vw-pill-green' : 'vw-pill vw-pill-warn');
      activeRouteBadge.textContent = !store.engines?.loaded
        ? `Engine: ${meta.engine} CLI`
        : (ok ? `Routed → ${meta.engine} CLI (Ready)` : `Routed → ${meta.engine} CLI (Missing)`);
    };
    updateActiveRouteBadge(currentProvider);

    const baseUrlInput = el('input', {
      type: 'url',
      className: 'vw-input vw-mono',
      value: String(oai.custom_url || oai.reverse_proxy || s.base_url || ''),
      placeholder: `${providerMeta.defaultUrl} (leave blank for CLI default)`,
    });

    const getStoredModelForProvider = (pid) => {
      if (pid === 'anthropic' || pid === 'claude-cli') return oai.claude_model || s.model || 'claude-sonnet-4-6';
      if (pid === 'grok-cli') return oai.grok_model || s.model || 'grok-4';
      if (pid === 'agy-cli' || pid === 'google') return oai.google_model || s.model || 'default';
      if (pid === 'openrouter') return oai.openrouter_model || s.model || '';
      if (pid === 'deepseek') return oai.deepseek_model || s.model || 'deepseek-chat';
      if (pid === 'custom' || pid === 'ollama') return oai.custom_model || s.model || '';
      if (pid === 'codex') return oai.codex_model || oai.openai_model || s.model || 'gpt-5.4';
      return oai.openai_model || s.model || 'gpt-5.4';
    };

    const modelInput = el('input', {
      type: 'text',
      className: 'vw-input vw-mono',
      value: String(getStoredModelForProvider(currentProvider)),
      placeholder: providerMeta.defaultModel || 'model-id',
    });

    const sandboxSelect = el('select', { className: 'vw-select vw-mono' });
    const currentSandbox = s.sandbox || oai.codex_sandbox || 'read-only';
    for (const optDef of SANDBOX_OPTIONS) {
      const opt = el('option', { value: optDef.value, textContent: optDef.label });
      if (optDef.value === currentSandbox) opt.selected = true;
      sandboxSelect.appendChild(opt);
    }

    const effortSelect = el('select', { className: 'vw-select vw-mono' });
    const currentEffort = s.reasoning_effort ?? oai.reasoning_effort ?? '';
    for (const optDef of REASONING_EFFORT_OPTIONS) {
      const opt = el('option', { value: optDef.value, textContent: optDef.label });
      if (optDef.value === currentEffort) opt.selected = true;
      effortSelect.appendChild(opt);
    }

    const modelPicker = el('select', { className: 'vw-select vw-mono', hidden: fetchedModels.length === 0 });
    const populateModelPicker = () => {
      const mFrag = document.createDocumentFragment();
      mFrag.appendChild(el('option', { value: '', textContent: `— Select from ${fetchedModels.length} engine models —` }));
      for (const m of fetchedModels) {
        const id = typeof m === 'string' ? m : (m.id || m.name || '');
        if (!id) continue;
        const opt = el('option', { value: id, textContent: id });
        if (id === modelInput.value) opt.selected = true;
        mFrag.appendChild(opt);
      }
      modelPicker.replaceChildren(mFrag);
      modelPicker.hidden = fetchedModels.length === 0;
    };
    populateModelPicker();
    modelPicker.addEventListener('change', () => {
      if (modelPicker.value) {
        modelInput.value = modelPicker.value;
      }
    });

    const secretKeySelect = el('select', { className: 'vw-select vw-mono' });
    for (const slot of SECRET_SLOTS) {
      const opt = el('option', { value: slot.key, textContent: `${slot.label}` });
      if (slot.key === providerMeta.secretKey) opt.selected = true;
      secretKeySelect.appendChild(opt);
    }

    providerSelect.addEventListener('change', () => {
      currentProvider = providerSelect.value;
      const meta = PROVIDERS.find((p) => p.id === currentProvider) || PROVIDERS[0];
      updateActiveRouteBadge(currentProvider);
      baseUrlInput.placeholder = `${meta.defaultUrl} (leave blank for CLI default)`;
      modelInput.value = getStoredModelForProvider(currentProvider);
      modelInput.placeholder = meta.defaultModel || 'model-id';
      if (meta.secretKey) {
        secretKeySelect.value = meta.secretKey;
      }
    });

    const fetchModelsBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-sm vw-btn-cyan',
      textContent: 'List Engine Models',
      onClick: async () => {
        fetchModelsBtn.disabled = true;
        fetchModelsBtn.textContent = 'Probing…';
        try {
          const res = await api.listModels({
            provider: providerSelect.value,
            base_url: baseUrlInput.value.trim(),
          });
          fetchedModels = unwrapArray(res, 'models', 'data', 'items');
          populateModelPicker();
          showToast(`Loaded ${fetchedModels.length} curated CLI models`, 'success');
        } catch (err) {
          showToast(err.message || 'Model lookup failed', 'error');
        } finally {
          fetchModelsBtn.disabled = false;
          fetchModelsBtn.textContent = 'List Engine Models';
        }
      },
    });

    const saveConnBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-sm vw-btn-primary',
      textContent: 'Save Engine Config',
      onClick: async () => {
        const pid = providerSelect.value;
        const chosenModel = modelInput.value.trim();
        const chosenUrl = baseUrlInput.value.trim();
        const chosenSandbox = sandboxSelect.value || 'read-only';
        const chosenEffort = effortSelect.value || '';

        const nextOai = {
          ...(store.settings.oai_settings || {}),
          chat_completion_source: pid,
          custom_url: (pid === 'custom' || pid === 'ollama') ? chosenUrl : (store.settings.oai_settings?.custom_url || ''),
          reverse_proxy: (pid !== 'custom' && pid !== 'ollama') ? chosenUrl : (store.settings.oai_settings?.reverse_proxy || ''),
          codex_sandbox: chosenSandbox,
          reasoning_effort: chosenEffort,
        };
        if (pid === 'anthropic' || pid === 'claude-cli') nextOai.claude_model = chosenModel;
        else if (pid === 'grok-cli') nextOai.grok_model = chosenModel;
        else if (pid === 'agy-cli' || pid === 'google') nextOai.google_model = chosenModel;
        else if (pid === 'openrouter') nextOai.openrouter_model = chosenModel;
        else if (pid === 'deepseek') nextOai.deepseek_model = chosenModel;
        else if (pid === 'custom' || pid === 'ollama') nextOai.custom_model = chosenModel;
        else if (pid === 'codex') {
          nextOai.codex_model = chosenModel;
          nextOai.openai_model = chosenModel;
        } else {
          nextOai.openai_model = chosenModel;
        }

        try {
          const updated = await api.patchSettings({
            provider: pid,
            model: chosenModel,
            base_url: chosenUrl,
            sandbox: chosenSandbox,
            reasoning_effort: chosenEffort,
            oai_settings: nextOai,
          });
          store.settings = updated && typeof updated === 'object'
            ? { ...store.settings, ...updated }
            : {
                ...store.settings,
                provider: pid,
                model: chosenModel,
                base_url: chosenUrl,
                sandbox: chosenSandbox,
                reasoning_effort: chosenEffort,
                oai_settings: nextOai,
              };
          emitState('settings');
          const meta = PROVIDERS.find((p) => p.id === pid) || PROVIDERS[0];
          showToast(`Saved (${pid} → ${meta.engine} CLI · ${chosenModel || 'default'})`, 'success');
        } catch (err) {
          showToast(err.message || 'Failed to save engine config', 'error');
        }
      },
    });

    frag.appendChild(
      el(
        'div',
        { className: 'vw-card vw-field' },
        el('div', { className: 'vw-section-title' }, el('span', { textContent: 'CLI Execution Routing' }), saveConnBtn),
        el(
          'div',
          { className: 'vw-field' },
          el('div', { className: 'vw-field-label' }, el('span', { textContent: 'Provider Profile' }), activeRouteBadge),
          providerSelect,
        ),
        el(
          'div',
          { className: 'vw-field' },
          el('div', { className: 'vw-field-label' }, el('span', { textContent: 'Model ID' }), fetchModelsBtn),
          modelInput,
          modelPicker,
        ),
        el(
          'div',
          { className: 'vw-field' },
          el('label', { className: 'vw-field-label', textContent: 'Codex Sandbox Policy' }),
          sandboxSelect,
        ),
        el(
          'div',
          { className: 'vw-field' },
          el('label', { className: 'vw-field-label', textContent: 'Codex Reasoning Effort' }),
          effortSelect,
        ),
        el(
          'div',
          { className: 'vw-field' },
          el('label', { className: 'vw-field-label', textContent: 'Custom Base URL (Optional CLI Env Override)' }),
          baseUrlInput,
          el('div', {
            className: 'vw-field-hint',
            textContent: 'Injected strictly into the child CLI process environment when overriding default CLI auth.',
          }),
        ),
      ),
    );

    // 2. Server-Side Masked Secrets Vault (/api/v1/secrets)
    const secretValueInput = el('input', {
      type: 'password',
      className: 'vw-input vw-mono',
      autocomplete: 'off',
      spellcheck: false,
      placeholder: 'Optional API key override (stored server-side only, never in browser storage)',
    });

    const saveSecretBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-sm vw-btn-primary',
      textContent: 'Store Key',
      onClick: async () => {
        const key = secretKeySelect.value;
        const val = secretValueInput.value.trim();
        if (!val) {
          showToast('Enter an API key first', 'warn');
          return;
        }
        try {
          await api.setSecret(key, val, key);
          secretValueInput.value = '';
          const refreshed = await api.getSecrets();
          store.secrets = normalizeSecretsList(refreshed);
          emitState('secrets');
          showToast(`Stored masked override key for ${key}`, 'success');
        } catch (err) {
          showToast(err.message || 'Failed to store API key', 'error');
        }
      },
    });

    const secretsListEl = el('div', { className: 'vw-field' });
    const renderSecretsList = () => {
      const sFrag = document.createDocumentFragment();
      if (!store.secrets || store.secrets.length === 0) {
        sFrag.appendChild(
          el('div', {
            className: 'vw-field-hint',
            textContent: 'No override keys stored — local CLI OAuth/login sessions will be used directly.',
          }),
        );
      } else {
        for (const item of store.secrets) {
          sFrag.appendChild(
            el(
              'div',
              { className: 'vw-secret-row' },
              el(
                'div',
                { style: { 'min-width': '0', overflow: 'hidden' } },
                el(
                  'div',
                  { className: 'vw-row-wrap' },
                  el('span', { textContent: item.key }),
                  item.source ? el('span', { className: 'vw-pill', textContent: item.source }) : null,
                ),
                el('div', { className: 'vw-field-hint', textContent: item.masked || '••••••••' }),
              ),
              el('button', {
                type: 'button',
                className: 'vw-btn vw-btn-xs vw-btn-danger',
                textContent: 'Remove',
                onClick: async () => {
                  const ok = await showConfirm({
                    title: 'Delete Stored Override Key',
                    message: `Remove "${item.key}" from server secrets.json?`,
                    confirmText: 'Remove Key',
                    danger: true,
                  });
                  if (!ok) return;
                  try {
                    await api.deleteSecret(item.key);
                    const refreshed = await api.getSecrets();
                    store.secrets = normalizeSecretsList(refreshed);
                    emitState('secrets');
                    showToast(`Removed ${item.key}`, 'info');
                  } catch (err) {
                    showToast(err.message || 'Delete failed', 'error');
                  }
                },
              }),
            ),
          );
        }
      }
      secretsListEl.replaceChildren(sFrag);
    };
    renderSecretsList();

    frag.appendChild(
      el(
        'div',
        { className: 'vw-card vw-field' },
        el('div', { className: 'vw-section-title' }, el('span', { textContent: 'CLI Env Override Keys (Masked)' }), saveSecretBtn),
        el('div', {
          className: 'vw-field-hint',
          textContent: 'Optional: stored exclusively in server secrets.json (0600) and injected strictly into child CLI env when overriding your default CLI login.',
        }),
        el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Secret Slot' }), secretKeySelect),
        el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'API Key Value' }), secretValueInput),
        secretsListEl,
      ),
    );

    // 3. User Persona Card
    const personaNameInput = el('input', {
      type: 'text',
      className: 'vw-input',
      value: getUserName(),
      placeholder: 'User',
    });
    const personaDescInput = el('textarea', {
      className: 'vw-textarea',
      rows: 4,
      value: getUserPersona(),
      placeholder: 'Describe {{user}} appearance, background, and role…',
    });

    const savePersonaBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-sm vw-btn-accent',
      textContent: 'Save Persona',
      onClick: async () => {
        const name1 = personaNameInput.value.trim() || 'User';
        const personaDesc = personaDescInput.value;
        const nextPowerUser = {
          ...(store.settings.power_user || {}),
          persona_description: personaDesc,
        };
        try {
          const updated = await api.patchSettings({
            name1,
            username: name1,
            persona_description: personaDesc,
            power_user: nextPowerUser,
          });
          store.settings = updated && typeof updated === 'object'
            ? { ...store.settings, ...updated }
            : { ...store.settings, name1, username: name1, persona_description: personaDesc, power_user: nextPowerUser };
          emitState('settings');
          showToast(`Persona saved as "${name1}"`, 'success');
        } catch (err) {
          showToast(err.message || 'Failed to save persona', 'error');
        }
      },
    });

    frag.appendChild(
      el(
        'div',
        { className: 'vw-card vw-field' },
        el('div', { className: 'vw-section-title' }, el('span', { textContent: 'User Persona ({{user}})' }), savePersonaBtn),
        el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Display Name' }), personaNameInput),
        el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Persona Description' }), personaDescInput),
      ),
    );

    rightPane.replaceChildren(frag);
  }

  const unsubs = [
    onState('presets', renderPresetList),
    onState('secrets', renderConnectionAndSecretsPane),
    onState('engines', renderConnectionAndSecretsPane),
    onState('settings', () => {
      renderPresetList();
    }),
  ];

  renderPresetList();
  renderConnectionAndSecretsPane();
  refreshEngineStatus(true);
  if (selectedPresetName && store.presets.includes(selectedPresetName)) {
    openPreset(selectedPresetName);
  } else if (store.presets.length > 0) {
    openPreset(store.presets[0]);
  } else {
    renderPresetEditor();
  }

  return {
    root,
    refresh: () => {
      renderPresetList();
      renderConnectionAndSecretsPane();
    },
    destroy: () => {
      for (const fn of unsubs) fn();
    },
  };
}

/**
 * Normalizes /api/v1/secrets response whether returned as an array or object map.
 * @param {any} raw
 * @returns {Array<{ key: string, masked: string, label?: string }>}
 */
export function normalizeSecretsList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((item) => ({
      key: String(item.key || item.name || ''),
      masked: String(item.masked || item.value || '••••••••'),
      label: String(item.label || ''),
      source: String(item.source || ''),
    })).filter((x) => x.key);
  }
  const source = raw.secrets && typeof raw.secrets === 'object' ? raw.secrets : raw;
  if (Array.isArray(source)) return normalizeSecretsList(source);
  if (typeof source === 'object') {
    const out = [];
    for (const [k, v] of Object.entries(source)) {
      if (Array.isArray(v)) {
        for (const entry of v) {
          out.push({
            key: k,
            masked: String(entry?.masked || entry?.value || '••••••••'),
            label: String(entry?.label || ''),
          });
        }
      } else if (typeof v === 'string') {
        out.push({ key: k, masked: v });
      } else if (v && typeof v === 'object') {
        out.push({
          key: String(v.key || k),
          masked: String(v.masked || v.value || '••••••••'),
          label: String(v.label || ''),
        });
      }
    }
    return out;
  }
  return [];
}
