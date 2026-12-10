package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"regexp"
	"strings"
	"time"
)

var enrollmentCode, credentialFile string
var enrollOnly bool
var credentialFilePattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{16,128}$`)

// Persist before redeeming: a failed response must never lose the pending credential.
func enrollAgent(server, code, path, existing string) (string, error) {
	value := existing
	data, err := os.ReadFile(path)
	if err == nil {
		value = strings.TrimSpace(string(data))
	} else if !os.IsNotExist(err) {
		return "", err
	}
	if value == "" {
		secret := make([]byte, 32)
		if _, err := rand.Read(secret); err != nil { return "", err }
		value = hex.EncodeToString(secret)
	}
	if !credentialFilePattern.MatchString(value) { return "", fmt.Errorf("invalid local credential") }
	if os.IsNotExist(err) {
		file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil { return "", err }
		_, writeErr := file.WriteString(value + "\n")
		syncErr := file.Sync()
		closeErr := file.Close()
		if writeErr != nil { return "", writeErr }
		if syncErr != nil { return "", syncErr }
		if closeErr != nil { return "", closeErr }
	}
	if code != "" {
		digest := sha256.Sum256([]byte(value))
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := postJSONWithContext(ctx, server+"/api/clients/enroll", map[string]string{
			"enrollment": code, "token_hash": "sha256:" + hex.EncodeToString(digest[:]),
		}, ""); err != nil { return "", fmt.Errorf("enrollment failed: %w", err) }
	}
	return value, nil
}
