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
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

type reply struct {
	Type, GoVersion, Code, Message string
	ID                             uint64
	Status                         int
	Headers                        [][2]string
	Chunk                          []byte
}

func (r reply) header() http.Header {
	h := make(http.Header)
	for _, pair := range r.Headers {
		h.Add(pair[0], pair[1])
	}
	return h
}

type session struct {
	t      *testing.T
	in     *io.PipeWriter
	frames chan reply
}

// Each json.Encoder write must be a complete, newline-terminated frame.
func (s *session) Write(p []byte) (int, error) {
	var msg reply
	if !bytes.HasSuffix(p, []byte("\n")) || json.Unmarshal(p, &msg) != nil {
		return 0, fmt.Errorf("invalid NDJSON")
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
		if m.Type != kind || m.ID != id {
			s.t.Fatalf("expected %s %d, got %s %d %s", kind, id, m.Type, m.ID, m.Code)
		}
		return m
	case <-time.After(5 * time.Second):
		s.t.Fatalf("timed out waiting for %s %d", kind, id)
		return reply{}
	}
}

func startSession(t *testing.T, handler http.HandlerFunc) *session {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	r, w := io.Pipe()
	s := &session{t, w, make(chan reply, 32)}
	done := make(chan int, 1)
	go func() {
		defer r.Close()
		done <- run(r, s)
	}()
	t.Cleanup(func() {
		w.Close()
		select {
		case code := <-done:
			if code != 0 {
				t.Errorf("exit code %d", code)
			}
		case <-time.After(5 * time.Second):
			t.Error("helper did not exit")
		}
	})
	s.send(frame{"type": "init", "upstream": server.URL, "proxy": ""})
	if s.next("ready", 0).GoVersion == "" {
		t.Fatal("missing Go version")
	}
	return s
}

func TestTLSHTTP11Only(t *testing.T) {
	var seen *tls.ClientHelloInfo
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS.NegotiatedProtocol != "http/1.1" || r.Proto != "HTTP/1.1" {
			t.Errorf("ALPN %q, HTTP %q", r.TLS.NegotiatedProtocol, r.Proto)
		}
	}))
	server.EnableHTTP2 = true
	server.TLS = &tls.Config{
		NextProtos: []string{"h2", "http/1.1"},
		GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			seen = hello
			return nil, nil
		},
	}
	server.StartTLS()
	defer server.Close()
	roots := x509.NewCertPool()
	roots.AddCert(server.Certificate())
	probe := func(client *http.Client) *tls.ClientHelloInfo {
		seen = nil
		res, err := client.Get(server.URL)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if seen == nil {
			t.Fatal("missing ClientHello")
		}
		return seen
	}

	client := newClient("")
	defer client.CloseIdleConnections()
	cfg := client.Transport.(*http.Transport).TLSClientConfig
	if cfg.RootCAs != nil || cfg.MinVersion != tls.VersionTLS12 {
		t.Fatal("unexpected TLS configuration")
	}
	cfg.RootCAs = roots
	got := probe(client)

	ref := &http.Client{Transport: &http.Transport{
		TLSNextProto:    make(map[string]func(string, *tls.Conn) http.RoundTripper),
		TLSClientConfig: &tls.Config{RootCAs: roots, NextProtos: []string{"http/1.1"}},
	}}
	defer ref.CloseIdleConnections()
	want := probe(ref)

	if !slices.Equal(got.SupportedProtos, []string{"http/1.1"}) ||
		!slices.Equal(got.SupportedVersions, want.SupportedVersions) ||
		!slices.Equal(got.CipherSuites, want.CipherSuites) ||
		!slices.Equal(got.SupportedCurves, want.SupportedCurves) ||
		!slices.Equal(got.SignatureSchemes, want.SignatureSchemes) ||
		!slices.Equal(got.SupportedProtos, want.SupportedProtos) {
		t.Fatalf("ClientHello mismatch:\ngot  versions=%v ciphers=%v curves=%v sigs=%v alpn=%v\nwant versions=%v ciphers=%v curves=%v sigs=%v alpn=%v",
			got.SupportedVersions, got.CipherSuites, got.SupportedCurves, got.SignatureSchemes, got.SupportedProtos,
			want.SupportedVersions, want.CipherSuites, want.SupportedCurves, want.SignatureSchemes, want.SupportedProtos)
	}
	// Ensure go.mod stays on Go 1.27+ defaults (ML-KEM enabled, legacy SHA-1 disabled).
	if !slices.Contains(got.SupportedCurves, tls.X25519MLKEM768) {
		t.Fatalf("missing X25519MLKEM768 in %v", got.SupportedCurves)
	}
	if slices.Contains(got.SignatureSchemes, tls.PKCS1WithSHA1) || slices.Contains(got.SignatureSchemes, tls.ECDSAWithSHA1) {
		t.Fatalf("unexpected SHA-1 signature scheme in %v", got.SignatureSchemes)
	}
}

func TestHeadersBodyAndRedirect(t *testing.T) {
	var raw bytes.Buffer
	gz := gzip.NewWriter(&raw)
	gz.Write([]byte("raw compressed body"))
	gz.Close()
	s := startSession(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.RequestURI != "/v1internal:test?alt=sse" {
			t.Errorf("unexpected request or followed redirect: %s %s", r.Method, r.RequestURI)
			return
		}
		for _, name := range []string{"Accept", "Accept-Language", "Sec-Fetch-Mode", "Accept-Encoding", "User-Agent"} {
			if _, ok := r.Header[name]; ok {
				t.Errorf("injected %s", name)
			}
		}
		body, err := io.ReadAll(r.Body)
		if err != nil || !bytes.Equal(body, []byte{0, 255}) || !slices.Equal(r.Header.Values("X-Test"), []string{"a", "b"}) {
			t.Error("request body or duplicate headers changed")
		}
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
	h := r.header()
	if r.Status != 302 || h.Get("Location") != "/redirected" || h.Get("Content-Encoding") != "gzip" ||
		!slices.Equal(h.Values("Set-Cookie"), []string{"a=1", "b=2"}) {
		t.Fatalf("unexpected response %d %v", r.Status, h)
	}
	if !bytes.Equal(s.next("data", 1).Chunk, raw.Bytes()) {
		t.Fatal("compressed body changed")
	}
	s.next("end", 1)
	s.send(frame{"type": "shutdown"})
}

func TestInvalidRequestsStayLocal(t *testing.T) {
	s := startSession(t, func(w http.ResponseWriter, r *http.Request) {
		t.Error("invalid request forwarded")
	})
	for _, path := range []string{"//127.0.0.1/secret", "http://127.0.0.1/secret", "/%ZZsecret"} {
		s.send(frame{"type": "req", "id": 1, "path": path})
		if m := s.next("err", 1); m.Code != "UPSTREAM_ERROR" || strings.Contains(m.Message, "secret") {
			t.Errorf("unsafe response %v", m)
		}
	}
}

func TestStreamCompletesWithBatchedCredits(t *testing.T) {
	body := bytes.Repeat([]byte("stream"), 50000)
	s := startSession(t, func(w http.ResponseWriter, r *http.Request) {
		if r.UserAgent() != "caller" || r.Header.Get("Accept-Encoding") != "br" {
			t.Error("caller-supplied headers changed")
		}
		w.Write(body)
	})
	s.send(frame{"type": "req", "id": 1, "path": "/", "headers": [][2]string{{"user-agent", "caller"}, {"accept-encoding", "br"}}})
	s.next("res", 1)
	var got bytes.Buffer
	for i := 1; got.Len() < len(body); i++ {
		chunk := s.next("data", 1).Chunk
		if len(chunk) == 0 || len(chunk) > 32768 {
			t.Fatalf("chunk size %d", len(chunk))
		}
		got.Write(chunk)
		if i%4 == 0 {
			s.send(frame{"type": "ack", "id": 1, "credits": 4})
		}
	}
	s.next("end", 1)
	if !bytes.Equal(got.Bytes(), body) {
		t.Fatal("stream bytes changed")
	}
}

func TestCreditWindowAndCancel(t *testing.T) {
	canceled := make(chan struct{})
	s := startSession(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/headers" {
			<-r.Context().Done()
			return
		}
		w.Header().Set("Content-Length", "1000000")
		w.(http.Flusher).Flush()
		w.Write(make([]byte, 12*chunkSize))
		<-r.Context().Done()
		close(canceled)
	})
	s.send(frame{"type": "req", "id": 1, "path": "/stream", "timeoutMs": 200})
	s.next("res", 1)
	for range 4 {
		if n := len(s.next("data", 1).Chunk); n == 0 || n > 32768 {
			t.Fatalf("chunk size %d", n)
		}
	}
	// The first request must stay paused, even across another request's longer deadline.
	s.send(frame{"type": "req", "id": 2, "path": "/headers", "timeoutMs": 300})
	if m := s.next("err", 2); m.Code != "TIMEOUT" {
		t.Fatal(m.Code)
	}
	s.send(frame{"type": "ack", "id": 1, "credits": 1})
	s.next("data", 1)
	s.send(frame{"type": "cancel", "id": 1})
	if m := s.next("err", 1); m.Code != "ABORTED" {
		t.Fatal(m.Code)
	}
	select {
	case <-canceled:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream did not see cancellation")
	}
}

// A local RoundTripper lets synctest advance the clock without network I/O.
type pausedUpstream struct{}

func (pausedUpstream) RoundTrip(req *http.Request) (*http.Response, error) {
	time.Sleep(time.Hour)
	if err := req.Context().Err(); err != nil {
		return nil, err
	}
	body, writer := io.Pipe()
	go func() {
		defer writer.Close()
		io.WriteString(writer, "first")
		time.Sleep(time.Hour)
		io.WriteString(writer, "second")
	}()
	return &http.Response{StatusCode: http.StatusOK, Body: body}, nil
}

func TestNonpositiveTimeoutAllowsLongHeaderAndStreamPauses(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &session{t: t, frames: make(chan reply, 4)}
		b := bridge{base: "http://localhost", client: &http.Client{Transport: pausedUpstream{}}, output: json.NewEncoder(s)}
		for _, timeout := range []int32{0, -1} {
			b.start(t.Context(), command{ID: 1, Path: "/", TimeoutMs: timeout})
			b.wg.Wait()
			s.next("res", 1)
			for _, want := range []string{"first", "second"} {
				if got := string(s.next("data", 1).Chunk); got != want {
					t.Fatalf("timeout %d: got %q, want %q", timeout, got, want)
				}
			}
			s.next("end", 1)
		}
	})
}

func TestExplicitIdleTimeoutResets(t *testing.T) {
	s := startSession(t, func(w http.ResponseWriter, r *http.Request) {
		w.(http.Flusher).Flush()
		for range 3 {
			select {
			case <-r.Context().Done():
				return
			case <-time.After(120 * time.Millisecond):
				w.Write([]byte("x"))
				w.(http.Flusher).Flush()
			}
		}
		<-r.Context().Done()
	})
	s.send(frame{"type": "req", "id": 1, "path": "/", "timeoutMs": 300})
	s.next("res", 1)
	for range 3 {
		s.next("data", 1)
	}
	if m := s.next("err", 1); m.Code != "TIMEOUT" {
		t.Fatal(m.Code)
	}
}

func TestEOFWithActiveRequest(t *testing.T) {
	canceled := make(chan struct{})
	s := startSession(t, func(w http.ResponseWriter, r *http.Request) {
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(canceled)
	})
	s.send(frame{"type": "req", "id": 1, "path": "/"})
	s.next("res", 1)
	s.in.Close()
	select {
	case <-canceled:
	case <-time.After(3 * time.Second):
		t.Fatal("EOF did not cancel upstream")
	}
}

func TestRejectInvalidConfig(t *testing.T) {
	for _, m := range []frame{
		{"type": "req", "path": "/"},
		{"type": "init", "upstream": "https://cloudcode-pa.googleapis.com.invalid"},
		{"type": "init", "upstream": "http://cloudcode-pa.googleapis.com"},
		{"type": "init", "upstream": "http://secret@127.0.0.1"},
		{"type": "init", "upstream": "http://localhost", "proxy": "http://secret@host:65536"},
		{"type": "init", "upstream": "http://localhost", "proxy": "ftp://host"},
		{"type": "init", "upstream": "http://localhost", "proxy": "http://::1:8888"},
		{"type": "init", "upstream": "http://localhost", "proxy": "http://bad..host.invalid"},
		{"type": "init", "upstream": "http://localhost", "proxy": "http://999.1.2.3"},
		{"type": "init", "upstream": "http://localhost", "proxy": "http://-bad.invalid"},
		{"type": "init", "upstream": "http://localhost", "proxy": "http://bad!.invalid"},
		{"type": "init", "upstream": "http://::1:8888"},
		{"type": "init", "upstream": "http://localhost", "proxy": "http://host/?secret"},
	} {
		var in, out bytes.Buffer
		json.NewEncoder(&in).Encode(m)
		var response reply
		if run(&in, &out) == 0 || json.Unmarshal(out.Bytes(), &response) != nil || response.Type != "fatal" || strings.Contains(out.String(), "secret") {
			t.Errorf("invalid config was not rejected safely: %s", out.String())
		}
	}
}

func TestProxySelection(t *testing.T) {
	// ProxyFromEnvironment caches its first lookup. Isolate this test in a fresh process.
	if os.Getenv("MAGPIE_PROXY_TEST") != "1" {
		cmd := exec.Command(os.Args[0], "-test.run=^TestProxySelection$")
		cmd.Env = append(os.Environ(), "MAGPIE_PROXY_TEST=1", "HTTP_PROXY=http://wrong:80", "HTTPS_PROXY=http://right:8080", "NO_PROXY=autopush-cloudcode-pa.googleapis.com")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v %s", err, out)
		}
		return
	}
	for _, tc := range []struct{ proxy, host, want string }{
		{"", "daily-cloudcode-pa.googleapis.com", "http://right:8080"},
		{"", "autopush-cloudcode-pa.googleapis.com", ""},
		{"https://proxy:1234", "daily-cloudcode-pa.googleapis.com", "https://proxy:1234"},
		{"http://[::1]:8888", "daily-cloudcode-pa.googleapis.com", "http://[::1]:8888"},
		{"http://proxy-2.internal:8080", "daily-cloudcode-pa.googleapis.com", "http://proxy-2.internal:8080"},
	} {
		req, _ := http.NewRequest("GET", "https://"+tc.host, nil)
		u, err := newClient(tc.proxy).Transport.(*http.Transport).Proxy(req)
		if err != nil || (u == nil && tc.want != "") || (u != nil && u.String() != tc.want) {
			t.Errorf("unexpected proxy %v, err %v", u, err)
		}
	}
}
