# VoidWaifu

**Pure-Go Multi-Agent Master Engine, Codex/Claude CLI Execution Runtime, Zero-Knowledge Encrypted Cloud Sync & Drop-In PocketAgent Replacement.**

VoidWaifu compiles into a single zero-CGO native binary (`CGO_ENABLED=0`, ~9.5 MB) with an embedded modern Web UI (~44 KiB Brotli, zero jQuery, zero `innerHTML`). It maintains 100% disk compatibility with existing SillyTavern user data (**V2/V3 PNG Character Cards, World Info lorebooks, OpenAI Presets, and `.jsonl` chat logs**) while completely replacing legacy direct HTTP inference with dedicated CLI Agent execution engines.

---

## Core Architecture

### 1. 100% CLI-Engine-Only Inference (Zero Direct HTTP LLM Calls)
All generation requests in VoidWaifu are executed strictly through local CLI agent runtimes—no direct `/chat/completions` or `/messages` HTTP polling loop:

| Configured Provider | Execution Engine | Custom Endpoint / Key Injection |
|---|---|---|
| `openai`, `codex`, `openrouter`, `deepseek`, `custom` | **`codex` CLI** (`codex exec --json --sandbox ... --ephemeral`) | `OPENAI_BASE_URL` / `OPENAI_API_KEY` via child process env only |
| `anthropic`, `claude` | **`claude` CLI** (`claude -p - --output-format stream-json --verbose`) | `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` via child process env only |
| `grok`, `xai` | **`grok` CLI** (`grok --output-format streaming-json`) | `XAI_API_KEY` via child process env only |
| `agy`, `google`, `gemini` | **`agy` CLI** (`agy -p -`) | Native CLI authentication |

Credentials are never passed in `argv` and never exposed to frontend storage.

### 2. Multi-Agent Group Orchestration Engine (`Arena` & `voidwaifu room`)
VoidWaifu acts as the master orchestration hub where multiple heterogeneous agents (`codex`, `claude`, `grok`, `agy`, and SillyTavern character personas) converse with one another in a shared group room:
- **Orchestration Modes**: `round_robin`, `natural` (`@mention` + keyword/talkativeness scoring), `autonomous` (multi-round agent-to-agent debate/collaboration up to 20 rounds), and `manual`.
- **SillyTavern Group Compatibility**: Rooms persist to `data/<user>/groups/*.json` and `data/<user>/group chats/*.jsonl`.
- **Real-Time Streaming**: Live SSE streaming (`POST /api/v1/rooms/{id}/run`) and CLI NDJSON streaming (`voidwaifu room run --json`).

### 3. Headless Execution Engine (`exec` & `rpc`)
Designed for external Agent frameworks and automation pipelines:
- **One-Shot Codex-Style CLI**: `voidwaifu exec --character Seraphina --preset VoidWaifu-CN-Complex-Test --json "Hello!"` emits structured NDJSON events (`engine.started`, `context.loaded`, `turn.started`, `item.delta`, `item.completed`, `session.saved`, `turn.completed`).
- **Persistent JSON-RPC 2.0 Stdio Daemon**: `voidwaifu rpc` supports concurrent requests (`engine.ping`, `engine.info`, `characters.list/get`, `worldinfo.list/get/scan`, `presets.list/get`, `chats.list/get/append`, `prompt.build`, `exec.run` with live `exec/event` streaming notifications).

### 4. Compromise-Resilient Zero-Knowledge Google Cloud Sync (`internal/sync/`)
Full end-to-end encrypted synchronization for **Google Drive (`appDataFolder` or dedicated folder)**, **Google Cloud Storage (GCS)** (pure-Go RS256 Service Account JWT or OAuth2), and **Local Encrypted Mirrors**:
- **Dual-Factor Root Key**: Memory-hard **Argon2id** (64 MiB, 3 iterations, 4 threads) combined with a 256-bit independent **Recovery Secret Key** (`vwk1-...`) via `HKDF-SHA256`. Leaking either factor alone cannot decrypt the vault.
- **Forward Secrecy (One-Way Hash Ratchet)**: Monotonic epoch chain keys advance one-way via `HKDF-SHA256` and immediately zeroize previous chain states—compromising a live device cannot recover prior epochs.
- **Post-Compromise Security (Hybrid Post-Quantum Heal)**: `RotateEpoch` mixes fresh OS CSPRNG entropy with **X25519 + NIST FIPS 203 ML-KEM-768** (`crypto/mlkem`) encapsulation, locking out any previously leaked epoch key from all future syncs.
- **Per-Chunk AEAD + Length Hiding + Blinded Names**: Every chunk uses a unique 256-bit DEK with **`XChaCha20-Poly1305`** (192-bit random nonce), strict AAD binding (`version || domain || epoch || blob || chunk || pathHash`), **Padmé exponential length padding**, and HMAC-blinded remote object IDs (`objects/<hex>.vwenc`).
- **Anti-Rollback Signed Manifests**: Manifests carry monotonic sequence numbers signed with **Ed25519** verified against a locally pinned public key, blocking silent rollback or tampering by a compromised cloud account.
- **Secrets Domain Isolation**: `secrets.json` is excluded by default; when explicitly opted in, it is sealed under an independent HKDF domain (`voidwaifu-secrets-domain-v1`).

### 5. Vendored PocketAgent In-Place Drop-In Upgrade (`vendored/pocketagent/`)
Includes a full vendored integration of [`happy-shine/pocketagent`](https://github.com/happy-shine/pocketagent) (`b9c4b8e`) with **100% backward compatibility** for existing `~/.pocketagent` installations (`config.yaml`, Telegram/Discord bots, sessions, shared memory, cron scheduler, background jobs, dashboard, and `claude` / `codex` / `agy` / `grok` engines), upgraded with:
- Native 5th engine **`voidwaifu`** (`engine: voidwaifu` and `/engine voidwaifu`), connecting Telegram/Discord directly to VoidWaifu characters, World Info, presets, and `.jsonl` history.
- Unified Go supervisor (`voidwaifu pa ...` / `voidwaifu pocketagent ...` + Web UI PocketAgent Bridge) that automatically detects and preserves existing `~/.pocketagent` deployments in place.

### 6. Ultra-Fast Modern Embedded Web UI (`web/`)
- **Zero-Truncation 60 FPS Long Chats**: CSS `content-visibility: auto`, `flex-shrink: 0`, and `@media (hover: hover)` keep thousands of messages in the live DOM with native `Ctrl+F` search and zero mobile scroll jumping.
- **Strict XSS Prevention**: Pure DOM construction (`document.createElement` / `textContent`) with zero `innerHTML`, zero inline scripts, strict CSP, and zero client-side key storage.
- **Sub-20ms Build & ~44 KiB Brotli Bundle**: Built via `esbuild` and embedded into the Go binary via `//go:embed`.

---

## Quick Start

### Build & Run (Single Binary)
```bash
# Instant launch (auto-builds ./voidwaifu when source changes; zero Node.js at runtime)
./start.sh

# Or build directly with Go 1.24+ (zero CGO)
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o voidwaifu ./cmd/voidwaifu
./voidwaifu serve --data-root ./data --port 8000
```

### Inspect Local CLI Execution Engines
```bash
./voidwaifu engines
```

### Headless Execution & JSON-RPC Daemon
```bash
# Dry-run prompt assembly with complex Chinese-community preset
./voidwaifu exec --character Seraphina --preset VoidWaifu-CN-Complex-Test --dry-run --json "Hello!"

# Live turn routed automatically through codex (OpenAI) or claude (Anthropic)
./voidwaifu exec --character Seraphina --provider openai --json "Describe Eldoria."
./voidwaifu exec --character Seraphina --provider anthropic --json "Summarize the lore."

# Persistent JSON-RPC 2.0 stdio daemon
./voidwaifu rpc
```

### Multi-Agent Group Conversation
```bash
# Create a multi-agent room with Codex, Claude, and a character card
./voidwaifu room create --name "Council" --mode autonomous --max-rounds 4 \
  --agents "Codex:codex,Claude:claude,Seraphina:llm:Seraphina.png"

# Run a 4-round multi-agent group conversation with NDJSON streaming
./voidwaifu room run --room <room-id> --rounds 4 --json "Debate the architecture of a distributed cache."
```

### Zero-Knowledge Google Cloud Encrypted Sync
```bash
./voidwaifu sync configure --provider gdrive --gdrive-space appDataFolder
VOIDWAIFU_SYNC_PASSPHRASE="strong-passphrase" ./voidwaifu sync init
VOIDWAIFU_SYNC_PASSPHRASE="..." VOIDWAIFU_SYNC_RECOVERY_KEY="vwk1-..." ./voidwaifu sync sync
VOIDWAIFU_SYNC_PASSPHRASE="..." VOIDWAIFU_SYNC_RECOVERY_KEY="vwk1-..." ./voidwaifu sync rotate --purge-prior
./voidwaifu sync audit
```

### Drop-In PocketAgent CLI Replacement
```bash
# Automatically detects and operates in-place on existing ~/.pocketagent
./voidwaifu pa status
./voidwaifu pa start
```

---

## Testing & Development

```bash
# Rebuild embedded Web UI (~16 ms)
npm run build:web

# Run full Go test suite with race detector
CGO_ENABLED=0 go test -race ./...

# Run vendored PocketAgent build & full Vitest suite (34 suites / 318 tests)
npm run pa:build
npm run pa:test
```

## License

AGPL-3.0. Built on SillyTavern's open data specifications and vendored `happy-shine/pocketagent`.
