package proxy

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func newForwardHTTPTestClient(t *testing.T, events EventEmitter) *http.Client {
	t.Helper()
	env := newProxyE2EEnv(t)
	proxy := NewForwardProxy(ForwardProxyConfig{
		ProxyToken: "tok",
		Router:     env.router,
		Pool:       env.pool,
		Events:     events,
	})
	server := httptest.NewServer(proxy)
	t.Cleanup(server.Close)
	t.Cleanup(proxy.transportPool.CloseAll)
	proxyURL, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	proxyURL.User = url.UserPassword("plat.acct", "tok")
	transport := &http.Transport{Proxy: http.ProxyURL(proxyURL)}
	t.Cleanup(transport.CloseIdleConnections)
	return &http.Client{Transport: transport, Timeout: 3 * time.Second}
}

func TestForwardProxy_AbortsTruncatedChunkedResponse(t *testing.T) {
	// This payload is large enough to reach the client before the abort.
	payload := strings.Repeat("partial", 2048)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.(http.Flusher).Flush()
		_, _ = io.WriteString(w, payload)
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler)
	}))
	defer upstream.Close()

	events := newMockEventEmitter()
	resp, err := newForwardHTTPTestClient(t, events).Get(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || len(body) == 0 || !strings.HasPrefix(payload, string(body)) || !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("response status=%d body bytes=%d error=%v", resp.StatusCode, len(body), err)
	}
	select {
	case event := <-events.logCh:
		if event.NetOK || event.HTTPStatus != http.StatusOK || event.ResinError != ErrUpstreamRequestFailed.ResinError ||
			event.UpstreamStage != "forward_upstream_to_client_copy" || event.IngressBytes < int64(len(body)) {
			t.Fatalf("incorrect log for truncated response: %+v", event)
		}
		if finished := <-events.finishedCh; finished.NetOK {
			t.Fatal("truncated response was counted as successful")
		}
	case <-time.After(time.Second):
		t.Fatal("expected request log")
	}
}

func TestForwardProxy_FlushesEventStream(t *testing.T) {
	const firstEvent, lastEvent = "data: first\n\n", "data: last\n\n"
	sendFirst, sendLast := make(chan struct{}), make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		flusher := w.(http.Flusher)
		flusher.Flush()
		select {
		case <-sendFirst:
		case <-r.Context().Done():
			return
		}
		_, _ = io.WriteString(w, firstEvent)
		flusher.Flush()
		select {
		case <-sendLast:
			_, _ = io.WriteString(w, lastEvent)
		case <-r.Context().Done():
		}
	}))
	defer upstream.Close()

	resp, err := newForwardHTTPTestClient(t, nil).Get(upstream.URL)
	if err != nil {
		t.Fatalf("did not receive headers while the stream was open: %v", err)
	}
	defer resp.Body.Close()
	close(sendFirst)
	if got := string(readExactly(t, resp.Body, len(firstEvent))); got != firstEvent {
		t.Fatalf("first event=%q", got)
	}
	close(sendLast)
	body, err := io.ReadAll(resp.Body)
	if err != nil || string(body) != lastEvent {
		t.Fatalf("last event=%q error=%v", body, err)
	}
}

func TestShouldRecordForwardCopyFailure(t *testing.T) {
	t.Run("NilError", func(t *testing.T) {
		req := httptest.NewRequest("GET", "http://example.com", nil)
		if shouldRecordForwardCopyFailure(req, nil) {
			t.Fatal("nil copy error should not be recorded as failure")
		}
	})

	t.Run("ClientCanceledContext", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		req := httptest.NewRequest("GET", "http://example.com", nil).WithContext(ctx)
		if shouldRecordForwardCopyFailure(req, genericErr{}) {
			t.Fatal("client-canceled request should not penalize node health")
		}
	})

	t.Run("ContextCanceledError", func(t *testing.T) {
		req := httptest.NewRequest("GET", "http://example.com", nil)
		if shouldRecordForwardCopyFailure(req, canceledErr{}) {
			t.Fatal("context canceled errors should not penalize node health")
		}
	})

	t.Run("UpstreamTimeout", func(t *testing.T) {
		req := httptest.NewRequest("GET", "http://example.com", nil)
		if !shouldRecordForwardCopyFailure(req, deadlineExceededErr{}) {
			t.Fatal("upstream timeout should be recorded as node failure")
		}
	})

	t.Run("GenericUpstreamError", func(t *testing.T) {
		req := httptest.NewRequest("GET", "http://example.com", nil)
		err := errors.New("upstream read failed")
		if !shouldRecordForwardCopyFailure(req, err) {
			t.Fatal("generic upstream read error should be recorded as node failure")
		}
	})
}
