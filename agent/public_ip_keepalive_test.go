package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestPublicIPProbeClosesConnection(t *testing.T) {
	t.Setenv("NO_PROXY", "127.0.0.1")
	closed := make(chan struct{}, 1)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("8.8.8.8\n"))
	}))
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateClosed {
			select {
			case closed <- struct{}{}:
			default:
			}
		}
	}
	server.Start()
	defer server.Close()

	if ip, errStr := fetchPublicIPFromURLs(publicIPHTTPClient("tcp4"), []string{server.URL}, false); ip != "8.8.8.8" {
		t.Fatalf("probe = (%q, %q)", ip, errStr)
	}
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("probe connection was kept alive")
	}
}
