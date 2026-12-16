package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// The spool between ci's slots and operator (ci-runner.md § How it runs), the minter's protocol: a
// slot writes a 32-hex nonce to requests/slot-N, the answer is jit/slot-N (the nonce, the runner
// config, repository and authorized runs for GitHub, 0640, written whole), the slot writes the nonce to
// requests/ack-N once it read it and the answer is deleted at once (else after answerTTL).
// Requests are untrusted (any ci process can write them): a regular file, never followed through a
// link, at most 64 bytes, a 32-hex nonce.
type Spool struct {
	Requests string
	Answers  string
}

var (
	noncePattern  = regexp.MustCompile(`^[0-9a-f]{32}$`)
	configPattern = regexp.MustCompile(`^[A-Za-z0-9+/=]+$`)
)

// An answer nobody picked up goes after this (the minter's CI_ANSWER_TTL).
const answerTTL = 60 * time.Second

// readNonce: the nonce in a request or ack file, or "" when it is not one.
func readNonce(path string) string {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 64))
	if err != nil {
		return ""
	}
	nonce := strings.TrimRight(string(data), "\n")
	if !noncePattern.MatchString(nonce) {
		return ""
	}
	return nonce
}

// Waiting: the nonce of each of the slots that asks (a valid request), by slot.
func (s Spool) Waiting(slots []int) map[int]string {
	waiting := map[int]string{}
	for _, slot := range slots {
		if nonce := readNonce(filepath.Join(s.Requests, fmt.Sprintf("slot-%d", slot))); nonce != "" {
			waiting[slot] = nonce
		}
	}
	return waiting
}

// Answer writes the slot's answer whole and withdraws its request.
func (s Spool) Answer(slot int, nonce, config, repo string, allowed ...int64) error {
	if !noncePattern.MatchString(nonce) || !configPattern.MatchString(config) ||
		!repoPattern.MatchString(repo) {
		return fmt.Errorf("slot %d: refusing a malformed answer", slot)
	}
	return s.publish(slot, nonce, config, repo, allowed...)
}

func (s Spool) publish(slot int, nonce, config, repo string, allowed ...int64) error {
	body := fmt.Sprintf("%s\n%s\n%s\n", nonce, config, repo)
	// Fourth line: only the workflow runs authorized when this runner was minted.
	if len(allowed) > 0 {
		for _, id := range allowed {
			if id <= 0 {
				return fmt.Errorf("invalid authorized run")
			}
			body += fmt.Sprintf("%d ", id)
		}
		body += "\n"
	}
	if err := writeWhole(filepath.Join(s.Answers, fmt.Sprintf("slot-%d", slot)), []byte(body), 0o640); err != nil {
		return err
	}
	request := filepath.Join(s.Requests, fmt.Sprintf("slot-%d", slot))
	if readNonce(request) == nonce {
		os.Remove(request)
	}
	return nil
}

// Tidy: answers their slot acknowledged go at once, those nobody picked up after answerTTL; the
// acks go. Only the listener's slots (the minter tidies the same way for all: either may first).
func (s Spool) Tidy(slots []int, now time.Time) {
	for _, slot := range slots {
		answer := filepath.Join(s.Answers, fmt.Sprintf("slot-%d", slot))
		ack := filepath.Join(s.Requests, fmt.Sprintf("ack-%d", slot))
		if _, err := os.Lstat(ack); err == nil {
			if nonce := readNonce(ack); nonce != "" && firstLine(answer) == nonce {
				os.Remove(answer)
			}
			os.Remove(ack)
		}
		if info, err := os.Lstat(answer); err == nil && now.Sub(info.ModTime()) > answerTTL {
			os.Remove(answer)
		}
	}
}

// Answered: whether the slot's answer (not yet picked up) carries the nonce.
func (s Spool) Answered(slot int, nonce string) bool {
	return firstLine(filepath.Join(s.Answers, fmt.Sprintf("slot-%d", slot))) == nonce
}

func firstLine(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	line, _, _ := strings.Cut(string(data), "\n")
	return line
}
