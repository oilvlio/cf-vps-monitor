package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

type publicIPStackCache struct {
	ip        string
	ok        bool
	err       string
	probedAt  int64
	expiresAt time.Time
}

type PublicIPProbeStackStatus struct {
	OK       bool   `json:"ok"`
	IP       string `json:"ip,omitempty"`
	Source   string `json:"source,omitempty"`
	Error    string `json:"error,omitempty"`
	ProbedAt int64  `json:"probed_at,omitempty"`
}

type PublicIPProbeStatus struct {
	Mode string                   `json:"mode"`
	IPv4 PublicIPProbeStackStatus `json:"ipv4"`
	IPv6 PublicIPProbeStackStatus `json:"ipv6"`
}


func outboundIP(network, address string) string {
	conn, err := net.DialTimeout(network, address, time.Second)
	if err != nil {
		return ""
	}
	defer conn.Close()

	if addr, ok := conn.LocalAddr().(*net.UDPAddr); ok && addr.IP != nil {
		return addr.IP.String()
	}
	return ""
}

func fallbackInterfaceIPs() (string, string) {
	var ipv4, ipv6 string
	interfaces, err := net.Interfaces()
	if err != nil {
		return "", ""
	}

	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}

		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch value := addr.(type) {
			case *net.IPNet:
				ip = value.IP
			case *net.IPAddr:
				ip = value.IP
			}
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
				continue
			}
			if ip4 := ip.To4(); ip4 != nil {
				if ipv4 == "" {
					ipv4 = ip4.String()
				}
				continue
			}
			if ip.To16() != nil && ipv6 == "" {
				ipv6 = ip.String()
			}
		}
	}

	return ipv4, ipv6
}

func publicIPHTTPClient(network string) *http.Client {
	dialer := &net.Dialer{Timeout: publicIPProbeTimeout}
	return &http.Client{
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: func(ctx context.Context, _ string, addr string) (net.Conn, error) {
				return dialer.DialContext(ctx, network, addr)
			},
			TLSHandshakeTimeout: publicIPProbeTimeout,
			// 探测间隔长且每次新建 Transport，连接无法复用，读完响应即关闭。
			DisableKeepAlives: true,
		},
		Timeout: publicIPProbeTimeout,
	}
}

func extractPublicIP(body string, wantIPv6 bool) string {
	fields := strings.FieldsFunc(body, func(r rune) bool {
		return !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F') || r == '.' || r == ':')
	})
	for _, field := range fields {
		ip := net.ParseIP(strings.Trim(field, "[]"))
		if ip == nil || isBlockedTargetIP(ip) {
			continue
		}
		if (ip.To4() == nil) == wantIPv6 {
			return ip.String()
		}
	}
	return ""
}

func isPublicIPString(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	ip := net.ParseIP(trimmed)
	return ip != nil && !isBlockedTargetIP(ip)
}

func fetchPublicIPFromURLs(client *http.Client, urls []string, wantIPv6 bool) (string, string) {
	lastErr := ""
	for _, rawURL := range urls {
		// 每个探测 URL 独立分配超时预算，避免首个地址超时耗尽后续备用源。
		ctx, cancel := context.WithTimeout(context.Background(), publicIPProbeTimeout)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			cancel()
			lastErr = err.Error()
			continue
		}
		setAgentRequestHeaders(req)
		resp, err := client.Do(req)
		if err != nil {
			cancel()
			lastErr = err.Error()
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, publicIPProbeBodyLimit))
		_ = resp.Body.Close()
		cancel()
		if readErr != nil {
			lastErr = readErr.Error()
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			lastErr = fmt.Sprintf("http %d", resp.StatusCode)
			continue
		}
		if ip := extractPublicIP(string(body), wantIPv6); ip != "" {
			return ip, ""
		}
		lastErr = "invalid ip response"
	}
	if lastErr == "" {
		lastErr = "no probe urls configured"
	}
	return "", lastErr
}

func resetPublicIPCache() {
	publicIPCache.Lock()
	publicIPCache.v4 = publicIPStackCache{}
	publicIPCache.v6 = publicIPStackCache{}
	publicIPCache.Unlock()
}

func applyAgentPolicyMeta(policy agentPolicy, preparer *reportPreparer) bool {
	if ver := strings.TrimSpace(policy.PolicyVersion); ver != "" {
		appliedPolicyVersion.Store(ver)
	} else if ver := strings.TrimSpace(policy.PingPolicyVersion); ver != "" {
		appliedPolicyVersion.Store(ver)
	}

	if policy.Runtime != nil {
		if policy.Runtime.ReconnectSec > 0 {
			dynamicReconnectSec.Store(int64(policy.Runtime.ReconnectSec))
		}
		if lvlName := strings.TrimSpace(policy.Runtime.LogLevel); lvlName != "" {
			if lvl, err := parseLogLevel(lvlName); err == nil {
				currentLogLevel.Store(lvl)
			}
		}
	}

	nextMode := "auto"
	if policy.PublicIP != nil {
		switch strings.ToLower(strings.TrimSpace(policy.PublicIP.Probe)) {
		case "on", "off", "auto":
			nextMode = strings.ToLower(strings.TrimSpace(policy.PublicIP.Probe))
		}
	} else if policy.PublicIPProbe {
		nextMode = "on"
	}

	publicIPPolicyState.Lock()
	prevMode := publicIPPolicyState.probeMode
	publicIPPolicyState.probeMode = nextMode
	if policy.PublicIP != nil {
		if policy.PublicIP.OkTTLSec > 0 {
			publicIPPolicyState.okTTL = time.Duration(policy.PublicIP.OkTTLSec) * time.Second
		}
		if policy.PublicIP.RetryTTLSec > 0 {
			publicIPPolicyState.retryTTL = time.Duration(policy.PublicIP.RetryTTLSec) * time.Second
		}
		if !publicIPv4URLsFromCLI && len(policy.PublicIP.V4URLs) > 0 {
			publicIPPolicyState.v4URLs = append([]string(nil), policy.PublicIP.V4URLs...)
		}
		if !publicIPv6URLsFromCLI && len(policy.PublicIP.V6URLs) > 0 {
			publicIPPolicyState.v6URLs = append([]string(nil), policy.PublicIP.V6URLs...)
		}
	}
	publicIPPolicyState.Unlock()

	if nextMode == "off" {
		if prevMode != "off" {
			resetPublicIPCache()
		}
		return false
	}
	if prevMode != nextMode && nextMode == "on" {
		resetPublicIPCache()
		if preparer != nil {
			preparer.lastBasicInfoAt = time.Time{}
		}
		return true
	}
	return false
}

func currentPublicIPConfig() (mode string, okTTL, retryTTL time.Duration, v4URLs, v6URLs []string) {
	publicIPPolicyState.RLock()
	defer publicIPPolicyState.RUnlock()
	mode = publicIPPolicyState.probeMode
	if mode == "" {
		mode = "auto"
	}
	okTTL = publicIPPolicyState.okTTL
	if okTTL <= 0 {
		okTTL = basicInfoRefreshInterval
	}
	retryTTL = publicIPPolicyState.retryTTL
	if retryTTL <= 0 {
		retryTTL = 5 * time.Minute
	}
	v4URLs = append([]string(nil), publicIPPolicyState.v4URLs...)
	v6URLs = append([]string(nil), publicIPPolicyState.v6URLs...)
	return
}

func probePublicIPOnce(wantIPv6 bool, urls []string) publicIPStackCache {
	network := "tcp4"
	if wantIPv6 {
		network = "tcp6"
	}
	ip, errStr := fetchPublicIPFromURLs(publicIPHTTPClient(network), urls, wantIPv6)
	return publicIPStackCache{
		ip:       ip,
		ok:       ip != "",
		err:      errStr,
		probedAt: time.Now().UnixMilli(),
	}
}

func cachedPublicIPStack(wantIPv6 bool, okTTL, retryTTL time.Duration, urls []string) publicIPStackCache {
	now := time.Now()
	publicIPCache.Lock()
	entry := publicIPCache.v4
	if wantIPv6 {
		entry = publicIPCache.v6
	}
	if now.Before(entry.expiresAt) {
		publicIPCache.Unlock()
		return entry
	}
	publicIPCache.Unlock()

	network := "tcp4"
	if wantIPv6 {
		network = "tcp6"
	}
	ip, errStr := fetchPublicIPFromURLs(publicIPHTTPClient(network), urls, wantIPv6)
	probedAt := time.Now().UnixMilli()
	ttl := okTTL
	if ip == "" {
		ttl = retryTTL
	}
	next := publicIPStackCache{
		ip:        ip,
		ok:        ip != "",
		err:       errStr,
		probedAt:  probedAt,
		expiresAt: time.Now().Add(ttl),
	}
	publicIPCache.Lock()
	if wantIPv6 {
		publicIPCache.v6 = next
	} else {
		publicIPCache.v4 = next
	}
	publicIPCache.Unlock()
	return next
}

func localIPAddresses() (string, string) {
	mode, okTTL, retryTTL, v4URLs, v6URLs := currentPublicIPConfig()

	outV4 := outboundIP("udp4", "1.1.1.1:80")
	srcV4 := "outbound"
	if outV4 == "" {
		srcV4 = ""
	}
	outV6 := outboundIP("udp6", "[2606:4700:4700::1111]:80")
	srcV6 := "outbound"
	if outV6 == "" {
		srcV6 = ""
	}
	if outV4 == "" || outV6 == "" {
		fbV4, fbV6 := fallbackInterfaceIPs()
		if outV4 == "" && fbV4 != "" {
			outV4 = fbV4
			srcV4 = "interface"
		}
		if outV6 == "" && fbV6 != "" {
			outV6 = fbV6
			srcV6 = "interface"
		}
	}

	natV4 := !isPublicIPString(outV4)
	natV6 := !isPublicIPString(outV6)
	publicIPCache.Lock()
	natBootV4 := publicIPCache.natBootV4
	natBootV6 := publicIPCache.natBootV6
	needNatBootV4 := mode == "off" && natV4 && !publicIPCache.natBootProbed4
	needNatBootV6 := mode == "off" && natV6 && !publicIPCache.natBootProbed6
	useNatBootV4 := mode == "off" && natV4 && !needNatBootV4 && publicIPCache.natBootProbed4
	useNatBootV6 := mode == "off" && natV6 && !needNatBootV6 && publicIPCache.natBootProbed6
	publicIPCache.Unlock()

	needV4 := mode == "on" || (mode == "auto" && natV4) || needNatBootV4
	needV6 := mode == "on" || (mode == "auto" && natV6) || needNatBootV6

	var probeV4, probeV6 publicIPStackCache
	if useNatBootV4 {
		probeV4 = natBootV4
	}
	if useNatBootV6 {
		probeV6 = natBootV6
	}
	var wg sync.WaitGroup
	if needV4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if needNatBootV4 {
				probeV4 = probePublicIPOnce(false, v4URLs)
				publicIPCache.Lock()
				publicIPCache.natBootV4 = probeV4
				publicIPCache.natBootProbed4 = true
				publicIPCache.Unlock()
				return
			}
			probeV4 = cachedPublicIPStack(false, okTTL, retryTTL, v4URLs)
		}()
	}
	if needV6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if needNatBootV6 {
				probeV6 = probePublicIPOnce(true, v6URLs)
				publicIPCache.Lock()
				publicIPCache.natBootV6 = probeV6
				publicIPCache.natBootProbed6 = true
				publicIPCache.Unlock()
				return
			}
			probeV6 = cachedPublicIPStack(true, okTTL, retryTTL, v6URLs)
		}()
	}
	wg.Wait()
	needV4 = needV4 || useNatBootV4
	needV6 = needV6 || useNatBootV6

	status := &PublicIPProbeStatus{Mode: mode}

	finalV4 := outV4
	if needV4 {
		status.IPv4 = PublicIPProbeStackStatus{
			OK:       probeV4.ok,
			IP:       probeV4.ip,
			Source:   "probe",
			Error:    probeV4.err,
			ProbedAt: probeV4.probedAt,
		}
		if probeV4.ip != "" {
			finalV4 = probeV4.ip
		}
	} else {
		status.IPv4 = PublicIPProbeStackStatus{
			OK:     isPublicIPString(outV4),
			IP:     outV4,
			Source: srcV4,
		}
	}

	finalV6 := outV6
	if needV6 {
		status.IPv6 = PublicIPProbeStackStatus{
			OK:       probeV6.ok,
			IP:       probeV6.ip,
			Source:   "probe",
			Error:    probeV6.err,
			ProbedAt: probeV6.probedAt,
		}
		if probeV6.ip != "" {
			finalV6 = probeV6.ip
		}
	} else {
		status.IPv6 = PublicIPProbeStackStatus{
			OK:     isPublicIPString(outV6),
			IP:     outV6,
			Source: srcV6,
		}
	}

	lastPublicIPProbeStatus.Lock()
	lastPublicIPProbeStatus.status = status
	lastPublicIPProbeStatus.Unlock()

	return finalV4, finalV6
}

