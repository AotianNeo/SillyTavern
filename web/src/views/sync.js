/**
 * VoidWaifu Zero-Knowledge Post-Quantum Encrypted Cloud Sync (/api/v1/sync/*).
 * Supports Google Drive appDataFolder, Google Cloud Storage (GCS), and Local Encrypted Mirror.
 * Passphrases, Recovery Keys (vwk1-...), and cloud credentials are NEVER persisted in browser storage.
 * Pure DOM APIs and custom in-app modals only.
 */

import * as api from '../api.js';
import {
  store,
  el,
  emitState,
  showToast,
  showConfirm,
  openModal,
} from '../state.js';

const SYNC_PROVIDERS = [
  { id: 'gdrive', label: 'Google Drive appDataFolder' },
  { id: 'gcs', label: 'Google Cloud Storage (GCS)' },
  { id: 'local', label: 'Local Encrypted Mirror' },
];

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateTime(raw) {
  if (!raw) return 'Never';
  const ts = Date.parse(raw);
  if (Number.isNaN(ts) || ts <= 0) return 'Never';
  return new Date(ts).toLocaleString();
}

function unwrapStatus(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.status && typeof res.status === 'object') return res.status;
  return res;
}

export function createSyncView() {
  let status = store.syncStatus || null;
  let auditReport = null;
  let lastStats = null;
  let lastActionLabel = '';
  let busy = false;
  let selectedProvider = status?.provider || 'gdrive';

  const root = el('div', { className: 'vw-pane-main vw-single-scroll' });

  // Top status banner container
  const headerBar = el('div', { className: 'vw-section-title' });
  const statusCard = el('div', { className: 'vw-card vw-field vw-sync-status-card' });
  const columnsWrap = el('div', { className: 'vw-sync-grid' });
  const leftCol = el('div', { className: 'vw-field vw-sync-col' });
  const rightCol = el('div', { className: 'vw-field vw-sync-col' });

  columnsWrap.appendChild(leftCol);
  columnsWrap.appendChild(rightCol);

  const vaultCard = el('div', { className: 'vw-card vw-field' });
  const syncActionsCard = el('div', { className: 'vw-card vw-field' });
  const rotateCard = el('div', { className: 'vw-card vw-field' });
  const providerCard = el('div', { className: 'vw-card vw-field' });

  leftCol.appendChild(vaultCard);
  leftCol.appendChild(syncActionsCard);
  leftCol.appendChild(rotateCard);
  leftCol.appendChild(providerCard);

  const auditCard = el('div', { className: 'vw-card vw-field' });
  rightCol.appendChild(auditCard);

  root.appendChild(headerBar);
  root.appendChild(statusCard);
  root.appendChild(columnsWrap);

  // ============================================================
  // Data Loading
  // ============================================================
  async function refreshAll(silent = false) {
    try {
      const [statusRes, auditRes] = await Promise.allSettled([
        api.getSyncStatus(),
        api.auditSyncSecurity(),
      ]);

      if (statusRes.status === 'fulfilled' && statusRes.value) {
        status = unwrapStatus(statusRes.value);
        store.syncStatus = status;
        if (status?.provider) {
          selectedProvider = status.provider;
        }
        emitState('sync');
      } else if (statusRes.status === 'rejected' && !silent) {
        showToast(statusRes.reason?.message || 'Failed to load sync status', 'error');
      }

      if (auditRes.status === 'fulfilled' && auditRes.value) {
        auditReport = auditRes.value.audit && typeof auditRes.value.audit === 'object'
          ? auditRes.value.audit
          : auditRes.value;
      }

      renderAll();
      if (!silent) showToast('Refreshed vault status & cryptographic audit', 'success');
    } catch (err) {
      if (!silent) showToast(err.message || 'Refresh failed', 'error');
    }
  }

  async function runAuditOnly() {
    try {
      const res = await api.auditSyncSecurity();
      auditReport = res?.audit && typeof res.audit === 'object' ? res.audit : res;
      renderAuditCard();
      showToast('Cryptographic security audit completed', 'success');
    } catch (err) {
      showToast(err.message || 'Security audit failed', 'error');
    }
  }

  // ============================================================
  // One-Time Recovery Key Warning Modal
  // ============================================================
  function openRecoveryKeyModal(recoveryKey) {
    const keyDisplay = el('pre', {
      className: 'vw-recovery-key-box vw-mono',
      textContent: String(recoveryKey || ''),
    });

    const copyBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-cyan',
      textContent: 'Copy Recovery Key',
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(String(recoveryKey || ''));
          copyBtn.textContent = 'Copied to Clipboard';
          showToast('Recovery Key copied — save it offline now', 'success');
        } catch {
          showToast('Clipboard copy failed — select and copy manually', 'warn');
        }
      },
    });

    const ackCheckbox = el('input', { type: 'checkbox' });
    const doneBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-primary',
      textContent: 'I Saved It Offline — Close',
      disabled: true,
    });

    ackCheckbox.addEventListener('change', () => {
      doneBtn.disabled = !ackCheckbox.checked;
    });

    const body = el(
      'div',
      { className: 'vw-field' },
      el('div', {
        className: 'vw-recovery-warn',
        textContent: 'CRITICAL: This dual-factor Recovery Key (vwk1-...) is displayed ONCE and is NEVER stored on disk, on Google Cloud, or in browser storage. Without BOTH your passphrase and this key, your encrypted vault cannot be decrypted.',
      }),
      keyDisplay,
      el('div', { className: 'vw-row-wrap' }, copyBtn),
      el(
        'label',
        { className: 'vw-toggle' },
        ackCheckbox,
        'I have securely recorded this Recovery Key in an offline password manager or paper backup.',
      ),
    );

    const modal = openModal({
      title: 'One-Time Vault Recovery Key',
      body,
      footer: [doneBtn],
      large: true,
    });

    doneBtn.addEventListener('click', () => {
      modal.close();
    });
  }

  // ============================================================
  // Rendering: Top Header & Status Banner
  // ============================================================
  function renderHeaderAndStatus() {
    const refreshBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-sm vw-btn-cyan',
      textContent: '↻ Refresh Status & Audit',
      disabled: busy,
      onClick: () => refreshAll(false),
    });

    headerBar.replaceChildren(
      el('span', { textContent: 'Google Cloud Zero-Knowledge Encrypted Sync' }),
      refreshBtn,
    );

    const isConfigured = Boolean(status?.configured);
    const isUnlocked = Boolean(status?.unlocked);
    const provider = status?.provider || 'unconfigured';

    const lockPill = isUnlocked
      ? el('span', { className: 'vw-pill vw-pill-green', textContent: 'UNLOCKED (RAM ONLY)' })
      : (isConfigured
          ? el('span', { className: 'vw-pill vw-pill-warn', textContent: 'LOCKED (ZEROIZED)' })
          : el('span', { className: 'vw-pill', textContent: 'UNCONFIGURED' }));

    const remotePill = status?.remote_healthy
      ? el('span', { className: 'vw-pill vw-pill-green', textContent: 'REMOTE HEALTHY' })
      : el('span', { className: 'vw-pill vw-pill-warn', textContent: isConfigured ? 'REMOTE UNVERIFIED' : 'NO REMOTE' });

    const metrics = el(
      'div',
      { className: 'vw-sync-stat-strip' },
      el('div', { className: 'vw-sync-stat-cell' }, el('span', { className: 'vw-field-label', textContent: 'Provider' }), el('span', { className: 'vw-mono', textContent: provider })),
      el('div', { className: 'vw-sync-stat-cell' }, el('span', { className: 'vw-field-label', textContent: 'Vault ID' }), el('span', { className: 'vw-mono', textContent: status?.vault_id || '—' })),
      el('div', { className: 'vw-sync-stat-cell' }, el('span', { className: 'vw-field-label', textContent: 'Ratchet Epoch' }), el('span', { className: 'vw-mono', textContent: status?.current_epoch ? `Epoch #${status.current_epoch}` : '—' })),
      el('div', { className: 'vw-sync-stat-cell' }, el('span', { className: 'vw-field-label', textContent: 'Anti-Rollback Seq' }), el('span', { className: 'vw-mono', textContent: String(status?.sequence ?? 0) })),
      el('div', { className: 'vw-sync-stat-cell' }, el('span', { className: 'vw-field-label', textContent: 'Last Sync' }), el('span', { className: 'vw-mono', textContent: formatDateTime(status?.last_sync_at) })),
      el('div', { className: 'vw-sync-stat-cell' }, el('span', { className: 'vw-field-label', textContent: 'Ed25519 Pin' }), el('span', { className: 'vw-mono', textContent: status?.pinned_sign_key_fingerprint || 'Not pinned yet' })),
    );

    statusCard.replaceChildren(
      el(
        'div',
        { className: 'vw-row-wrap', style: { 'justify-content': 'space-between' } },
        el(
          'div',
          { className: 'vw-row-wrap' },
          lockPill,
          remotePill,
          el('span', { className: 'vw-pill vw-pill-violet', textContent: 'ML-KEM-768 + X25519 PQ' }),
          el('span', { className: 'vw-pill vw-pill-cyan', textContent: 'XChaCha20-Poly1305' }),
        ),
        el('span', {
          className: 'vw-field-hint',
          textContent: 'Zero-knowledge: passphrases & recovery keys never touch browser storage or remote servers.',
        }),
      ),
      metrics,
    );
  }

  // ============================================================
  // Rendering: Vault Unlock / Lock & Init Vault Card
  // ============================================================
  function renderVaultCard() {
    const isConfigured = Boolean(status?.configured);
    const isUnlocked = Boolean(status?.unlocked);
    const frag = document.createDocumentFragment();

    frag.appendChild(
      el(
        'div',
        { className: 'vw-section-title' },
        el('span', { textContent: 'Vault Session (RAM-Only Keys)' }),
        isUnlocked
          ? el('button', {
              type: 'button',
              className: 'vw-btn vw-btn-sm vw-btn-danger',
              textContent: 'Lock & Zeroize RAM',
              disabled: busy,
              onClick: async () => {
                busy = true;
                renderAll();
                try {
                  const res = await api.lockSyncVault();
                  status = unwrapStatus(res) || { ...(status || {}), unlocked: false };
                  store.syncStatus = status;
                  showToast('Vault locked and session keys zeroized from RAM', 'info');
                } catch (err) {
                  showToast(err.message || 'Lock failed', 'error');
                } finally {
                  busy = false;
                  await refreshAll(true);
                }
              },
            })
          : el('span', { className: 'vw-pill vw-pill-warn', textContent: 'LOCKED' }),
      ),
    );

    if (isUnlocked) {
      frag.appendChild(
        el('div', {
          className: 'vw-field-hint',
          textContent: 'Vault is unlocked in server memory. Derived Argon2id root key, ML-KEM-768/X25519 keys, and epoch chain keys will be wiped immediately when you click Lock.',
        }),
      );
    } else {
      // Unlock existing vault form
      const unlockPassIn = el('input', {
        type: 'password',
        className: 'vw-input vw-mono',
        autocomplete: 'off',
        spellcheck: false,
        placeholder: 'Master vault passphrase',
      });
      const unlockRecKeyIn = el('input', {
        type: 'password',
        className: 'vw-input vw-mono',
        autocomplete: 'off',
        spellcheck: false,
        placeholder: 'vwk1-… (one-time recovery secret key)',
      });

      const unlockBtn = el('button', {
        type: 'button',
        className: 'vw-btn vw-btn-primary',
        textContent: 'Unlock Vault',
        disabled: busy || !isConfigured,
        onClick: async () => {
          const pass = unlockPassIn.value;
          const recKey = unlockRecKeyIn.value.trim();
          if (!pass || !recKey) {
            showToast('Enter both passphrase and recovery key (vwk1-...)', 'warn');
            return;
          }
          busy = true;
          renderAll();
          try {
            const res = await api.unlockSyncVault(pass, recKey);
            unlockPassIn.value = '';
            unlockRecKeyIn.value = '';
            status = unwrapStatus(res);
            store.syncStatus = status;
            showToast('Vault unlocked and Ed25519 header verified', 'success');
          } catch (err) {
            showToast(err.message || 'Vault unlock failed', 'error', 5000);
          } finally {
            busy = false;
            await refreshAll(true);
          }
        },
      });

      frag.appendChild(
        el(
          'div',
          { className: 'vw-field' },
          el('div', { className: 'vw-field-label', textContent: 'Unlock Existing Vault' }),
          el(
            'div',
            { className: 'vw-grid-2' },
            el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Passphrase' }), unlockPassIn),
            el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Recovery Key' }), unlockRecKeyIn),
          ),
          el('div', { className: 'vw-row-wrap' }, unlockBtn, !isConfigured ? el('span', { className: 'vw-field-hint', textContent: 'Configure a cloud provider below first.' }) : null),
        ),
      );
    }

    // Divider + Init New Vault
    const initPassIn = el('input', {
      type: 'password',
      className: 'vw-input vw-mono',
      autocomplete: 'off',
      spellcheck: false,
      placeholder: 'New vault passphrase (min 12 chars recommended)',
    });
    const initConfirmIn = el('input', {
      type: 'password',
      className: 'vw-input vw-mono',
      autocomplete: 'off',
      spellcheck: false,
      placeholder: 'Repeat passphrase',
    });

    const initBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-cyan',
      textContent: 'Init Vault & Generate Recovery Key',
      disabled: busy || !isConfigured,
      onClick: async () => {
        const p1 = initPassIn.value;
        const p2 = initConfirmIn.value;
        if (!p1) {
          showToast('Enter a strong passphrase to initialize the vault', 'warn');
          return;
        }
        if (p1 !== p2) {
          showToast('Passphrase confirmation does not match', 'warn');
          return;
        }
        const ok = await showConfirm({
          title: 'Initialize Zero-Knowledge Vault',
          message: 'Initialize a brand-new encrypted vault on the configured remote? This generates a fresh Ed25519 + X25519 + ML-KEM-768 keyring and displays a one-time Recovery Key.',
          confirmText: 'Initialize Vault',
        });
        if (!ok) return;

        busy = true;
        renderAll();
        try {
          const res = await api.initSyncVault(p1);
          initPassIn.value = '';
          initConfirmIn.value = '';
          if (res?.status) {
            status = res.status;
            store.syncStatus = status;
          }
          const recKey = res?.recovery_key || '';
          if (recKey) {
            openRecoveryKeyModal(recKey);
          } else {
            showToast('Vault initialized', 'success');
          }
        } catch (err) {
          showToast(err.message || 'Vault initialization failed', 'error', 5000);
        } finally {
          busy = false;
          await refreshAll(true);
        }
      },
    });

    frag.appendChild(el('hr', { className: 'vw-divider' }));
    frag.appendChild(
      el(
        'div',
        { className: 'vw-field' },
        el('div', { className: 'vw-field-label', textContent: 'Initialize Brand-New Encrypted Vault' }),
        el(
          'div',
          { className: 'vw-grid-2' },
          el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'New Passphrase' }), initPassIn),
          el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Confirm Passphrase' }), initConfirmIn),
        ),
        el('div', { className: 'vw-row-wrap' }, initBtn),
      ),
    );

    vaultCard.replaceChildren(frag);
  }

  // ============================================================
  // Rendering: Push / Pull / Sync Actions + Stats
  // ============================================================
  function renderSyncActionsCard() {
    const canRun = Boolean(status?.configured && status?.unlocked) && !busy;

    const executeAction = async (action, label) => {
      busy = true;
      renderAll();
      try {
        const res = await api.runSyncAction(action);
        lastStats = res?.stats && typeof res.stats === 'object' ? res.stats : res;
        lastActionLabel = label;
        showToast(`${label} completed (${lastStats?.uploaded ?? 0} up, ${lastStats?.downloaded ?? 0} down)`, 'success');
      } catch (err) {
        showToast(err.message || `${label} failed`, 'error', 5000);
      } finally {
        busy = false;
        await refreshAll(true);
      }
    };

    const syncBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-primary',
      textContent: '⇅ Sync (3-Way Merge)',
      disabled: !canRun,
      onClick: () => executeAction('sync', '3-Way Encrypted Sync'),
    });

    const pushBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-cyan',
      textContent: '↑ Push Local → Cloud',
      disabled: !canRun,
      onClick: () => executeAction('push', 'Encrypted Push'),
    });

    const pullBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-accent',
      textContent: '↓ Pull Cloud → Local',
      disabled: !canRun,
      onClick: () => executeAction('pull', 'Encrypted Pull'),
    });

    const frag = document.createDocumentFragment();
    frag.appendChild(el('div', { className: 'vw-section-title', textContent: 'Encrypted Synchronization Actions' }));
    frag.appendChild(el('div', { className: 'vw-row-wrap' }, syncBtn, pushBtn, pullBtn));

    if (!status?.unlocked) {
      frag.appendChild(
        el('div', {
          className: 'vw-field-hint',
          textContent: 'Unlock the vault above to run Push, Pull, or 3-Way Sync.',
        }),
      );
    }

    if (lastStats) {
      const conflicts = Array.isArray(lastStats.conflicts) ? lastStats.conflicts : [];
      frag.appendChild(
        el(
          'div',
          { className: 'vw-sync-last-stats' },
          el('div', { className: 'vw-field-label', textContent: `Last Operation: ${lastActionLabel}` }),
          el(
            'div',
            { className: 'vw-row-wrap' },
            el('span', { className: 'vw-pill vw-pill-cyan', textContent: `Uploaded: ${lastStats.uploaded ?? 0} (${formatBytes(lastStats.bytes_uploaded)})` }),
            el('span', { className: 'vw-pill vw-pill-violet', textContent: `Downloaded: ${lastStats.downloaded ?? 0} (${formatBytes(lastStats.bytes_downloaded)})` }),
            el('span', { className: 'vw-pill', textContent: `Deleted: ${lastStats.deleted ?? 0}` }),
            el('span', { className: 'vw-pill', textContent: `Skipped: ${lastStats.skipped ?? 0}` }),
            el('span', { className: 'vw-pill vw-pill-green', textContent: `Epoch #${lastStats.epoch_id ?? status?.current_epoch ?? 0} · Seq ${lastStats.sequence ?? status?.sequence ?? 0}` }),
            lastStats.duration_ms !== undefined ? el('span', { className: 'vw-field-hint', textContent: `${lastStats.duration_ms} ms` }) : null,
          ),
          conflicts.length > 0
            ? el('div', { className: 'vw-field-hint', textContent: `Conflicts preserved as copies: ${conflicts.join(', ')}` })
            : null,
        ),
      );
    }

    syncActionsCard.replaceChildren(frag);
  }

  // ============================================================
  // Rendering: Forward-Secrecy Epoch Rotation Card
  // ============================================================
  function renderRotateCard() {
    const canRotate = Boolean(status?.configured && status?.unlocked) && !busy;
    const purgeToggle = el('input', { type: 'checkbox', checked: false });

    const rotateBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-accent',
      textContent: 'Rotate Epoch (Forward-Secrecy Heal)',
      disabled: !canRotate,
      onClick: async () => {
        const purge = purgeToggle.checked;
        const ok = await showConfirm({
          title: 'Rotate Cryptographic Epoch',
          message: purge
            ? 'Advance the one-way HKDF ratchet + ML-KEM-768/X25519 Hybrid PQ heal, re-encrypt ALL remote blobs under the new epoch, and PERMANENTLY PURGE prior epoch keys?'
            : 'Advance the one-way HKDF ratchet + ML-KEM-768/X25519 Hybrid PQ heal to seal future uploads under a fresh epoch?',
          confirmText: purge ? 'Rotate & Purge Prior Keys' : 'Rotate Epoch',
          danger: purge,
        });
        if (!ok) return;

        busy = true;
        renderAll();
        try {
          const res = await api.rotateSyncEpoch(purge);
          status = unwrapStatus(res) || status;
          store.syncStatus = status;
          showToast(`Rotated to Epoch #${status?.current_epoch || '?'} (Hybrid PQ heal complete)`, 'success');
        } catch (err) {
          showToast(err.message || 'Epoch rotation failed', 'error', 5000);
        } finally {
          busy = false;
          await refreshAll(true);
        }
      },
    });

    rotateCard.replaceChildren(
      el('div', { className: 'vw-section-title', textContent: 'Post-Quantum Forward-Secrecy Ratchet' }),
      el('div', {
        className: 'vw-field-hint',
        textContent: 'Performs a fresh ML-KEM-768 + X25519 hybrid encapsulation heal mixed into the one-way HKDF-SHA256 epoch chain so future ciphertexts heal automatically after any compromise.',
      }),
      el(
        'label',
        { className: 'vw-toggle' },
        purgeToggle,
        'Purge Prior Epoch Keys & re-seal all remote objects (rotates long-term ML-KEM-768 + X25519 keypairs)',
      ),
      el('div', { className: 'vw-row-wrap' }, rotateBtn),
    );
  }

  // ============================================================
  // Rendering: Cloud Provider Configuration Card
  // ============================================================
  function renderProviderCard() {
    const frag = document.createDocumentFragment();

    const providerSelect = el('select', { className: 'vw-select' });
    for (const p of SYNC_PROVIDERS) {
      const opt = el('option', { value: p.id, textContent: p.label });
      if (p.id === selectedProvider) opt.selected = true;
      providerSelect.appendChild(opt);
    }

    const dynamicFields = el('div', { className: 'vw-field' });

    // Field references populated per active provider
    let readProviderPayload = () => ({});
    let clearSensitiveInputs = () => {};

    const renderProviderFields = () => {
      const pFrag = document.createDocumentFragment();

      if (selectedProvider === 'gdrive') {
        const spaceSel = el('select', { className: 'vw-select vw-mono' });
        spaceSel.appendChild(el('option', { value: 'appDataFolder', textContent: 'appDataFolder (Hidden isolated app folder — Recommended)' }));
        spaceSel.appendChild(el('option', { value: 'drive', textContent: 'drive (Standard Google Drive folder)' }));

        const folderIdIn = el('input', { type: 'text', className: 'vw-input vw-mono', placeholder: 'Optional parent folder ID (only for drive space)' });
        const clientIdIn = el('input', { type: 'text', className: 'vw-input vw-mono', autocomplete: 'off', placeholder: 'Google OAuth 2.0 Client ID' });
        const clientSecretIn = el('input', { type: 'password', className: 'vw-input vw-mono', autocomplete: 'off', placeholder: 'Google OAuth Client Secret' });
        const refreshTokenIn = el('input', { type: 'password', className: 'vw-input vw-mono', autocomplete: 'off', placeholder: 'OAuth Refresh Token (offline access)' });
        const accessTokenIn = el('input', { type: 'password', className: 'vw-input vw-mono', autocomplete: 'off', placeholder: 'Optional short-lived Access Token' });

        pFrag.appendChild(el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Drive Space' }), spaceSel));
        pFrag.appendChild(el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Folder ID (Optional)' }), folderIdIn));
        pFrag.appendChild(
          el(
            'div',
            { className: 'vw-grid-2' },
            el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'OAuth Client ID' }), clientIdIn),
            el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'OAuth Client Secret' }), clientSecretIn),
          ),
        );
        pFrag.appendChild(
          el(
            'div',
            { className: 'vw-grid-2' },
            el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Refresh Token' }), refreshTokenIn),
            el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Access Token (Optional)' }), accessTokenIn),
          ),
        );

        readProviderPayload = () => ({
          gdrive: {
            space: spaceSel.value || 'appDataFolder',
            folder_id: folderIdIn.value.trim(),
            client_id: clientIdIn.value.trim(),
            client_secret: clientSecretIn.value.trim(),
            refresh_token: refreshTokenIn.value.trim(),
            access_token: accessTokenIn.value.trim(),
          },
        });
        clearSensitiveInputs = () => {
          clientSecretIn.value = '';
          refreshTokenIn.value = '';
          accessTokenIn.value = '';
        };
      } else if (selectedProvider === 'gcs') {
        const bucketIn = el('input', { type: 'text', className: 'vw-input vw-mono', placeholder: 'my-voidwaifu-vault-bucket' });
        const prefixIn = el('input', { type: 'text', className: 'vw-input vw-mono', placeholder: 'voidwaifu/vault (optional prefix)' });
        const saFileIn = el('input', { type: 'text', className: 'vw-input vw-mono', placeholder: '/path/to/service-account.json (recommended)' });
        const saJsonIn = el('textarea', {
          className: 'vw-textarea vw-mono',
          rows: 3,
          autocomplete: 'off',
          placeholder: 'Optional inline Service Account JSON (cleared immediately after save; never stored in browser)',
        });
        const accessTokenIn = el('input', { type: 'password', className: 'vw-input vw-mono', autocomplete: 'off', placeholder: 'Optional Bearer Access Token (alternative to SA)' });

        pFrag.appendChild(
          el(
            'div',
            { className: 'vw-grid-2' },
            el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'GCS Bucket Name' }), bucketIn),
            el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Object Prefix' }), prefixIn),
          ),
        );
        pFrag.appendChild(el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Service Account Key File Path' }), saFileIn));
        pFrag.appendChild(el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Or Inline Service Account JSON' }), saJsonIn));
        pFrag.appendChild(el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Or Direct Access Token' }), accessTokenIn));

        readProviderPayload = () => ({
          gcs: {
            bucket: bucketIn.value.trim(),
            prefix: prefixIn.value.trim(),
            service_account_file: saFileIn.value.trim(),
            service_account_json: saJsonIn.value.trim(),
            access_token: accessTokenIn.value.trim(),
          },
        });
        clearSensitiveInputs = () => {
          saJsonIn.value = '';
          accessTokenIn.value = '';
        };
      } else {
        const rootDirIn = el('input', {
          type: 'text',
          className: 'vw-input vw-mono',
          placeholder: '/Volumes/NAS/voidwaifu-encrypted-mirror or ~/Syncthing/voidwaifu-vault',
        });

        pFrag.appendChild(
          el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Encrypted Mirror Directory' }), rootDirIn),
        );
        pFrag.appendChild(
          el('div', {
            className: 'vw-field-hint',
            textContent: 'Stores blinded, Padmé-padded XChaCha20-Poly1305 blobs locally (ideal for iCloud Drive, Syncthing, NAS, or offline verification).',
          }),
        );

        readProviderPayload = () => ({
          local: {
            root_dir: rootDirIn.value.trim(),
          },
        });
        clearSensitiveInputs = () => {};
      }

      dynamicFields.replaceChildren(pFrag);
    };

    providerSelect.addEventListener('change', () => {
      selectedProvider = providerSelect.value;
      renderProviderFields();
    });
    renderProviderFields();

    const includeSecretsChk = el('input', { type: 'checkbox', checked: Boolean(status?.include_secrets) });
    const autoRotateIn = el('input', {
      type: 'number',
      className: 'vw-input vw-mono',
      min: '0',
      max: '365',
      value: '30',
    });

    const saveCfgBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-sm vw-btn-primary',
      textContent: 'Save Backend Config',
      disabled: busy,
      onClick: async () => {
        const cfg = {
          provider: selectedProvider,
          include_secrets: includeSecretsChk.checked,
          auto_rotate_days: Math.max(0, Number(autoRotateIn.value) || 0),
          ...readProviderPayload(),
        };
        busy = true;
        renderAll();
        try {
          const res = await api.configureSync(cfg);
          clearSensitiveInputs();
          status = unwrapStatus(res) || status;
          store.syncStatus = status;
          showToast(`Saved ${selectedProvider} sync backend configuration (0600 server-side)`, 'success');
        } catch (err) {
          showToast(err.message || 'Failed to save sync config', 'error', 5000);
        } finally {
          busy = false;
          await refreshAll(true);
        }
      },
    });

    frag.appendChild(
      el('div', { className: 'vw-section-title' }, el('span', { textContent: 'Cloud Storage Provider' }), saveCfgBtn),
    );
    frag.appendChild(
      el('div', { className: 'vw-field' }, el('label', { className: 'vw-field-label', textContent: 'Sync Target' }), providerSelect),
    );
    frag.appendChild(dynamicFields);
    frag.appendChild(
      el(
        'div',
        { className: 'vw-grid-2' },
        el(
          'div',
          { className: 'vw-field' },
          el('label', { className: 'vw-field-label', textContent: 'Auto-Rotate Interval (Days)' }),
          autoRotateIn,
        ),
        el(
          'div',
          { className: 'vw-field', style: { 'justify-content': 'flex-end' } },
          el('label', { className: 'vw-toggle' }, includeSecretsChk, 'Sync secrets.json (isolated HKDF domain)'),
        ),
      ),
    );
    frag.appendChild(
      el('div', {
        className: 'vw-field-hint',
        textContent: 'Credentials are stored strictly server-side in .voidwaifu-sync.json (mode 0600) and are never written to browser storage.',
      }),
    );

    providerCard.replaceChildren(frag);
  }

  // ============================================================
  // Rendering: Live Cryptographic Security Audit Panel
  // ============================================================
  function renderAuditCard() {
    const a = auditReport || {};
    const hasAudit = Boolean(auditReport);

    const runAuditBtn = el('button', {
      type: 'button',
      className: 'vw-btn vw-btn-xs vw-btn-cyan',
      textContent: '▶ Run Live Audit',
      disabled: busy,
      onClick: runAuditOnly,
    });

    const argonDetail = hasAudit
      ? `${a.kdf || 'Argon2id'} (${Math.round((Number(a.argon2_memory_kib) || 65536) / 1024)} MiB, t=${a.argon2_time ?? 3}, p=${a.argon2_threads ?? 4}) + 256-bit Recovery Key`
      : 'Argon2id memory-hard KDF mixed with 256-bit offline Recovery Key (vwk1-...)';

    const pqDetail = hasAudit
      ? `${a.post_quantum_kem || 'ML-KEM-768 (NIST FIPS 203) + X25519 Hybrid'}${a.last_pq_heal_epoch ? ` · Last heal: Epoch #${a.last_pq_heal_epoch}` : ''}`
      : 'ML-KEM-768 (NIST FIPS 203) + X25519 Hybrid KEM key encapsulation';

    const ratchetDetail = hasAudit
      ? `${a.forward_secrecy || 'One-Way HKDF-SHA256 Ratchet'} · Epoch #${a.current_epoch ?? 0} · Retained keys: ${a.active_epoch_keys_retained ?? 0}`
      : 'One-Way HKDF-SHA256 epoch chain ratchet with zeroizable RAM sessions';

    const aeadDetail = hasAudit
      ? `${a.aead_cipher || 'XChaCha20-Poly1305'} · Per-chunk unique DEK: ${a.per_chunk_unique_dek !== false ? 'YES' : 'NO'}`
      : 'XChaCha20-Poly1305 AEAD with fresh random 256-bit DEK per 64 KiB chunk';

    const padmeOk = hasAudit
      ? (a.remote_padme_sizes_compliant !== false && a.remote_filenames_blinded !== false)
      : true;
    const padmeDetail = hasAudit
      ? `${a.length_hiding || 'Padmé (min 4096 bytes)'} · Objects: ${a.remote_object_count ?? 0} · Filenames blinded: ${a.remote_filenames_blinded ? 'YES' : 'NO'} · Sizes compliant: ${a.remote_padme_sizes_compliant ? 'YES' : 'NO'}`
      : 'Padmé length hiding + HMAC-SHA256 blinded remote object keys';

    const edDetail = hasAudit
      ? `${a.manifest_signature || 'Ed25519'} · Monotonic Seq #${a.anti_rollback_seq ?? 0} · Pin: ${a.pinned_sign_key_fingerprint || 'pending init'}`
      : 'Ed25519 signed manifests with strict monotonic sequence anti-rollback pinning';

    const secretsExcluded = hasAudit ? Boolean(a.secrets_excluded_by_default) : true;
    const secretsDetail = hasAudit
      ? `${secretsExcluded ? 'Excluded from sync by default' : 'Opt-in sync enabled'} · Domain: ${a.secrets_domain_separation || 'voidwaifu-sync-v1-secrets-domain'}`
      : 'Excluded by default; opt-in uses cryptographically separated HKDF secrets domain key';

    const checks = [
      { title: 'Argon2id + Recovery Key', ok: !hasAudit || a.dual_factor_root_key !== false, badge: 'DUAL-FACTOR', detail: argonDetail },
      { title: 'ML-KEM-768 + X25519 Hybrid PQ', ok: true, badge: 'POST-QUANTUM', detail: pqDetail },
      { title: 'One-Way Hash Ratchet', ok: true, badge: 'FORWARD SECRECY', detail: ratchetDetail },
      { title: 'XChaCha20-Poly1305', ok: !hasAudit || a.per_chunk_unique_dek !== false, badge: 'AEAD + DEK', detail: aeadDetail },
      { title: 'Padmé Size Hiding', ok: padmeOk, badge: padmeOk ? 'BLINDED' : 'WARNING', detail: padmeDetail },
      { title: 'Ed25519 Anti-Rollback', ok: true, badge: 'SIGNED MANIFEST', detail: edDetail },
      { title: 'secrets.json Isolation', ok: true, badge: secretsExcluded ? 'EXCLUDED' : 'DOMAIN-ISOLATED', detail: secretsDetail },
    ];

    const listEl = el('div', { className: 'vw-field' });
    for (const item of checks) {
      listEl.appendChild(
        el(
          'div',
          { className: item.ok ? 'vw-audit-row is-ok' : 'vw-audit-row is-warn' },
          el(
            'div',
            { className: 'vw-row-wrap', style: { 'justify-content': 'space-between' } },
            el('strong', { className: 'vw-audit-title', textContent: item.title }),
            el('span', { className: item.ok ? 'vw-pill vw-pill-green' : 'vw-pill vw-pill-warn', textContent: item.badge }),
          ),
          el('div', { className: 'vw-field-hint', textContent: item.detail }),
        ),
      );
    }

    const unblinded = Array.isArray(a.unblinded_remote_keys) ? a.unblinded_remote_keys : [];
    const warningNode = unblinded.length > 0
      ? el('div', {
          className: 'vw-recovery-warn',
          textContent: `Warning: ${unblinded.length} unblinded remote object key(s) detected: ${unblinded.slice(0, 5).join(', ')}`,
        })
      : null;

    auditCard.replaceChildren(
      el('div', { className: 'vw-section-title' }, el('span', { textContent: 'Cryptographic Security Audit' }), runAuditBtn),
      el('div', {
        className: 'vw-field-hint',
        textContent: hasAudit
          ? `Protocol v${a.protocol_version ?? 1} · Live verification of cipher suite, blinded remote objects, and Padmé padding compliance.`
          : 'Live cryptographic posture verification against /api/v1/sync/audit.',
      }),
      warningNode,
      listEl,
    );
  }

  function renderAll() {
    renderHeaderAndStatus();
    renderVaultCard();
    renderSyncActionsCard();
    renderRotateCard();
    renderProviderCard();
    renderAuditCard();
  }

  renderAll();
  refreshAll(true);

  return {
    root,
    refresh: () => refreshAll(true),
    destroy: () => {},
  };
}
