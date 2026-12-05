package main

import (
	"errors"
	"net/http"
	"testing"
	"time"
)

func TestParseICMPRTTMillis(t *testing.T) {
	cases := []struct {
		name   string
		output string
		want   float64
		ok     bool
	}{
		{
			name:   "linux english",
			output: "64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=12.3 ms",
			want:   12.3,
			ok:     true,
		},
		{
			name:   "windows english",
			output: "Reply from 1.1.1.1: bytes=32 time=8ms TTL=57",
			want:   8,
			ok:     true,
		},
		{
			name:   "macos fractional",
			output: "64 bytes from 1.1.1.1: icmp_seq=0 ttl=57 time=9.123 ms",
			want:   9.123,
			ok:     true,
		},
		{
			name:   "localized chinese",
			output: "来自 1.1.1.1 的回复: 字节=32 时间=15ms TTL=57",
			want:   15,
			ok:     true,
		},
		{
			name:   "localized german comma decimal",
			output: "Antwort von 1.1.1.1: Bytes=32 Zeit=1,5 ms TTL=57",
			want:   1.5,
			ok:     true,
		},
		{
			name:   "below one millisecond uses less-than",
			output: "64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time<1 ms",
			want:   1,
			ok:     true,
		},
		{
			name:   "request timed out",
			output: "Request timed out.",
			ok:     false,
		},
		{
			name:   "empty",
			output: "",
			ok:     false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := parseICMPRTTMillis([]byte(tc.output))
			if ok != tc.ok {
				t.Fatalf("parseICMPRTTMillis(%q) ok = %v, want %v", tc.output, ok, tc.ok)
			}
			if ok && got != tc.want {
				t.Fatalf("parseICMPRTTMillis(%q) = %v, want %v", tc.output, got, tc.want)
			}
		})
	}
}

func TestParseRetryAfterHeader(t *testing.T) {
	now := time.Date(2026, time.December, 2, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		name  string
		value string
		want  time.Duration
	}{
		{name: "seconds", value: "30", want: 30 * time.Second},
		{name: "zero clamps to one second", value: "0", want: time.Second},
		{name: "negative clamps to one second", value: "-5", want: time.Second},
		{name: "at ceiling", value: "3600", want: time.Hour},
		{name: "above ceiling clamps to one hour", value: "7200", want: time.Hour},
		{name: "http date in the future", value: now.Add(45 * time.Second).Format(http.TimeFormat), want: 45 * time.Second},
		{name: "http date in the past clamps to one second", value: now.Add(-time.Minute).Format(http.TimeFormat), want: time.Second},
		{name: "empty", value: "", want: 0},
		{name: "invalid", value: "soon", want: 0},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := parseRetryAfterHeader(tc.value, now); got != tc.want {
				t.Fatalf("parseRetryAfterHeader(%q) = %s, want %s", tc.value, got, tc.want)
			}
		})
	}
}

func TestParseProbeURLList(t *testing.T) {
	got := parseProbeURLList(" https://api.ipify.org , http://example.com/ip ,https://api.ipify.org ")
	want := []string{"https://api.ipify.org", "http://example.com/ip"}
	if len(got) != len(want) {
		t.Fatalf("parseProbeURLList() = %v, want %v", got, want)
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("parseProbeURLList()[%d] = %q, want %q", index, got[index], want[index])
		}
	}

	for _, raw := range []string{"", "ftp://example.com", "not a url", "example.com", "https:///missing-host"} {
		if urls := parseProbeURLList(raw); len(urls) != 0 {
			t.Fatalf("parseProbeURLList(%q) = %v, want empty", raw, urls)
		}
	}
}

func TestProbeConcurrencyLimit(t *testing.T) {
	cases := []struct {
		tasks int
		want  int
	}{
		{tasks: 0, want: maxConcurrentProbes},
		{tasks: 1, want: 1},
		{tasks: 3, want: 3},
		{tasks: maxConcurrentProbes, want: maxConcurrentProbes},
		{tasks: maxConcurrentProbes + 100, want: maxConcurrentProbes},
	}
	for _, tc := range cases {
		if got := probeConcurrencyLimit(tc.tasks); got != tc.want {
			t.Fatalf("probeConcurrencyLimit(%d) = %d, want %d", tc.tasks, got, tc.want)
		}
	}
}

func TestWebSocketReconnectDelayForAttempt(t *testing.T) {
	oldReconnectInterval := reconnectInterval
	reconnectInterval = 5
	defer func() { reconnectInterval = oldReconnectInterval }()

	// 指数退避并带 ±20% 抖动，所以按区间断言。
	assertBetween := func(name string, got, low, high time.Duration) {
		t.Helper()
		if got < low || got > high {
			t.Fatalf("%s = %s, want within [%s, %s]", name, got, low, high)
		}
	}

	assertBetween("attempt 0", webSocketReconnectDelayForAttempt(errors.New("dial tcp timeout"), 0), 4*time.Second, 6*time.Second)
	assertBetween("attempt 1", webSocketReconnectDelayForAttempt(errors.New("dial tcp timeout"), 1), 8*time.Second, 12*time.Second)
	// shift 封顶为 5：base 5s * 32 = 160s。
	assertBetween("attempt 5", webSocketReconnectDelayForAttempt(errors.New("dial tcp timeout"), 5), 128*time.Second, 192*time.Second)
	assertBetween("attempt 10", webSocketReconnectDelayForAttempt(errors.New("dial tcp timeout"), 10), 128*time.Second, 192*time.Second)

	// 认证失败固定 10 分钟，不参与退避也不加抖动。
	if got := webSocketReconnectDelayForAttempt(errors.New("401 Unauthorized"), 7); got != 10*time.Minute {
		t.Fatalf("auth failure delay = %s, want 10m", got)
	}

	// 429 握手的 Retry-After 优先于退避，并只做正向抖动（不能早于服务端允许的时间）。
	handshake := &webSocketHandshakeError{status: "429 Too Many Requests", statusCode: 429, retryAfter: 2 * time.Minute}
	for i := 0; i < 20; i++ {
		got := webSocketReconnectDelayForAttempt(handshake, 3)
		if got < 2*time.Minute || got > 2*time.Minute+24*time.Second {
			t.Fatalf("429 Retry-After delay = %s, want within [2m, 2m24s]", got)
		}
	}
}
