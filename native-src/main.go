// google-transport multiplexes Google HTTP requests over stdin/stdout NDJSON.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	chunkSize = 32 << 10
	window    = 4
	maxLine   = 96 << 20 // 64 MiB envelope plus base64 and headers
)

// encoding/json handles the base64 conversion for Body and outgoing chunks.
type command struct {
	Type, Upstream string
	ID             uint64
	Method, Path   string
	Headers        [][2]string
	Body           []byte
	Credits        int
}

type frame map[string]any

type call struct {
	ctx     context.Context
	cancel  context.CancelCauseFunc
	credits chan struct{}
}

func (c *call) grant(n int) {
	for range min(n, window) {
		select {
		case c.credits <- struct{}{}:
		default:
			return
		}
	}
}

// Mirror the bridge's officialUrl restrictions.
func endpoint(raw string) *url.URL {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil ||
		strings.HasSuffix(u.Host, ":") || strings.ContainsAny(raw, "?#") {
		return nil
	}
	host := strings.ToLower(u.Hostname())
	if host == "" || (strings.Contains(host, ":") && !strings.HasPrefix(u.Host, "[")) {
		return nil
	}
	if port := u.Port(); port != "" {
		if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
			return nil
		}
	}
	ip, _ := netip.ParseAddr(host)
	if host == "localhost" || ip.IsLoopback() {
		return u
	}
	if u.Scheme == "https" && (u.Port() == "" || u.Port() == "443") {
		switch host {
		case "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com", "autopush-cloudcode-pa.googleapis.com":
			return u
		}
	}
	return nil
}

func newClient() *http.Client {
	transport := &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		DialContext:         (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		TLSHandshakeTimeout: 15 * time.Second,
		DisableCompression:  true,
		TLSNextProto:        make(map[string]func(string, *tls.Conn) http.RoundTripper),
		TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{"http/1.1"}},
		IdleConnTimeout:     90 * time.Second,
	}
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

type bridge struct {
	base   string
	client *http.Client
	output *json.Encoder
	mu     sync.Mutex
	active sync.Map // request ID -> *call
	wg     sync.WaitGroup
}

func (b *bridge) send(msg frame) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.output.Encode(msg)
}

func (b *bridge) forward(c *call, m command) error {
	if !strings.HasPrefix(m.Path, "/") || strings.HasPrefix(m.Path, "//") || strings.Contains(m.Path, "#") {
		return errors.New("invalid request path")
	}
	req, err := http.NewRequestWithContext(c.ctx, m.Method, b.base+m.Path, bytes.NewReader(m.Body))
	if err != nil {
		return err
	}
	req.GetBody = nil              // Never let net/http rewind and replay a request body.
	req.Header["User-Agent"] = nil // Suppress Go's default when the caller supplied none.
	for _, pair := range m.Headers {
		req.Header.Add(pair[0], pair[1])
	}

	// Waiting for credit or stdout to drain is intentional backpressure.
	res, err := b.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	headers := make([][2]string, 0, len(res.Header))
	for name, values := range res.Header {
		for _, value := range values {
			headers = append(headers, [2]string{name, value})
		}
	}
	if err := b.send(frame{"type": "res", "id": m.ID, "status": res.StatusCode, "headers": headers}); err != nil {
		return err
	}
	buf := make([]byte, chunkSize)
	for {
		select {
		case <-c.ctx.Done():
			return c.ctx.Err()
		case <-c.credits:
		}
		n, readErr := res.Body.Read(buf)
		if err := c.ctx.Err(); err != nil {
			return err
		}
		if n == 0 && readErr == nil {
			c.grant(1)
			continue
		}
		if n > 0 {
			if err := b.send(frame{"type": "data", "id": m.ID, "chunk": buf[:n]}); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

func (b *bridge) start(parent context.Context, m command) bool {
	ctx, cancel := context.WithCancelCause(parent)
	c := &call{ctx, cancel, make(chan struct{}, window)}
	if _, exists := b.active.LoadOrStore(m.ID, c); exists {
		cancel(nil)
		return false
	}
	c.grant(window)
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		defer cancel(nil)
		err := b.forward(c, m)
		b.active.Delete(m.ID)
		if parent.Err() != nil {
			return
		}
		// Raw transport errors can echo credentials, URLs, or proxy replies.
		switch cause := context.Cause(ctx); {
		case cause == context.Canceled:
			b.send(frame{"type": "err", "id": m.ID, "code": "ABORTED", "message": "request canceled"})
		case err != nil:
			b.send(frame{"type": "err", "id": m.ID, "code": "UPSTREAM_ERROR", "message": "upstream request failed"})
		default:
			b.send(frame{"type": "end", "id": m.ID})
		}
	}()
	return true
}

func run(in io.Reader, out io.Writer) int {
	b := bridge{output: json.NewEncoder(out)}
	fatal := func(message string) int {
		b.send(frame{"type": "fatal", "message": message})
		return 1
	}
	lines := bufio.NewScanner(in)
	lines.Buffer(make([]byte, 64<<10), maxLine)
	var init command
	if !lines.Scan() {
		if lines.Err() != nil {
			return fatal("could not read init")
		}
		return 0
	}
	if json.Unmarshal(lines.Bytes(), &init) != nil || init.Type != "init" || endpoint(init.Upstream) == nil {
		return fatal("expected init with a valid upstream")
	}
	b.base = strings.TrimRight(init.Upstream, "/")
	b.client = newClient()
	ctx, cancel := context.WithCancel(context.Background())
	defer b.client.CloseIdleConnections()
	defer b.wg.Wait()
	defer cancel()
	if b.send(frame{"type": "ready"}) != nil {
		return 1
	}
	for lines.Scan() {
		var m command
		if json.Unmarshal(lines.Bytes(), &m) != nil {
			return fatal("invalid input frame")
		}
		switch m.Type {
		case "req":
			if !b.start(ctx, m) {
				return fatal("duplicate request ID")
			}
		case "ack", "cancel":
			if value, ok := b.active.Load(m.ID); ok {
				c := value.(*call)
				if m.Type == "cancel" {
					c.cancel(nil)
				} else {
					c.grant(m.Credits)
				}
			}
		case "shutdown":
			return 0
		default:
			return fatal("unexpected input frame")
		}
	}
	if lines.Err() != nil {
		return fatal("could not read input frame")
	}
	return 0
}

func main() {
	os.Exit(run(os.Stdin, os.Stdout))
}
