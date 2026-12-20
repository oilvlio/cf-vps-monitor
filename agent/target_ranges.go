package main

import (
	_ "embed"
	"encoding/json"
	"net"
)

// Shared with the Worker's Webhook validator; embedded so Agent binaries remain standalone.
//
//go:embed blocked-target-cidrs.json
var blockedTargetCIDRsJSON []byte

var blockedPingTargetCIDRs = func() []*net.IPNet {
	var ranges []string
	if err := json.Unmarshal(blockedTargetCIDRsJSON, &ranges); err != nil {
		panic(err)
	}
	return mustParseCIDRs(ranges...)
}()
