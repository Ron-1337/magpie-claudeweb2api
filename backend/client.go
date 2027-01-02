package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/textproto"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"

	http "github.com/bogdanfinn/fhttp"
	tlsclient "github.com/bogdanfinn/tls-client"
	"github.com/bogdanfinn/tls-client/profiles"
)

const (
	maxEventBytes    = 2 << 20
	catalogTTL       = 5 * time.Minute
	maxImageBytes    = 10 << 20
	maxImagesPerTurn = 20
)

type modelInfo struct {
	ID                string   `json:"id"`
	Name              string   `json:"name,omitempty"`
	ContextLimit      int      `json:"contextLimit,omitempty"`
	SupportsThinking  bool     `json:"supportsThinking,omitempty"`
	SupportsImages    bool     `json:"supportsImages,omitempty"`
	SupportsWebSearch bool     `json:"supportsWebSearch,omitempty"`
	Efforts           []string `json:"efforts,omitempty"`
	ThinkingModes     []string `json:"thinkingModes,omitempty"`
}

type imageAttachment struct {
	MediaType string `json:"media_type"`
	Data      string `json:"data"`
}

type accountCatalog struct {
	Email  string      `json:"email,omitempty"`
	Plan   string      `json:"plan"`
	Tier   string      `json:"tier"`
	Models []modelInfo `json:"models"`
}

func (a *accountCatalog) clone() *accountCatalog {
	if a == nil {
		return nil
	}
	models := make([]modelInfo, len(a.Models))
	for i, m := range a.Models {
		if len(m.Efforts) > 0 {
			m.Efforts = append([]string(nil), m.Efforts...)
		}
		if len(m.ThinkingModes) > 0 {
			m.ThinkingModes = append([]string(nil), m.ThinkingModes...)
		}
		models[i] = m
	}
	return &accountCatalog{Email: a.Email, Plan: a.Plan, Tier: a.Tier, Models: models}
}

// Upstream errors include only safe diagnostic metadata (status, endpoint,
// Cloudflare/server headers, and sanitized JSON error fields), never raw HTML,
// arbitrary response bodies, cookies, session tokens, or proxy credentials.
type apiError struct {
	Status     int    `json:"status"`
	Message    string `json:"message"`
	RetryAfter string `json:"retryAfter,omitempty"`
}

func (e *apiError) Error() string { return e.Message }

var (
	reURLCreds   = regexp.MustCompile(`://[^\s/@]+@`)
	reSessionKey = regexp.MustCompile(`(?i)(sessionKey\s*=\s*)[^;\s,"']+`)
	reAntToken   = regexp.MustCompile(`sk-ant-[A-Za-z0-9_-]+`)
	reBearer     = regexp.MustCompile(`(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]+`)
	reUUIDSeg    = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
)

func sanitizeDiag(s string, maxRunes int) string {
	s = reURLCreds.ReplaceAllString(s, "://***@")
	s = reSessionKey.ReplaceAllString(s, "${1}[REDACTED]")
	s = reAntToken.ReplaceAllString(s, "sk-ant-[REDACTED]")
	s = reBearer.ReplaceAllString(s, "${1}[REDACTED]")
	var b strings.Builder
	b.Grow(len(s))
	lastSpace := false
	for _, r := range s {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
			continue
		}
		b.WriteRune(r)
		lastSpace = false
	}
	clean := strings.TrimSpace(b.String())
	if maxRunes > 0 {
		runes := []rune(clean)
		if len(runes) > maxRunes {
			clean = string(runes[:maxRunes]) + "..."
		}
	}
	return clean
}

func safeEndpointPath(raw string) string {
	path := raw
	if idx := strings.IndexByte(path, '?'); idx >= 0 {
		path = path[:idx]
	}
	parts := strings.Split(path, "/")
	for i := 1; i < len(parts); i++ {
		if parts[i] == "" {
			continue
		}
		switch parts[i-1] {
		case "organizations", "bootstrap":
			parts[i] = "{org}"
		case "chat_conversations":
			parts[i] = "{conv}"
		default:
			if parts[i-1] == "api" && i+1 < len(parts) && parts[i+1] == "upload" {
				parts[i] = "{org}"
			} else if reUUIDSeg.MatchString(parts[i]) {
				parts[i] = "{id}"
			}
		}
	}
	return strings.Join(parts, "/")
}

func upstreamErrorDetail(resp *http.Response) string {
	var parts []string
	// Extract structured JSON error fields only; never echo arbitrary HTML or plain-text bodies.
	ct := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type")))
	if resp.Body != nil && !strings.HasPrefix(ct, "text/html") {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		trimmed := bytes.TrimSpace(body)
		if len(trimmed) > 0 && trimmed[0] == '{' {
			var payload struct {
				Error struct {
					Type      string `json:"type"`
					ErrorType string `json:"error_type"`
					Message   string `json:"message"`
				} `json:"error"`
				Detail  string `json:"detail"`
				Message string `json:"message"`
			}
			if json.Unmarshal(trimmed, &payload) == nil {
				errType := sanitizeDiag(payload.Error.Type, 64)
				if errType == "" {
					errType = sanitizeDiag(payload.Error.ErrorType, 64)
				}
				errMsg := sanitizeDiag(payload.Error.Message, 180)
				if errMsg == "" {
					errMsg = sanitizeDiag(payload.Detail, 180)
				}
				if errMsg == "" {
					errMsg = sanitizeDiag(payload.Message, 180)
				}
				switch {
				case errType != "" && errMsg != "":
					parts = append(parts, errType+": "+errMsg)
				case errType != "":
					parts = append(parts, errType)
				case errMsg != "":
					parts = append(parts, errMsg)
				}
			}
		}
	}
	for _, h := range []struct{ key, label string }{
		{"Cf-Mitigated", "cf-mitigated"},
		{"Cf-Ray", "cf-ray"},
		{"Server", "server"},
	} {
		if v := sanitizeDiag(resp.Header.Get(h.key), 64); v != "" {
			parts = append(parts, h.label+"="+v)
		}
	}
	return strings.Join(parts, ", ")
}

func sanitizeTransportError(err error) string {
	if err == nil {
		return ""
	}
	return sanitizeDiag(err.Error(), 180)
}

type credentials struct {
	Key string `json:"key"`
}
type client struct {
	http          tlsclient.HttpClient
	base, cookie  string
	orgLock       chan struct{}
	org           string
	orgName       string
	email         string
	plan          string
	tier          string
	guard         *accountGuard
	conversations map[string]*conversation
	catalog       *accountCatalog
	catalogAt     time.Time
}

func uuid() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("system random source unavailable")
	}
	b[6] = b[6]&15 | 64
	b[8] = b[8]&63 | 128
	h := hex.EncodeToString(b[:])
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func cookieValue(cookie, name string) string {
	for _, p := range strings.Split(cookie, ";") {
		k, v, ok := strings.Cut(strings.TrimSpace(p), "=")
		if ok && k == name {
			return v
		}
	}
	return ""
}

func newClient(base, proxy string, auth credentials) (*client, error) {
	u, err := url.Parse(base)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return nil, &apiError{Status: 400, Message: "Invalid upstream origin"}
	}
	// HTTP is permitted only for local integration-test servers.
	if u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost" || u.Hostname() == "::1")) {
		return nil, &apiError{Status: 400, Message: "Upstream requires HTTPS"}
	}
	key := strings.TrimSpace(auth.Key)
	if key == "" || strings.ContainsAny(key, "\r\n") {
		return nil, &apiError{Status: 401, Message: "Provide a Claude sessionKey or full Cookie"}
	}
	cookie := key
	if !strings.Contains(key, "=") {
		cookie = "sessionKey=" + key
	}
	if cookieValue(cookie, "sessionKey") == "" {
		return nil, &apiError{Status: 401, Message: "Cookie has no sessionKey"}
	}
	if cookieValue(cookie, "anthropic-device-id") == "" {
		cookie += "; anthropic-device-id=" + uuid()
	}
	if cookieValue(cookie, "sessionKeyLC") == "" {
		cookie += fmt.Sprintf("; sessionKeyLC=%d", time.Now().UnixMilli())
	}
	if cookieValue(cookie, "activitySessionId") == "" {
		cookie += "; activitySessionId=" + uuid()
	}
	opts := []tlsclient.HttpClientOption{
		tlsclient.WithTimeoutSeconds(300), tlsclient.WithClientProfile(profiles.Chrome_152),
		tlsclient.WithCookieJar(tlsclient.NewCookieJar()), tlsclient.WithNotFollowRedirects(),
	}
	proxy = strings.TrimSpace(proxy)
	if proxy != "" && proxy != "direct" {
		p, e := url.Parse(proxy)
		if e != nil || p.Host == "" || (p.Scheme != "http" && p.Scheme != "https" && p.Scheme != "socks5" && p.Scheme != "socks5h") {
			return nil, &apiError{Status: 400, Message: "Invalid proxy URL"}
		}
		opts = append(opts, tlsclient.WithProxyUrl(proxy))
	}
	h, e := tlsclient.NewHttpClient(tlsclient.NewNoopLogger(), opts...)
	if e != nil {
		msg := "Could not initialize browser transport"
		if detail := sanitizeTransportError(e); detail != "" {
			msg += " (" + detail + ")"
		}
		return nil, &apiError{Status: 502, Message: msg}
	}
	// Organization cookies are hints, not validated identifiers: query the account instead.
	return &client{http: h, base: strings.TrimRight(base, "/"), cookie: cookie, orgLock: make(chan struct{}, 1), guard: &accountGuard{slot: make(chan struct{}, 1)}, conversations: make(map[string]*conversation)}, nil
}

func (c *client) request(ctx context.Context, method, path string, body any, referer string) (*http.Response, error) {
	var r io.Reader
	contentType := ""
	if body != nil {
		b, e := json.Marshal(body)
		if e != nil {
			return nil, e
		}
		r = bytes.NewReader(b)
		contentType = "application/json"
	}
	return c.requestRaw(ctx, method, path, r, contentType, referer)
}

func (c *client) requestRaw(ctx context.Context, method, path string, body io.Reader, contentType, referer string) (*http.Response, error) {
	if err := c.guard.restriction(); err != nil {
		return nil, err
	}
	req, e := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if e != nil {
		return nil, &apiError{Status: 400, Message: "Invalid upstream request"}
	}
	req.Header.Set("Cookie", c.cookie)
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36")
	req.Header.Set("sec-ch-ua", `"Google Chrome";v="152", "Not.A/Brand";v="8", "Chromium";v="152"`)
	req.Header.Set("sec-ch-ua-mobile", "?0")
	req.Header.Set("sec-ch-ua-platform", `"Windows"`)
	req.Header.Set("sec-fetch-dest", "empty")
	req.Header.Set("sec-fetch-mode", "cors")
	req.Header.Set("sec-fetch-site", "same-origin")
	req.Header.Set("Origin", c.base)
	req.Header.Set("Referer", c.base+referer)
	req.Header.Set("anthropic-client-platform", "web_claude_ai")
	req.Header.Set("anthropic-device-id", cookieValue(c.cookie, "anthropic-device-id"))
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, e := c.http.Do(req)
	if e != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		msg := fmt.Sprintf("Claude web request failed on %s %s", method, safeEndpointPath(path))
		if detail := sanitizeTransportError(e); detail != "" {
			msg += ": " + detail
		} else {
			msg += "; check connection and proxy"
		}
		return nil, &apiError{Status: 502, Message: msg}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		defer resp.Body.Close()
		status := resp.StatusCode
		if status < 400 {
			status = 502
		}
		detail := upstreamErrorDetail(resp)
		retry := c.guard.observe(status, resp.Header.Get("Retry-After"))
		if status == 401 || status == 403 {
			c.invalidateCatalog()
		}
		msg := fmt.Sprintf("Claude web returned HTTP %d on %s %s", resp.StatusCode, method, safeEndpointPath(path))
		if detail != "" {
			msg += " (" + detail + ")"
		}
		return nil, &apiError{Status: status, Message: msg, RetryAfter: retry}
	}
	return resp, nil
}

func (c *client) invalidateCatalog() {
	c.catalog = nil
	c.catalogAt = time.Time{}
}

func classifyPlan(analyticsPlan, rateLimitTier, billingType, ravenType string, capabilities []string) (string, string) {
	p := strings.ToLower(strings.TrimSpace(analyticsPlan))
	r := strings.ToLower(strings.TrimSpace(rateLimitTier))
	rv := strings.ToLower(strings.TrimSpace(ravenType))
	bt := strings.TrimSpace(billingType)
	hasCap := func(sub string) bool {
		for _, cap := range capabilities {
			if strings.Contains(strings.ToLower(strings.TrimSpace(cap)), sub) {
				return true
			}
		}
		return false
	}
	switch {
	case strings.Contains(p, "max") || strings.Contains(r, "max") || hasCap("claude_max"):
		if strings.Contains(p, "20x") || strings.Contains(r, "20x") {
			return "Claude Max (20x)", "max"
		}
		if strings.Contains(p, "5x") || strings.Contains(r, "5x") {
			return "Claude Max (5x)", "max"
		}
		return "Claude Max", "max"
	case strings.Contains(p, "enterprise") || strings.Contains(rv, "enterprise"):
		return "Claude Enterprise", "enterprise"
	case strings.Contains(p, "team") || strings.Contains(rv, "team") || hasCap("raven"):
		return "Claude Team", "team"
	case strings.Contains(p, "pro") || strings.Contains(r, "pro") || hasCap("claude_pro") || bt != "":
		return "Claude Pro", "pro"
	case strings.Contains(p, "free") || strings.Contains(r, "default_claude_ai") || hasCap("chat"):
		return "Claude Free", "free"
	default:
		return "Claude Web", "unknown"
	}
}

func (c *client) organization(ctx context.Context) (string, error) {
	// A cancelled request must not wait behind another request's
	// network lookup. The channel still serializes the in-memory organization.
	if err := ctx.Err(); err != nil {
		return "", err
	}
	select {
	case c.orgLock <- struct{}{}:
		defer func() { <-c.orgLock }()
	case <-ctx.Done():
		return "", ctx.Err()
	}
	if c.org != "" {
		return c.org, nil
	}
	resp, e := c.request(ctx, "GET", "/api/organizations", nil, "/new")
	if e != nil {
		return "", e
	}
	defer resp.Body.Close()
	var orgs []struct {
		UUID                      string   `json:"uuid"`
		Name                      string   `json:"name"`
		AnalyticsSubscriptionPlan string   `json:"analytics_subscription_plan"`
		RateLimitTier             string   `json:"rate_limit_tier"`
		BillingType               string   `json:"billing_type"`
		RavenType                 string   `json:"raven_type"`
		Capabilities              []string `json:"capabilities"`
		ActiveFlags               []struct {
			Type      string `json:"type"`
			ExpiresAt string `json:"expires_at"`
		} `json:"active_flags"`
	}
	if e = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&orgs); e != nil || len(orgs) == 0 {
		return "", &apiError{Status: 502, Message: "Claude returned no usable organization"}
	}
	// Match the browser's active organization only after confirming membership.
	// When no cookie hint matches, prefer an organization with chat capability
	// over API-only organizations.
	hint := cookieValue(c.cookie, "lastActiveOrg")
	selected := -1
	firstNonEmpty := -1
	for i, org := range orgs {
		if org.UUID == "" {
			continue
		}
		if firstNonEmpty < 0 {
			firstNonEmpty = i
		}
		if org.UUID == hint {
			selected = i
			break
		}
		if selected < 0 {
			for _, cap := range org.Capabilities {
				if strings.EqualFold(strings.TrimSpace(cap), "chat") {
					selected = i
					break
				}
			}
		}
	}
	if selected < 0 {
		selected = firstNonEmpty
	}
	if selected < 0 {
		return "", &apiError{Status: 502, Message: "Claude returned no usable organization"}
	}
	chosen := orgs[selected]
	now := time.Now()
	var restrictedUntil time.Time
	for _, flag := range chosen.ActiveFlags {
		kind := strings.ToLower(strings.TrimSpace(flag.Type))
		if kind == "" {
			continue
		}
		var expires time.Time
		if flag.ExpiresAt != "" {
			if parsed, err := time.Parse(time.RFC3339, flag.ExpiresAt); err == nil {
				if !parsed.After(now) {
					continue
				}
				expires = parsed
			}
		}
		if strings.Contains(kind, "banned") {
			c.guard.observe(403, "")
			c.invalidateCatalog()
			return "", &apiError{Status: 403, Message: "Claude account is banned"}
		}
		if strings.Contains(kind, "restricted") && (restrictedUntil.IsZero() || expires.After(restrictedUntil)) {
			restrictedUntil = expires
		}
	}
	if !restrictedUntil.IsZero() {
		secs := int64(time.Until(restrictedUntil).Seconds())
		if secs < 1 {
			secs = 1
		}
		retry := c.guard.observe(429, fmt.Sprintf("%d", secs))
		return "", &apiError{Status: 429, Message: "Claude account is temporarily restricted", RetryAfter: retry}
	}
	c.org = chosen.UUID
	c.orgName = strings.TrimSpace(chosen.Name)
	c.plan, c.tier = classifyPlan(chosen.AnalyticsSubscriptionPlan, chosen.RateLimitTier, chosen.BillingType, chosen.RavenType, chosen.Capabilities)
	return c.org, nil
}

func extractEmailFromOrgName(name string) string {
	s := strings.TrimSpace(name)
	for _, suffix := range []string{"'s Organization", "’s Organization", "'s organization", "’s organization"} {
		if strings.HasSuffix(s, suffix) {
			s = strings.TrimSpace(strings.TrimSuffix(s, suffix))
			break
		}
	}
	if at := strings.IndexByte(s, '@'); at > 0 && at < len(s)-1 && !strings.ContainsAny(s, " \t\r\n") && strings.Contains(s[at+1:], ".") {
		return s
	}
	return ""
}

func (c *client) fetchAccountEmail(ctx context.Context) (string, error) {
	resp, e := c.request(ctx, "GET", "/api/account", nil, "/new")
	if e != nil {
		var api *apiError
		if errors.As(e, &api) && (api.Status == 401 || api.Status == 403 || api.Status == 429) {
			return "", e
		}
		return extractEmailFromOrgName(c.orgName), nil
	}
	defer resp.Body.Close()
	var payload struct {
		EmailAddress string `json:"email_address"`
		Account      struct {
			EmailAddress string `json:"email_address"`
		} `json:"account"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&payload); err == nil {
		if email := strings.TrimSpace(payload.EmailAddress); email != "" {
			return email, nil
		}
		if email := strings.TrimSpace(payload.Account.EmailAddress); email != "" {
			return email, nil
		}
	}
	return extractEmailFromOrgName(c.orgName), nil
}

func isFreeAllowedModel(id string) bool {
	lower := strings.ToLower(id)
	return strings.HasPrefix(lower, "claude-sonnet-") || strings.HasPrefix(lower, "claude-haiku-")
}

func (c *client) fetchModelSelector(ctx context.Context, org string) ([]modelInfo, error) {
	path := "/api/organizations/" + url.PathEscape(org) + "/model_selector/chat"
	resp, e := c.request(ctx, "GET", path, nil, "/new")
	if e != nil {
		var api *apiError
		if errors.As(e, &api) && (api.Status == 401 || api.Status == 403 || api.Status == 429) {
			return nil, e
		}
		return nil, nil
	}
	defer resp.Body.Close()
	var payload struct {
		Configs []struct {
			ID     string `json:"id"`
			Models []struct {
				ID             string          `json:"id"`
				Name           string          `json:"name"`
				Section        string          `json:"section"`
				Disabled       bool            `json:"disabled"`
				DisabledReason json.RawMessage `json:"disabled_reason"`
				HardLimit      int             `json:"hard_limit"`
				Capabilities   struct {
					MMImages  *bool `json:"mm_images"`
					WebSearch *bool `json:"web_search"`
				} `json:"capabilities"`
				Thinking struct {
					Type          string `json:"type"`
					EffortOptions []struct {
						ID string `json:"id"`
					} `json:"effort_options"`
					ModeOptions []struct {
						ID string `json:"id"`
					} `json:"mode_options"`
				} `json:"thinking"`
			} `json:"models"`
		} `json:"model_selector_config"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&payload); err != nil || len(payload.Configs) == 0 {
		return nil, nil
	}
	chosen := payload.Configs[0]
	for _, cfg := range payload.Configs {
		if cfg.ID == "chat" {
			chosen = cfg
			break
		}
	}
	out := []modelInfo{}
	seen := map[string]bool{}
	for _, m := range chosen.Models {
		id := strings.TrimSpace(m.ID)
		if id == "" || seen[id] {
			continue
		}
		if m.Disabled || strings.EqualFold(strings.TrimSpace(m.Section), "deprecated") {
			continue
		}
		reason := strings.TrimSpace(string(m.DisabledReason))
		if reason != "" && reason != "null" {
			continue
		}
		seen[id] = true
		thinkType := strings.ToLower(strings.TrimSpace(m.Thinking.Type))
		var efforts []string
		effortSeen := map[string]bool{}
		for _, opt := range m.Thinking.EffortOptions {
			eid := strings.ToLower(strings.TrimSpace(opt.ID))
			switch eid {
			case "low", "medium", "high", "xhigh", "max":
				if !effortSeen[eid] {
					effortSeen[eid] = true
					efforts = append(efforts, eid)
				}
			}
		}
		var modes []string
		modeSeen := map[string]bool{}
		for _, opt := range m.Thinking.ModeOptions {
			mid := strings.ToLower(strings.TrimSpace(opt.ID))
			if mid != "" && !modeSeen[mid] {
				modeSeen[mid] = true
				modes = append(modes, mid)
			}
		}
		supportsImages := true
		if m.Capabilities.MMImages != nil {
			supportsImages = *m.Capabilities.MMImages
		}
		supportsWebSearch := false
		if m.Capabilities.WebSearch != nil {
			supportsWebSearch = *m.Capabilities.WebSearch
		}
		out = append(out, modelInfo{
			ID:                id,
			Name:              strings.TrimSpace(m.Name),
			ContextLimit:      m.HardLimit,
			SupportsThinking:  (thinkType != "" && thinkType != "none") || len(efforts) > 0,
			SupportsImages:    supportsImages,
			SupportsWebSearch: supportsWebSearch,
			Efforts:           efforts,
			ThinkingModes:     modes,
		})
	}
	return out, nil
}

func (c *client) fetchBootstrapModels(ctx context.Context, org, tier string) ([]modelInfo, error) {
	path := "/edge-api/bootstrap/" + url.PathEscape(org) + "/app_start?statsig_hashing_algorithm=djb2&growthbook_format=sdk&cache_bust=1&include_system_prompts=false"
	resp, e := c.request(ctx, "GET", path, nil, "/new")
	if e != nil {
		return nil, e
	}
	defer resp.Body.Close()
	var data struct {
		Available struct {
			Models []struct {
				ID string `json:"model_id"`
			} `json:"models"`
		} `json:"claude_ai_available_models"`
	}
	if e = json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&data); e != nil {
		return nil, &apiError{Status: 502, Message: "Invalid Claude model catalog"}
	}
	out := []modelInfo{}
	seen := map[string]bool{}
	for _, m := range data.Available.Models {
		id := strings.TrimSpace(m.ID)
		if id == "" || seen[id] {
			continue
		}
		if tier == "free" && !isFreeAllowedModel(id) {
			continue
		}
		seen[id] = true
		out = append(out, modelInfo{ID: id, SupportsImages: true, SupportsWebSearch: true})
	}
	if len(out) == 0 {
		return nil, &apiError{Status: 502, Message: "Claude model catalog is empty"}
	}
	return out, nil
}

func (c *client) accountCatalog(ctx context.Context, fresh bool) (*accountCatalog, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	release, e := c.guard.begin(ctx)
	if e != nil {
		return nil, e
	}
	defer release()
	if !fresh && c.catalog != nil && time.Since(c.catalogAt) < catalogTTL {
		return c.catalog.clone(), nil
	}
	select {
	case c.orgLock <- struct{}{}:
		c.org = ""
		<-c.orgLock
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	org, e := c.organization(ctx)
	if e != nil {
		return nil, e
	}
	email, e := c.fetchAccountEmail(ctx)
	if e != nil {
		return nil, e
	}
	if email != "" {
		c.email = email
	}
	models, e := c.fetchModelSelector(ctx, org)
	if e != nil {
		return nil, e
	}
	if len(models) == 0 {
		models, e = c.fetchBootstrapModels(ctx, org, c.tier)
		if e != nil {
			return nil, e
		}
	}
	plan := c.plan
	if plan == "" {
		plan = "Claude Web"
	}
	tier := c.tier
	if tier == "" {
		tier = "unknown"
	}
	c.catalog = &accountCatalog{Email: c.email, Plan: plan, Tier: tier, Models: models}
	c.catalogAt = time.Now()
	return c.catalog.clone(), nil
}

func (c *client) models(ctx context.Context, fresh bool) ([]string, error) {
	cat, err := c.accountCatalog(ctx, fresh)
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(cat.Models))
	for i, m := range cat.Models {
		ids[i] = m.ID
	}
	return ids, nil
}

func (c *client) create(ctx context.Context) (string, error) {
	org, e := c.organization(ctx)
	if e != nil {
		return "", e
	}
	resp, e := c.request(ctx, "POST", "/api/organizations/"+url.PathEscape(org)+"/chat_conversations", map[string]any{"name": "", "organization_uuid": org, "is_temporary": true}, "/new?incognito")
	if e != nil {
		return "", e
	}
	defer resp.Body.Close()
	var conv struct {
		UUID string `json:"uuid"`
	}
	if e = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&conv); e != nil || conv.UUID == "" {
		return "", &apiError{Status: 502, Message: "Invalid Claude conversation response"}
	}
	return conv.UUID, nil
}

func (c *client) delete(conv string) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	c.deleteWithContext(ctx, conv)
}

func (c *client) deleteWithContext(ctx context.Context, conv string) {
	if ctx.Err() != nil || c.guard.restriction() != nil {
		return
	}
	org, e := c.organization(ctx)
	if e != nil {
		return
	}
	resp, e := c.request(ctx, "DELETE", "/api/organizations/"+url.PathEscape(org)+"/chat_conversations/"+url.PathEscape(conv), nil, "/chat/"+conv)
	if e == nil {
		resp.Body.Close()
	}
}

func normalizeImageMediaType(raw string) (string, string, bool) {
	mainType := strings.ToLower(strings.TrimSpace(strings.Split(raw, ";")[0]))
	switch mainType {
	case "image/png":
		return "image/png", "image.png", true
	case "image/jpeg", "image/jpg":
		return "image/jpeg", "image.jpg", true
	case "image/gif":
		return "image/gif", "image.gif", true
	case "image/webp":
		return "image/webp", "image.webp", true
	default:
		return "", "", false
	}
}

// Always upload each image freshly for the target completion turn: Claude web
// binds/consumes temporary file_uuids per conversation, so caching file_uuids
// across rebuilt or deleted conversations causes HTTP 404 ("Couldn't open a file").
func (c *client) uploadImages(ctx context.Context, org string, images []imageAttachment, referer string) ([]string, error) {
	if len(images) == 0 {
		return nil, nil
	}
	if len(images) > maxImagesPerTurn {
		return nil, &apiError{Status: 400, Message: fmt.Sprintf("Too many images (max %d)", maxImagesPerTurn)}
	}
	uuids := make([]string, 0, len(images))
	for _, img := range images {
		mediaType, filename, ok := normalizeImageMediaType(img.MediaType)
		if !ok {
			return nil, &apiError{Status: 400, Message: "Unsupported image media_type"}
		}
		cleaned := strings.Map(func(r rune) rune {
			if unicode.IsSpace(r) {
				return -1
			}
			return r
		}, img.Data)
		if cleaned == "" {
			return nil, &apiError{Status: 400, Message: "Empty image data"}
		}
		raw, err := base64.StdEncoding.DecodeString(cleaned)
		if err != nil || len(raw) == 0 {
			return nil, &apiError{Status: 400, Message: "Invalid base64 image data"}
		}
		if len(raw) > maxImageBytes {
			return nil, &apiError{Status: 400, Message: "Image exceeds 10 MiB limit"}
		}

		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		partHeader := make(textproto.MIMEHeader)
		partHeader.Set("Content-Disposition", fmt.Sprintf(`form-data; name="file"; filename="%s"`, filename))
		partHeader.Set("Content-Type", mediaType)
		part, err := mw.CreatePart(partHeader)
		if err != nil {
			return nil, &apiError{Status: 502, Message: "Could not encode image upload"}
		}
		if _, err := part.Write(raw); err != nil {
			return nil, &apiError{Status: 502, Message: "Could not encode image upload"}
		}
		if err := mw.Close(); err != nil {
			return nil, &apiError{Status: 502, Message: "Could not finalize image upload"}
		}

		resp, err := c.requestRaw(ctx, "POST", "/api/"+url.PathEscape(org)+"/upload", bytes.NewReader(buf.Bytes()), mw.FormDataContentType(), referer)
		if err != nil {
			return nil, err
		}
		var result struct {
			FileUUID string `json:"file_uuid"`
		}
		decErr := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&result)
		resp.Body.Close()
		if decErr != nil || strings.TrimSpace(result.FileUUID) == "" {
			return nil, &apiError{Status: 502, Message: "Claude image upload returned no file_uuid"}
		}
		uuids = append(uuids, strings.TrimSpace(result.FileUUID))
	}
	return uuids, nil
}

type completion struct {
	ConversationID    string            `json:"conversation_id"`
	History           []string          `json:"history"`
	ContextKey        string            `json:"context_key"`
	RequestKey        string            `json:"request_key"`
	TurnKey           string            `json:"turn_key"`
	Model             string            `json:"model"`
	Prompt            string            `json:"prompt"`
	DeltaPrompt       string            `json:"delta_prompt,omitempty"`
	BaseHistoryLength int               `json:"base_history_length,omitempty"`
	Images            []imageAttachment `json:"images,omitempty"`
	DeltaImages       []imageAttachment `json:"delta_images,omitempty"`
	WebSearch         bool              `json:"web_search,omitempty"`
	Effort            string            `json:"effort"`
	Thinking          string            `json:"thinking"`
	Locale            string            `json:"locale"`
	Timezone          string            `json:"timezone"`
}

func (c *client) complete(ctx context.Context, p completion, head func(), emit func(json.RawMessage) error) error {
	if p.Model == "" || p.Prompt == "" {
		return &apiError{Status: 400, Message: "Model and prompt are required"}
	}
	if len(p.ConversationID) > 256 || strings.ContainsAny(p.ConversationID, "\r\n\x00") || len(p.History) > 8192 || len(p.Model) > 256 || len(p.ContextKey) > 256 || len(p.RequestKey) > 256 || len(p.TurnKey) > 256 {
		return &apiError{Status: 400, Message: "Invalid conversation_id"}
	}
	release, e := c.guard.begin(ctx)
	if e != nil {
		return e
	}
	defer release()
	var state *conversation
	conv := ""
	oneShotConv := ""
	parent := uuid()
	promptToSend := p.Prompt
	usedBaseLen := 0
	reusedConv := false
	if p.ConversationID != "" {
		var matchedParent string
		var useDelta bool
		state, matchedParent, useDelta, e = c.conversation(ctx, p)
		if e != nil {
			return e
		}
		conv = state.uuid
		if p.RequestKey == "" {
			hash := sha256.Sum256([]byte(p.Prompt))
			p.RequestKey = hex.EncodeToString(hash[:])
		}
		if state.requestKey == p.RequestKey {
			return &apiError{Status: 409, Message: "This conversation turn already completed; send new history or use a new conversation_id"}
		}
		if matchedParent != "" {
			parent = matchedParent
			reusedConv = true
		}
		if useDelta && p.DeltaPrompt != "" {
			promptToSend = p.DeltaPrompt
			usedBaseLen = p.BaseHistoryLength
			reusedConv = true
		}
	} else {
		conv, e = c.create(ctx)
		if e != nil {
			return e
		}
		oneShotConv = conv
		defer func() {
			if oneShotConv != "" {
				c.delete(oneShotConv)
			}
		}()
	}
	org, e := c.organization(ctx)
	if e != nil {
		return e
	}
	toolsField := []any{}
	if p.WebSearch {
		toolsField = []any{map[string]any{"type": "web_search_v0", "name": "web_search"}}
	}
	sendCompletion := func(targetConv, targetParent, targetPrompt string, imgs []imageAttachment) (*http.Response, string, []string, error) {
		fileUUIDs, uploadErr := c.uploadImages(ctx, org, imgs, "/chat/"+targetConv)
		if uploadErr != nil {
			return nil, "", nil, uploadErr
		}
		filesField := any([]any{})
		if len(fileUUIDs) > 0 {
			filesField = fileUUIDs
		}
		asst := uuid()
		body := map[string]any{
			"prompt": targetPrompt, "model": p.Model, "effort": p.Effort, "thinking_mode": p.Thinking,
			"timezone": p.Timezone, "locale": p.Locale, "parent_message_uuid": targetParent,
			"turn_message_uuids": map[string]string{"human_message_uuid": uuid(), "assistant_message_uuid": asst},
			"tools":              toolsField, "attachments": []any{}, "files": filesField, "sync_sources": []any{}, "rendering_mode": "messages",
			"create_conversation_params": map[string]any{"name": "", "model": p.Model, "include_conversation_preferences": true, "is_temporary": true, "tool_search_mode": "auto"},
		}
		resp, reqErr := c.request(ctx, "POST", "/api/organizations/"+url.PathEscape(org)+"/chat_conversations/"+url.PathEscape(targetConv)+"/completion", body, "/chat/"+targetConv)
		return resp, asst, fileUUIDs, reqErr
	}
	imagesToUpload := p.Images
	if usedBaseLen > 0 {
		imagesToUpload = p.DeltaImages
	}
	resp, assistant, fileUUIDs, e := sendCompletion(conv, parent, promptToSend, imagesToUpload)
	if e != nil {
		var api *apiError
		if errors.As(e, &api) && api.Status == 404 && ctx.Err() == nil && (reusedConv || len(fileUUIDs) > 0) {
			// A retained temporary conversation or uploaded attachment returned 404
			// on Claude web; transparently recreate a fresh conversation and upload
			// full images once instead of leaking 404 and forcing account failover.
			if state != nil {
				c.forgetConversation(p.ConversationID, state)
				state = nil
			} else if oneShotConv != "" {
				c.delete(oneShotConv)
				oneShotConv = ""
			}
			freshConv, createErr := c.create(ctx)
			if createErr != nil {
				return createErr
			}
			conv = freshConv
			if p.ConversationID != "" {
				state = &conversation{uuid: freshConv, model: p.Model, contextKey: p.ContextKey, used: time.Now()}
				c.conversations[p.ConversationID] = state
			} else {
				oneShotConv = freshConv
			}
			parent = uuid()
			promptToSend = p.Prompt
			usedBaseLen = 0
			resp, assistant, _, e = sendCompletion(conv, parent, promptToSend, p.Images)
		}
	}
	if e != nil {
		if state != nil {
			// Keep an already-committed conversation alive across transient
			// pre-stream failures (429/502/503/504) so A -> B -> A failback
			// can resume from the last committed node without rebuilding.
			var api *apiError
			transient := errors.As(e, &api) && (api.Status == 429 || api.Status == 502 || api.Status == 503 || api.Status == 504)
			if state.parent == "" || !transient {
				c.forgetConversation(p.ConversationID, state)
			}
		}
		return e
	}
	defer resp.Body.Close()
	head()
	e = readSSE(ctx, resp.Body, func(raw json.RawMessage) error {
		var event struct {
			Type  string `json:"type"`
			Error struct {
				Type      string `json:"type"`
				ErrorType string `json:"error_type"`
				Message   string `json:"message"`
			} `json:"error"`
			MessageLimit *struct {
				Type    string `json:"type"`
				Windows map[string]struct {
					Status      string  `json:"status"`
					ResetsAt    int64   `json:"resets_at"`
					Utilization float64 `json:"utilization"`
				} `json:"windows"`
			} `json:"message_limit"`
		}
		_ = json.Unmarshal(raw, &event)
		if event.Type == "error" {
			status := 502
			typ := event.Error.Type
			if typ == "" {
				typ = event.Error.ErrorType
			}
			switch typ {
			case "rate_limit_error":
				status = 429
			case "authentication_error":
				status = 401
			case "permission_error":
				status = 403
			}
			msg := "Claude stream reported an upstream error"
			errType := sanitizeDiag(typ, 64)
			errMsg := sanitizeDiag(event.Error.Message, 180)
			switch {
			case errType != "" && errMsg != "":
				msg += " (" + errType + ": " + errMsg + ")"
			case errType != "":
				msg += " (" + errType + ")"
			case errMsg != "":
				msg += " (" + errMsg + ")"
			}
			return &apiError{Status: status, Message: msg, RetryAfter: c.guard.observe(status, "")}
		}
		if event.Type == "message_limit" && event.MessageLimit != nil {
			if w5h, ok := event.MessageLimit.Windows["5h"]; ok {
				if strings.EqualFold(w5h.Status, "rejected") || w5h.Utilization >= 1.0 {
					if secs := w5h.ResetsAt - time.Now().Unix(); secs > 0 {
						c.guard.observe(429, fmt.Sprintf("%d", secs))
					}
				}
			}
		}
		return emit(raw)
	})
	if state != nil {
		if e != nil {
			c.forgetConversation(p.ConversationID, state)
		} else {
			state.parent = assistant
			state.used = time.Now()
			state.contextKey = p.ContextKey
			state.historyLength = len(p.History)
			state.historyHash = historyHash(p.History)
			state.requestKey = p.RequestKey
			state.turnKey = p.TurnKey
			state.recordNode(usedBaseLen, p.History, assistant)
		}
	}
	return e
}

// A successful stream must have message_stop, including when the last frame has no blank line.
func readSSE(ctx context.Context, r io.Reader, emit func(json.RawMessage) error) error {
	scan := bufio.NewScanner(r)
	scan.Buffer(make([]byte, 64<<10), maxEventBytes)
	var data []string
	dataBytes := 0
	event := ""
	stopped := false
	flush := func() error {
		if len(data) == 0 {
			event = ""
			return nil
		}
		raw := []byte(strings.Join(data, "\n"))
		data = nil
		dataBytes = 0
		var evt map[string]json.RawMessage
		if json.Unmarshal(raw, &evt) != nil || evt == nil {
			return &apiError{Status: 502, Message: "Invalid Claude stream event"}
		}
		if _, ok := evt["type"]; !ok {
			evt["type"], _ = json.Marshal(event)
			var encoded bytes.Buffer
			enc := json.NewEncoder(&encoded)
			enc.SetEscapeHTML(false)
			if err := enc.Encode(evt); err != nil {
				return &apiError{Status: 502, Message: "Invalid Claude stream event"}
			}
			raw = encoded.Bytes()
		}
		event = ""
		var typ string
		_ = json.Unmarshal(evt["type"], &typ)
		if typ == "message_stop" {
			stopped = true
		}
		return emit(raw)
	}
	for scan.Scan() {
		if e := ctx.Err(); e != nil {
			return e
		}
		line := scan.Text()
		if line == "" {
			if e := flush(); e != nil {
				return e
			}
			if stopped {
				return nil
			}
			continue
		}
		field, value, _ := strings.Cut(line, ":")
		value = strings.TrimPrefix(value, " ")
		switch field {
		case "event":
			event = value
		case "data":
			dataBytes += len(value) + 1
			if dataBytes > maxEventBytes {
				return &apiError{Status: 502, Message: "Claude stream event exceeds size limit"}
			}
			data = append(data, value)
		}
	}
	if e := scan.Err(); e != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return &apiError{Status: 502, Message: "Claude stream read failed"}
	}
	if e := flush(); e != nil {
		return e
	}
	if !stopped {
		return &apiError{Status: 502, Message: "Claude stream ended before message_stop"}
	}
	return nil
}

func publicError(err error) *apiError {
	var e *apiError
	if errors.As(err, &e) {
		return e
	}
	if errors.Is(err, context.Canceled) {
		return &apiError{Status: 499, Message: "Request cancelled"}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &apiError{Status: 504, Message: "Claude web request timed out"}
	}
	return &apiError{Status: 502, Message: "Claude web backend failed"}
}
