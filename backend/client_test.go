package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestSSECompletionAndTruncation(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		ok         bool
	}{
		{"multiline-final-frame", "event: content_block_delta\ndata: {\"delta\":\ndata: {\"type\":\"text_delta\",\"text\":\"你好\"}}\n\nevent: message_stop\ndata: {}", true},
		{"truncated", "event: content_block_delta\ndata: {\"delta\":{\"type\":\"text_delta\",\"text\":\"partial\"}}\n\n", false},
		{"invalid-json", "data: {broken}\n\n", false},
		{"null-event", "data: null\n\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var events []json.RawMessage
			err := readSSE(context.Background(), strings.NewReader(tc.body), func(v json.RawMessage) error { events = append(events, v); return nil })
			if (err == nil) != tc.ok {
				t.Fatalf("err=%v", err)
			}
			if tc.ok && len(events) != 2 {
				t.Fatalf("got %d events", len(events))
			}
		})
	}
}

func TestOrganizationCookieMustBelongToAccount(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `[{"uuid":"first"},{"uuid":"active"}]`)
	}))
	defer server.Close()
	for _, tc := range []struct{ hint, want string }{{"active", "active"}, {"foreign", "first"}, {"", "first"}} {
		c, err := newClient(server.URL, "", credentials{Key: "sessionKey=test; lastActiveOrg=" + tc.hint})
		if err != nil {
			t.Fatal(err)
		}
		defer c.http.CloseIdleConnections()
		org, err := c.organization(context.Background())
		if err != nil || org != tc.want {
			t.Fatalf("hint=%q org=%q err=%v", tc.hint, org, err)
		}
	}
}

func TestCancelledOrganizationWaitDoesNotBlock(t *testing.T) {
	started := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
	}))
	defer server.Close()
	c, err := newClient(server.URL, "", credentials{Key: "test"})
	if err != nil {
		t.Fatal(err)
	}
	defer c.http.CloseIdleConnections()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	first := make(chan error, 1)
	go func() { _, err := c.organization(ctx); first <- err }()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("organization request never started")
	}
	secondCtx, stop := context.WithCancel(context.Background())
	stop()
	second := make(chan error, 1)
	go func() { _, err := c.models(secondCtx, false); second <- err }()
	select {
	case err := <-second:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected cancellation, got %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		cancel()
		<-first
		<-second
		t.Fatal("cancelled model discovery waited for another request's organization lookup")
	}
	cancel()
	<-first
}

func TestWireKeepsLargeMarkupWithinFrameBudget(t *testing.T) {
	// A valid 1.8 MiB webpage delta must not expand beyond the bridge's 4 MiB
	// limit just because it contains HTML characters.
	content := strings.Repeat("<>&", 600_000)
	data, err := json.Marshal(map[string]string{"text": content})
	if err != nil {
		t.Fatal(err)
	}
	// The upstream SSE JSON contains literal markup characters.
	data = bytes.ReplaceAll(data, []byte(`\u003c`), []byte("<"))
	data = bytes.ReplaceAll(data, []byte(`\u003e`), []byte(">"))
	data = bytes.ReplaceAll(data, []byte(`\u0026`), []byte("&"))
	var out bytes.Buffer
	w := writer{out: &out}
	if err := w.send(map[string]any{"id": "fixture", "event": "data", "data": json.RawMessage(data)}); err != nil {
		t.Fatal(err)
	}
	if out.Len() > 4<<20 {
		t.Fatal("valid upstream event expanded beyond bridge limit")
	}
	var decoded struct{ Data struct{ Text string } }
	if err := json.Unmarshal(out.Bytes(), &decoded); err != nil || decoded.Data.Text != content {
		t.Fatal("markup was altered by the wire protocol", err)
	}
	// SSE event names are also valid without a duplicate JSON type property.
	err = readSSE(context.Background(), strings.NewReader("event: content_block_delta\ndata: "+string(data)+"\n\nevent: message_stop\ndata: {}\n\n"), func(v json.RawMessage) error {
		if len(v) > maxEventBytes {
			return errors.New("adding the event type expanded the valid frame")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestPoolKeepsBrowserIdentityAndSeparatesProxies(t *testing.T) {
	p := &clientPool{}
	defer p.close()
	a, release, err := p.acquire("https://claude.ai", "", credentials{Key: "account-one"})
	if err != nil {
		t.Fatal(err)
	}
	release()
	b, release, err := p.acquire("https://claude.ai", "", credentials{Key: "account-one"})
	if err != nil {
		t.Fatal(err)
	}
	release()
	if a != b || cookieValue(a.cookie, "anthropic-device-id") != cookieValue(b.cookie, "anthropic-device-id") {
		t.Fatal("browser identity changed between turns")
	}
	c, release, err := p.acquire("https://claude.ai", "direct", credentials{Key: "account-two"})
	if err != nil {
		t.Fatal(err)
	}
	release()
	if c == a || strings.Contains(c.cookie, "account-one") {
		t.Fatal("account clients were mixed")
	}
}

func TestClientLifecycleIsolationAndErrors(t *testing.T) {
	var deleted atomic.Int32
	var mu sync.Mutex
	cookies := map[string][]string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		cookies[r.URL.Path] = append(cookies[r.URL.Path], r.Header.Get("Cookie"))
		mu.Unlock()
		if strings.Contains(r.Header.Get("Cookie"), "sessionKey=expired") {
			w.WriteHeader(401)
			fmt.Fprint(w, "secret-cookie-should-not-leak")
			return
		}
		if strings.Contains(r.Header.Get("Cookie"), "sessionKey=limited") {
			w.Header().Set("Retry-After", "12")
			w.WriteHeader(429)
			return
		}
		switch {
		case r.URL.Path == "/api/organizations":
			fmt.Fprint(w, `[{"uuid":"org"}]`)
		case strings.HasPrefix(r.URL.Path, "/edge-api/bootstrap/"):
			fmt.Fprint(w, `{"claude_ai_available_models":{"models":[{"model_id":"new-model"},{"model_id":"new-model"},{"model_id":" "}]}}`)
		case r.Method == "DELETE":
			deleted.Add(1)
			w.WriteHeader(204)
		case strings.HasSuffix(r.URL.Path, "/completion"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if tools, ok := body["tools"].([]any); !ok || len(tools) != 0 {
				t.Error("native web tools were enabled")
			}
			fmt.Fprint(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"hello\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
		default:
			fmt.Fprint(w, `{"uuid":"conversation"}`)
		}
	}))
	defer server.Close()
	for _, key := range []string{"account-one", "account-two"} {
		c, err := newClient(server.URL, "", credentials{Key: key})
		if err != nil {
			t.Fatal(err)
		}
		ids, err := c.models(context.Background(), false)
		if err != nil || len(ids) != 1 || ids[0] != "new-model" {
			t.Fatalf("models=%v err=%v", ids, err)
		}
		headed := false
		count := 0
		err = c.complete(context.Background(), completion{Model: "new-model", Prompt: "hello", Thinking: "none", Effort: "medium"}, func() { headed = true }, func(json.RawMessage) error { count++; return nil })
		if err != nil || !headed || count != 2 {
			t.Fatalf("complete err=%v head=%v count=%d", err, headed, count)
		}
	}
	if deleted.Load() != 2 {
		t.Fatal("temporary conversations were not deleted")
	}
	mu.Lock()
	orgCookies := append([]string(nil), cookies["/api/organizations"]...)
	mu.Unlock()
	if len(orgCookies) != 2 || !strings.Contains(orgCookies[0], "sessionKey=account-one") || !strings.Contains(orgCookies[1], "sessionKey=account-two") {
		t.Fatal("credentials mixed")
	}
	for _, key := range []string{"expired", "limited"} {
		c, _ := newClient(server.URL, "", credentials{Key: key})
		_, err := c.models(context.Background(), false)
		var api *apiError
		if !errors.As(err, &api) || strings.Contains(err.Error(), "secret-cookie") {
			t.Fatalf("unsafe error: %v", err)
		}
		if key == "expired" && api.Status != 401 {
			t.Fatal(api)
		}
		if key == "limited" && (api.Status != 429 || api.RetryAfter != "12") {
			t.Fatal(api)
		}
	}
}

func TestCredentialsAndOrigins(t *testing.T) {
	for _, key := range []string{"", "sessionKey=", "abc\r\nInjected: true", "other=value"} {
		if _, err := newClient("https://claude.ai", "", credentials{Key: key}); err == nil {
			t.Fatalf("accepted invalid credentials %q", key)
		}
	}
	for _, origin := range []string{"http://example.com", "https://user:pass@example.com", "https://example.com/path"} {
		if _, err := newClient(origin, "", credentials{Key: "valid"}); err == nil {
			t.Fatalf("accepted origin %s", origin)
		}
	}
}

func TestOwnerEOFStopsRequestsAndCleansConversation(t *testing.T) {
	started := make(chan struct{})
	deleted := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/organizations":
			fmt.Fprint(w, `[{"uuid":"org"}]`)
		case r.Method == "DELETE":
			close(deleted)
			w.WriteHeader(204)
		case strings.HasSuffix(r.URL.Path, "/completion"):
			_, _ = io.Copy(io.Discard, r.Body)
			close(started)
			<-r.Context().Done()
		default:
			fmt.Fprint(w, `{"uuid":"conversation"}`)
		}
	}))
	defer server.Close()
	reader, input := io.Pipe()
	var out bytes.Buffer
	done := make(chan struct{})
	go func() { serve(context.Background(), reader, &out); close(done) }()
	cmd := command{ID: "one", Method: "complete", Origin: server.URL, Auth: credentials{Key: "valid"}, Completion: completion{Model: "model", Prompt: "hello"}}
	raw, _ := json.Marshal(cmd)
	_, _ = input.Write(append(raw, '\n'))
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("request did not start")
	}
	_ = input.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("backend survived owner EOF")
	}
	select {
	case <-deleted:
	default:
		t.Fatal("cancelled conversation was not cleaned")
	}
	if strings.Contains(out.String(), "sessionKey") {
		t.Fatal("credential leaked into RPC output")
	}
}

func TestActiveFlagsAndTemporaryConversation(t *testing.T) {
	future := time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
	past := time.Now().Add(-2 * time.Hour).UTC().Format(time.RFC3339)
	var createPayload map[string]any
	var createReferer string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cookie := r.Header.Get("Cookie")
		switch {
		case r.URL.Path == "/api/organizations":
			switch {
			case strings.Contains(cookie, "sessionKey=banned-acc"):
				fmt.Fprintf(w, `[{"uuid":"org","active_flags":[{"type":"consumer_banned","expires_at":%q}]}]`, future)
			case strings.Contains(cookie, "sessionKey=restricted-acc"):
				fmt.Fprintf(w, `[{"uuid":"org","active_flags":[{"type":"consumer_restricted_mode","expires_at":%q}]}]`, future)
			case strings.Contains(cookie, "sessionKey=expired-flag-acc"):
				fmt.Fprintf(w, `[{"uuid":"org","active_flags":[{"type":"consumer_banned","expires_at":%q}]}]`, past)
			default:
				fmt.Fprint(w, `[{"uuid":"org","active_flags":[]}]`)
			}
		case r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/chat_conversations"):
			createReferer = r.Header.Get("Referer")
			_ = json.NewDecoder(r.Body).Decode(&createPayload)
			fmt.Fprint(w, `{"uuid":"temp-conv"}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer server.Close()

	// Banned account must fail with 403 and block subsequent requests.
	cBanned, _ := newClient(server.URL, "", credentials{Key: "banned-acc"})
	defer cBanned.http.CloseIdleConnections()
	if _, err := cBanned.organization(context.Background()); err == nil {
		t.Fatal("expected banned account error")
	} else {
		var api *apiError
		if !errors.As(err, &api) || api.Status != 403 {
			t.Fatalf("expected 403 for banned, got %v", err)
		}
	}

	// Restricted account must fail with 429 and RetryAfter.
	cRestricted, _ := newClient(server.URL, "", credentials{Key: "restricted-acc"})
	defer cRestricted.http.CloseIdleConnections()
	if _, err := cRestricted.organization(context.Background()); err == nil {
		t.Fatal("expected restricted account error")
	} else {
		var api *apiError
		if !errors.As(err, &api) || api.Status != 429 || api.RetryAfter == "" {
			t.Fatalf("expected 429 with RetryAfter for restricted, got %v", err)
		}
	}

	// Expired flag must be ignored and create() must pass is_temporary: true.
	cOK, _ := newClient(server.URL, "", credentials{Key: "expired-flag-acc"})
	defer cOK.http.CloseIdleConnections()
	convID, err := cOK.create(context.Background())
	if err != nil || convID != "temp-conv" {
		t.Fatalf("expected valid conversation after expired flag, got conv=%q err=%v", convID, err)
	}
	if temp, ok := createPayload["is_temporary"].(bool); !ok || !temp {
		t.Fatalf("expected is_temporary=true in create payload, got %#v", createPayload)
	}
	if !strings.HasSuffix(createReferer, "/new?incognito") {
		t.Fatalf("expected /new?incognito referer, got %q", createReferer)
	}
}

func TestPlanClassification(t *testing.T) {
	cases := []struct {
		name, analytics, rateTier, billing, raven string
		caps                                      []string
		wantPlan, wantTier                        string
	}{
		{"free-explicit", "claude_free", "default_claude_ai", "", "", []string{"chat"}, "Claude Free", "free"},
		{"pro-explicit", "claude_pro", "default_claude_pro", "stripe_subscription", "", []string{"chat", "claude_pro"}, "Claude Pro", "pro"},
		{"max-5x", "claude_max", "default_claude_max_5x", "stripe_subscription", "", []string{"chat", "claude_max"}, "Claude Max (5x)", "max"},
		{"max-20x", "claude_max_20x", "default_claude_max_20x", "stripe_subscription", "", []string{"chat", "claude_max"}, "Claude Max (20x)", "max"},
		{"team", "claude_team", "", "stripe_subscription", "team", []string{"chat", "raven"}, "Claude Team", "team"},
		{"enterprise", "claude_enterprise", "", "invoice", "enterprise", []string{"chat", "raven"}, "Claude Enterprise", "enterprise"},
		{"cap-fallback-pro", "", "", "", "", []string{"chat", "claude_pro"}, "Claude Pro", "pro"},
		{"cap-fallback-free", "", "", "", "", []string{"chat"}, "Claude Free", "free"},
		{"empty-unknown", "", "", "", "", nil, "Claude Web", "unknown"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			plan, tier := classifyPlan(tc.analytics, tc.rateTier, tc.billing, tc.raven, tc.caps)
			if plan != tc.wantPlan || tier != tc.wantTier {
				t.Fatalf("got (%q, %q), want (%q, %q)", plan, tier, tc.wantPlan, tc.wantTier)
			}
		})
	}
}

func TestModelSelectorFiltersUnavailableModelsAndFallback(t *testing.T) {
	var selectorHits, bootstrapHits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cookie := r.Header.Get("Cookie")
		switch {
		case r.URL.Path == "/api/organizations":
			if strings.Contains(cookie, "sessionKey=pro-acc") {
				fmt.Fprint(w, `[{"uuid":"org-pro","analytics_subscription_plan":"claude_pro","capabilities":["chat","claude_pro"]}]`)
				return
			}
			fmt.Fprint(w, `[{"uuid":"org-free","analytics_subscription_plan":"claude_free","capabilities":["chat"]}]`)
		case r.URL.Path == "/api/organizations/org-free/model_selector/chat":
			selectorHits.Add(1)
			fmt.Fprint(w, `{
				"model_selector_config": [{
					"id": "chat",
					"models": [
						{"id":"claude-fable-5-2","name":"Fable 5.2","section":"main","disabled":true,"disabled_reason":{"type":"upgrade_required","required_plan":"pro"}},
						{"id":"claude-opus-5-6","name":"Opus 5.6","section":"main","disabled":true,"disabled_reason":{"type":"upgrade_required","required_plan":"pro"}},
						{"id":"claude-sonnet-5-6","name":"Sonnet 5.6","section":"main","hard_limit":950000,"thinking":{"type":"effort_and_mode"}},
						{"id":"claude-haiku-5-5","name":"Haiku 5.5","section":"main","hard_limit":950000,"thinking":{"type":"effort_and_mode"}},
						{"id":"claude-sonnet-5-5","name":"Sonnet 5.5","section":"overflow"},
						{"id":"claude-opus-4-5-20251101","name":"Opus 4.5","section":"deprecated","disabled":true}
					]
				}]
			}`)
		case r.URL.Path == "/api/organizations/org-pro/model_selector/chat":
			// Simulate 404 to test bootstrap fallback on Pro vs Free
			w.WriteHeader(404)
		case strings.HasPrefix(r.URL.Path, "/edge-api/bootstrap/org-pro/"):
			bootstrapHits.Add(1)
			fmt.Fprint(w, `{"claude_ai_available_models":{"models":[{"model_id":"claude-opus-5-6"},{"model_id":"claude-sonnet-5-6"}]}}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer server.Close()

	// Free account using model_selector/chat
	cFree, _ := newClient(server.URL, "", credentials{Key: "free-acc"})
	defer cFree.http.CloseIdleConnections()
	cat, err := cFree.accountCatalog(context.Background(), false)
	if err != nil {
		t.Fatal(err)
	}
	if cat.Plan != "Claude Free" || cat.Tier != "free" {
		t.Fatalf("unexpected free plan: %+v", cat)
	}
	if len(cat.Models) != 3 || cat.Models[0].ID != "claude-sonnet-5-6" || cat.Models[0].Name != "Sonnet 5.6" || !cat.Models[0].SupportsThinking {
		t.Fatalf("unexpected free usable models: %+v", cat.Models)
	}
	// Cached call must not re-hit upstream.
	if _, err := cFree.accountCatalog(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	if selectorHits.Load() != 1 {
		t.Fatalf("expected catalog cache hit, selectorHits=%d", selectorHits.Load())
	}
	// fresh: true bypasses 5m cache.
	if _, err := cFree.accountCatalog(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	if selectorHits.Load() != 2 {
		t.Fatalf("expected fresh bypass, selectorHits=%d", selectorHits.Load())
	}

	// Pro account falling back to bootstrap keeps Opus
	cPro, _ := newClient(server.URL, "", credentials{Key: "pro-acc"})
	defer cPro.http.CloseIdleConnections()
	proCat, err := cPro.accountCatalog(context.Background(), false)
	if err != nil {
		t.Fatal(err)
	}
	if proCat.Plan != "Claude Pro" || len(proCat.Models) != 2 || bootstrapHits.Load() != 1 {
		t.Fatalf("unexpected pro fallback catalog: %+v hits=%d", proCat, bootstrapHits.Load())
	}
}

func TestMessageLimitRejectedTriggersCooldown(t *testing.T) {
	resetAt := time.Now().Add(20 * time.Minute).Unix()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/organizations":
			fmt.Fprint(w, `[{"uuid":"org","analytics_subscription_plan":"claude_free","capabilities":["chat"]}]`)
		case r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/chat_conversations"):
			fmt.Fprint(w, `{"uuid":"conv-1"}`)
		case r.Method == "DELETE":
			w.WriteHeader(204)
		case strings.HasSuffix(r.URL.Path, "/completion"):
			fmt.Fprintf(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"last\"}}\n\nevent: message_limit\ndata: {\"type\":\"message_limit\",\"message_limit\":{\"type\":\"rejected\",\"windows\":{\"5h\":{\"status\":\"rejected\",\"resets_at\":%d,\"utilization\":1.0}}}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n", resetAt)
		default:
			w.WriteHeader(404)
		}
	}))
	defer server.Close()

	c, _ := newClient(server.URL, "", credentials{Key: "free-exhausted"})
	defer c.http.CloseIdleConnections()
	if err := c.complete(context.Background(), completion{Model: "claude-sonnet-5-6", Prompt: "hi", Thinking: "off", Effort: "medium"}, func() {}, func(json.RawMessage) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := c.guard.restriction(); err == nil || publicError(err).Status != 429 {
		t.Fatalf("expected 429 cooldown after rejected message_limit, got %v", err)
	}
}

func TestAccountEmailFromAccountAPIAndOrgFallback(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cookie := r.Header.Get("Cookie")
		switch {
		case r.URL.Path == "/api/organizations":
			if strings.Contains(cookie, "sessionKey=fallback-org") {
				fmt.Fprint(w, `[{"uuid":"org-fb","name":"bob@example.com's Organization","analytics_subscription_plan":"claude_free","capabilities":["chat"]}]`)
				return
			}
			fmt.Fprint(w, `[{"uuid":"org-api","name":"Personal Workspace","analytics_subscription_plan":"claude_free","capabilities":["chat"]}]`)
		case r.URL.Path == "/api/account":
			if strings.Contains(cookie, "sessionKey=fallback-org") {
				w.WriteHeader(404)
				return
			}
			fmt.Fprint(w, `{"uuid":"user-1","email_address":"alice@example.com"}`)
		case strings.HasSuffix(r.URL.Path, "/model_selector/chat"):
			fmt.Fprint(w, `{"model_selector_config":[{"id":"chat","models":[{"id":"claude-sonnet-5-6","name":"Sonnet 5.6"}]}]}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer server.Close()

	cAPI, _ := newClient(server.URL, "", credentials{Key: "api-email"})
	defer cAPI.http.CloseIdleConnections()
	catAPI, err := cAPI.accountCatalog(context.Background(), false)
	if err != nil || catAPI.Email != "alice@example.com" {
		t.Fatalf("expected alice@example.com from /api/account, got cat=%+v err=%v", catAPI, err)
	}

	cFB, _ := newClient(server.URL, "", credentials{Key: "fallback-org"})
	defer cFB.http.CloseIdleConnections()
	catFB, err := cFB.accountCatalog(context.Background(), false)
	if err != nil || catFB.Email != "bob@example.com" {
		t.Fatalf("expected bob@example.com from org name fallback, got cat=%+v err=%v", catFB, err)
	}

	if got := extractEmailFromOrgName("Team Workspace"); got != "" {
		t.Fatalf("expected empty email for non-email org name, got %q", got)
	}
}
