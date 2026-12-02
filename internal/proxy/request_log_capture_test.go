package proxy

import (
	"bytes"
	"net/http"
	"strings"
	"testing"
)

func TestCaptureHeadersWithLimitBoundsBackingArray(t *testing.T) {
	headers := http.Header{
		"A-First":   {"  first\t", "second"},
		"Bad Field": {"ignored"},
		"X-Large":   {strings.Repeat("x", 64*1024)},
	}
	var wire bytes.Buffer
	if err := headers.Write(&wire); err != nil {
		t.Fatal(err)
	}
	for _, limit := range []int{-1, 0, 7, 4096, wire.Len(), wire.Len() + 1} {
		payload, total, truncated := captureHeadersWithLimit(headers, limit)
		want := wire.Bytes()
		if limit >= 0 {
			want = want[:min(limit, len(want))]
			if cap(payload) > limit {
				t.Errorf("limit %d retained a backing array of %d bytes", limit, cap(payload))
			}
		}
		if payload == nil || !bytes.Equal(payload, want) || total != wire.Len() || truncated != (len(want) < wire.Len()) {
			t.Errorf("limit %d returned len=%d total=%d truncated=%t", limit, len(payload), total, truncated)
		}
	}
	if got := headerWireLen(headers); got != int64(wire.Len()) {
		t.Fatalf("wire length=%d, want %d", got, wire.Len())
	}
	if payload, total, truncated := captureHeadersWithLimit(nil, 0); payload != nil || total != 0 || truncated {
		t.Fatalf("unexpected data for empty headers: %v, %d, %t", payload, total, truncated)
	}
}
