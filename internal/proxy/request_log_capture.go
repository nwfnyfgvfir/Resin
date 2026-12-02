package proxy

import (
	"bytes"
	"io"
	"net/http"
)

// headerWireLen returns canonical wire-format header bytes length.
func headerWireLen(header http.Header) int64 {
	_, totalLen, _ := captureHeadersWithLimit(header, 0)
	return int64(totalLen)
}

func captureHeadersWithLimit(header http.Header, maxBytes int) ([]byte, int, bool) {
	if len(header) == 0 {
		return nil, 0, false
	}
	capture := headerCaptureWriter{maxBytes: maxBytes, payload: []byte{}}
	_ = header.Write(&capture)
	if capture.totalLen == 0 {
		return nil, 0, false
	}
	return capture.payload, capture.totalLen, len(capture.payload) < capture.totalLen
}

// headerCaptureWriter counts the canonical header bytes while storing a bounded prefix.
type headerCaptureWriter struct {
	maxBytes int
	totalLen int
	payload  []byte
}

func (w *headerCaptureWriter) Write(p []byte) (int, error) {
	n := w.captureLen(len(p))
	w.payload = append(w.payload, p[:n]...)
	return len(p), nil
}

// WriteString allows http.Header.Write to pass large values without copying them first.
func (w *headerCaptureWriter) WriteString(s string) (int, error) {
	n := w.captureLen(len(s))
	w.payload = append(w.payload, s[:n]...)
	return len(s), nil
}

func (w *headerCaptureWriter) captureLen(n int) int {
	w.totalLen += n
	if w.maxBytes < 0 {
		return n
	}
	n = min(n, w.maxBytes-len(w.payload))
	needed := len(w.payload) + n
	if needed > cap(w.payload) {
		capacity := min(w.maxBytes, max(64, needed, 2*cap(w.payload)))
		grown := make([]byte, len(w.payload), capacity)
		copy(grown, w.payload)
		w.payload = grown
	}
	return n
}

type payloadCaptureReadCloser struct {
	rc       io.ReadCloser
	maxBytes int
	payload  bytes.Buffer
	totalLen int
}

func newPayloadCaptureReadCloser(rc io.ReadCloser, maxBytes int) *payloadCaptureReadCloser {
	return &payloadCaptureReadCloser{
		rc:       rc,
		maxBytes: maxBytes,
	}
}

func (c *payloadCaptureReadCloser) Read(p []byte) (int, error) {
	n, err := c.rc.Read(p)
	if n > 0 {
		c.totalLen += n
		if c.maxBytes < 0 {
			_, _ = c.payload.Write(p[:n])
		} else {
			remaining := c.maxBytes - c.payload.Len()
			if remaining > 0 {
				if n <= remaining {
					_, _ = c.payload.Write(p[:n])
				} else {
					_, _ = c.payload.Write(p[:remaining])
				}
			}
		}
	}
	return n, err
}

func (c *payloadCaptureReadCloser) Close() error {
	return c.rc.Close()
}

func (c *payloadCaptureReadCloser) Payload() []byte {
	return c.payload.Bytes()
}

func (c *payloadCaptureReadCloser) TotalLen() int {
	return c.totalLen
}

func (c *payloadCaptureReadCloser) Truncated() bool {
	return c.totalLen > c.payload.Len()
}

// countingReadCloser wraps a body stream and records total read bytes.
type countingReadCloser struct {
	rc      io.ReadCloser
	total   int64
	readErr error
}

func newCountingReadCloser(rc io.ReadCloser) *countingReadCloser {
	return &countingReadCloser{rc: rc}
}

func (c *countingReadCloser) Read(p []byte) (int, error) {
	n, err := c.rc.Read(p)
	if n > 0 {
		c.total += int64(n)
	}
	if err != nil && err != io.EOF {
		c.readErr = err
	}
	return n, err
}

func (c *countingReadCloser) Close() error {
	return c.rc.Close()
}

func (c *countingReadCloser) Total() int64 {
	return c.total
}

// countingReadWriteCloser wraps a bidirectional stream and records
// bytes read/written independently.
type countingReadWriteCloser struct {
	rwc        io.ReadWriteCloser
	totalRead  int64
	totalWrite int64
}

func newCountingReadWriteCloser(rwc io.ReadWriteCloser) *countingReadWriteCloser {
	return &countingReadWriteCloser{rwc: rwc}
}

func (c *countingReadWriteCloser) Read(p []byte) (int, error) {
	n, err := c.rwc.Read(p)
	if n > 0 {
		c.totalRead += int64(n)
	}
	return n, err
}

func (c *countingReadWriteCloser) Write(p []byte) (int, error) {
	n, err := c.rwc.Write(p)
	if n > 0 {
		c.totalWrite += int64(n)
	}
	return n, err
}

func (c *countingReadWriteCloser) Close() error {
	return c.rwc.Close()
}

func (c *countingReadWriteCloser) TotalRead() int64 {
	return c.totalRead
}

func (c *countingReadWriteCloser) TotalWrite() int64 {
	return c.totalWrite
}
