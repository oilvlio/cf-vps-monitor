package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestHTTPPolicyFailureFallsBackToIdleCadence(t *testing.T) {
	previousServer, previousInterval := serverURL, reportInterval
	t.Cleanup(func() { serverURL, reportInterval = previousServer, previousInterval })
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/clients/policy" {
			http.Error(w, "unavailable", 503)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"success"}`))
	}))
	defer server.Close()
	serverURL, reportInterval = server.URL, 3
	intervals := make(chan int, 2)
	done := make(chan struct{})
	go func() {
		defer close(done)
		runHTTPReporterWithPreparer(ctx, &reportPreparer{lastBasicInfoAt: time.Now(), collect: func(interval int) Report {
			intervals <- interval
			return Report{Timestamp: time.Now().UnixMilli(), ReportInterval: interval}
		}})
	}()
	select {
	case interval := <-intervals:
		if interval != 120 {
			t.Errorf("fallback interval = %d, want 120", interval)
		}
	case <-time.After(2 * time.Second):
		t.Error("missing fallback report")
	}
	select {
	case <-intervals:
		t.Error("continued fast sampling after policy failure")
	case <-time.After(3200 * time.Millisecond):
	}
	cancel()
	<-done
}
