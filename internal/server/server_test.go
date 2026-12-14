package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"voidwaifu/internal/compat"
	"voidwaifu/internal/config"
	"voidwaifu/internal/engine"
	"voidwaifu/internal/llm"
	"voidwaifu/internal/multiagent"
	"voidwaifu/internal/pocketagent"
	syncpkg "voidwaifu/internal/sync"
)

func newTestServer(t *testing.T) (*httptest.Server, *compat.Store) {
	t.Helper()
	dataRoot := filepath.Join(t.TempDir(), "data")
	store, err := compat.OpenStore(dataRoot, compat.DefaultUserHandle)
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	cfg := config.DefaultConfig()
	cfg.DataRoot = dataRoot
	cfg.WhitelistMode = true
	cfg.Whitelist = []string{"127.0.0.1", "::1"}

	llmClient := llm.NewClient("")
	eng := engine.NewEngine(cfg, store, llmClient)
	rooms := multiagent.NewOrchestrator(eng)
	syncMgr := syncpkg.NewManager(store.Dirs.Root)
	paMgr := pocketagent.NewManager(dataRoot, "")

	srv := New(Options{
		Config:      cfg,
		Store:       store,
		Engine:      eng,
		Rooms:       rooms,
		Sync:        syncMgr,
		PocketAgent: paMgr,
	})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return ts, store
}

func TestServerSecurityHeadersEmbeddedUIAndCoreAPIs(t *testing.T) {
	ts, _ := newTestServer(t)
	client := ts.Client()

	// 1. Embedded Web UI & security headers + ETag 304
	resp, err := client.Get(ts.URL + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET / status = %d", resp.StatusCode)
	}
	if !strings.Contains(string(body), "VoidWaifu") {
		t.Fatalf("expected VoidWaifu in embedded index.html")
	}
	if resp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("missing X-Content-Type-Options: nosniff")
	}
	if resp.Header.Get("X-Frame-Options") != "DENY" {
		t.Errorf("missing X-Frame-Options: DENY")
	}
	if !strings.Contains(resp.Header.Get("Content-Security-Policy"), "script-src 'self'") {
		t.Errorf("unexpected CSP: %s", resp.Header.Get("Content-Security-Policy"))
	}
	etag := resp.Header.Get("ETag")
	if etag == "" {
		t.Fatalf("expected ETag on embedded index.html")
	}
	req304, _ := http.NewRequest(http.MethodGet, ts.URL+"/", nil)
	req304.Header.Set("If-None-Match", etag)
	resp304, err := client.Do(req304)
	if err != nil {
		t.Fatalf("GET / If-None-Match: %v", err)
	}
	resp304.Body.Close()
	if resp304.StatusCode != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified, got %d", resp304.StatusCode)
	}

	// 2. Method allow-list blocks PUT/DELETE
	reqDel, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/health", nil)
	respDel, _ := client.Do(reqDel)
	respDel.Body.Close()
	if respDel.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 on DELETE, got %d", respDel.StatusCode)
	}

	// 3. CSRF guard rejects cross-origin POST without X-VoidWaifu-Client
	reqCSRF, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/settings", bytes.NewBufferString(`{"name1":"Evil"}`))
	reqCSRF.Header.Set("Content-Type", "application/json")
	reqCSRF.Header.Set("Origin", "https://evil.example.invalid")
	respCSRF, _ := client.Do(reqCSRF)
	respCSRF.Body.Close()
	if respCSRF.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on cross-origin CSRF POST, got %d", respCSRF.StatusCode)
	}

	// 4. GET /api/v1/engines confirms CLI-only routing (direct_http: false)
	respEng, err := client.Get(ts.URL + "/api/v1/engines")
	if err != nil {
		t.Fatalf("GET /api/v1/engines: %v", err)
	}
	var engPayload map[string]any
	_ = json.NewDecoder(respEng.Body).Decode(&engPayload)
	respEng.Body.Close()
	if engPayload["cli_only"] != true || engPayload["direct_http"] != false {
		t.Fatalf("unexpected engines payload: %+v", engPayload)
	}
	routing := engPayload["routing"].(map[string]any)
	if routing["openai"] != "codex" || routing["anthropic"] != "claude" {
		t.Fatalf("unexpected routing table: %+v", routing)
	}

	// 5. Multi-Agent Rooms CRUD via HTTP API
	postJSON := func(path string, payload any) *http.Response {
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, ts.URL+path, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-VoidWaifu-Client", "1")
		r, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		return r
	}

	respRoom := postJSON("/api/v1/rooms/save", map[string]any{
		"name": "API Council",
		"mode": "round_robin",
		"voidwaifu_agents": []map[string]any{
			{"name": "Codex", "driver": "codex", "enabled": true},
			{"name": "Claude", "driver": "claude", "enabled": true},
		},
	})
	var savedRoom multiagent.Room
	_ = json.NewDecoder(respRoom.Body).Decode(&savedRoom)
	respRoom.Body.Close()
	if respRoom.StatusCode != http.StatusOK || savedRoom.ID == "" {
		t.Fatalf("save room failed: status=%d room=%+v", respRoom.StatusCode, savedRoom)
	}

	// 6. Sync status & PocketAgent status endpoints respond cleanly
	for _, ep := range []string{"/api/v1/sync/status", "/api/v1/pocketagent/status", "/api/v1/rooms"} {
		r, err := client.Get(ts.URL + ep)
		if err != nil {
			t.Fatalf("GET %s: %v", ep, err)
		}
		r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status = %d", ep, r.StatusCode)
		}
	}
}
