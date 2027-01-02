package main

import (
	"bytes"
	"compress/gzip"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"testing"
	"time"
)

type reply struct {
	Type, Code, Message string
	ID                  uint64
	Status              int
	Headers             [][2]string
	Chunk               []byte
}

type session struct {
	t      *testing.T
	in     *io.PipeWriter
	frames chan reply
}

func check(t *testing.T, ok bool, format string, args ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(format, args...)
	}
}

// Each json.Encoder write must be a complete, newline-terminated frame.
func (s *session) Write(p []byte) (int, error) {
	var msg reply
	if json.Unmarshal(p, &msg) != nil {
		return 0, fmt.Errorf("invalid NDJSON: %q", p)
	}
	s.frames <- msg
	return len(p), nil
}

func (s *session) send(msg frame) {
	s.t.Helper()
	if err := json.NewEncoder(s.in).Encode(msg); err != nil {
		s.t.Fatal(err)
	}
}

func (s *session) next(kind string, id uint64) reply {
	s.t.Helper()
	select {
	case m := <-s.frames:
		check(s.t, m.Type == kind && m.ID == id, "expected %s %d, got %s %d %s", kind, id, m.Type, m.ID, m.Code)
		return m
	case <-time.After(5 * time.Second):
		s.t.Fatalf("timed out waiting for %s %d", kind, id)
		return reply{}
	}
}

func startSession(t *testing.T, handler http.HandlerFunc) *session {
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	r, w := io.Pipe()
	s := &session{t, w, make(chan reply, 32)}
	done := make(chan int, 1)
	go func() { defer r.Close(); done <- run(r, s) }()
	t.Cleanup(func() {
		w.Close()
		select {
		case code := <-done:
			check(t, code == 0, "exit code %d", code)
		case <-time.After(5 * time.Second):
			t.Error("helper did not exit")
		}
	})
	s.send(frame{"type": "init", "upstream": server.URL})
	s.next("ready", 0)
	return s
}

func TestTLSHTTP11Only(t *testing.T) {
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		check(t, r.TLS.NegotiatedProtocol == "http/1.1" && r.Proto == "HTTP/1.1", "ALPN %q, HTTP %q", r.TLS.NegotiatedProtocol, r.Proto)
	}))
	server.EnableHTTP2 = true
	server.TLS = &tls.Config{NextProtos: []string{"h2", "http/1.1"}}
	server.StartTLS()
	defer server.Close()
	client := newClient()
	defer client.CloseIdleConnections()
	cfg := client.Transport.(*http.Transport).TLSClientConfig
	check(t, cfg.RootCAs == nil && cfg.MinVersion == tls.VersionTLS12, "unexpected TLS configuration")
	roots := x509.NewCertPool()
	roots.AddCert(server.Certificate())
	cfg.RootCAs = roots
	res, err := client.Get(server.URL)
	check(t, err == nil, "%v", err)
	res.Body.Close()
}

func TestHeadersBodyAndRedirect(t *testing.T) {
	var raw bytes.Buffer
	gz := gzip.NewWriter(&raw)
	gz.Write([]byte("raw compressed body"))
	gz.Close()
	s := startSession(t, func(w http.ResponseWriter, r *http.Request) {
		check(t, r.Method == "POST" && r.RequestURI == "/v1internal:test?alt=sse", "unexpected request or followed redirect: %s %s", r.Method, r.RequestURI)
		for _, name := range []string{"Accept", "Accept-Language", "Sec-Fetch-Mode", "Accept-Encoding", "User-Agent"} {
			_, ok := r.Header[name]
			check(t, !ok, "injected %s", name)
		}
		body, _ := io.ReadAll(r.Body)
		check(t, bytes.Equal(body, []byte{0, 255}) && slices.Equal(r.Header.Values("X-Test"), []string{"a", "b"}), "request body or duplicate headers changed")
		w.Header().Add("Set-Cookie", "a=1")
		w.Header().Add("Set-Cookie", "b=2")
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Location", "/redirected")
		w.WriteHeader(302)
		w.Write(raw.Bytes())
	})
	s.send(frame{"type": "req", "id": 1, "method": "POST", "path": "/v1internal:test?alt=sse", "body": "AP8=",
		"headers": [][2]string{{"x-test", "a"}, {"X-Test", "b"}}})
	r := s.next("res", 1)
	check(t, r.Status == 302, "unexpected status %d", r.Status)
	for _, want := range [][2]string{{"Location", "/redirected"}, {"Content-Encoding", "gzip"}, {"Set-Cookie", "a=1"}, {"Set-Cookie", "b=2"}} {
		check(t, slices.Contains(r.Headers, want), "missing response header %v in %d %v", want, r.Status, r.Headers)
	}
	check(t, bytes.Equal(s.next("data", 1).Chunk, raw.Bytes()), "compressed body changed")
	s.next("end", 1)
	s.send(frame{"type": "shutdown"})
}

func TestStreamCompletesWithBatchedCredits(t *testing.T) {
	body := bytes.Repeat([]byte("stream"), 50000)
	s := startSession(t, func(w http.ResponseWriter, r *http.Request) {
		check(t, r.UserAgent() == "caller" && r.Header.Get("Accept-Encoding") == "br", "caller-supplied headers changed")
		w.Write(body)
	})
	s.send(frame{"type": "req", "id": 1, "path": "/", "headers": [][2]string{{"user-agent", "caller"}, {"accept-encoding", "br"}}})
	s.next("res", 1)
	var got bytes.Buffer
	for i := 1; got.Len() < len(body); i++ {
		chunk := s.next("data", 1).Chunk
		check(t, len(chunk) > 0 && len(chunk) <= 32768, "chunk size %d", len(chunk))
		got.Write(chunk)
		if i%4 == 0 {
			s.send(frame{"type": "ack", "id": 1, "credits": 4})
		}
	}
	s.next("end", 1)
	check(t, bytes.Equal(got.Bytes(), body), "stream bytes changed")
}

func TestProxySelection(t *testing.T) {
	// ProxyFromEnvironment caches its first lookup. Isolate this test in a fresh process.
	if os.Getenv("MAGPIE_PROXY_TEST") != "1" {
		cmd := exec.Command(os.Args[0], "-test.run=^TestProxySelection$")
		cmd.Env = append(os.Environ(), "MAGPIE_PROXY_TEST=1", "HTTP_PROXY=http://wrong:80", "HTTPS_PROXY=http://right:8080", "NO_PROXY=autopush-cloudcode-pa.googleapis.com")
		out, err := cmd.CombinedOutput()
		check(t, err == nil, "%v %s", err, out)
		return
	}
	for _, tc := range []struct{ host, want string }{
		{"daily-cloudcode-pa.googleapis.com", "http://right:8080"},
		{"autopush-cloudcode-pa.googleapis.com", ""},
	} {
		req, _ := http.NewRequest("GET", "https://"+tc.host, nil)
		u, err := newClient().Transport.(*http.Transport).Proxy(req)
		check(t, err == nil && (u == nil) == (tc.want == "") && (u == nil || u.String() == tc.want), "unexpected proxy %v, err %v", u, err)
	}
}
