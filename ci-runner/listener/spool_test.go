package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const nonceA = "0123456789abcdef0123456789abcdef"
const nonceB = "fedcba9876543210fedcba9876543210"

func testSpool(t *testing.T) Spool {
	t.Helper()
	dir := t.TempDir()
	s := Spool{Requests: filepath.Join(dir, "requests"), Answers: filepath.Join(dir, "jit")}
	for _, d := range []string{s.Requests, s.Answers} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return s
}

func write(t *testing.T, path, text string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestSpoolReadsOnlyValidRequests(t *testing.T) {
	s := testSpool(t)
	write(t, filepath.Join(s.Requests, "slot-13"), nonceA+"\n")
	write(t, filepath.Join(s.Requests, "slot-14"), "not a nonce\n")
	write(t, filepath.Join(s.Requests, "slot-15"), strings.Repeat("a", 100))
	os.Symlink(filepath.Join(s.Requests, "slot-13"), filepath.Join(s.Requests, "slot-16"))
	write(t, filepath.Join(s.Requests, "slot-3"), nonceB+"\n")
	waiting := s.Waiting([]int{13, 14, 15, 16})
	if len(waiting) != 1 || waiting[13] != nonceA {
		t.Fatalf("waiting %v: a nonce, a regular file, the listener's slots only", waiting)
	}
}

func TestSpoolAnswersWholeAndTidies(t *testing.T) {
	s := testSpool(t)
	request := filepath.Join(s.Requests, "slot-13")
	write(t, request, nonceA+"\n")
	if err := s.Answer(13, nonceA, "SEVDUkVU", "acme/web"); err != nil {
		t.Fatal(err)
	}
	answer := filepath.Join(s.Answers, "slot-13")
	data, _ := os.ReadFile(answer)
	info, _ := os.Stat(answer)
	if string(data) != nonceA+"\nSEVDUkVU\nacme/web\n" || info.Mode().Perm() != 0o640 {
		t.Fatalf("answer %q %v", data, info.Mode())
	}
	if _, err := os.Stat(request); !os.IsNotExist(err) {
		t.Fatal("the answered request is withdrawn")
	}
	if err := s.Answer(14, nonceA, "not base64!", "acme/web"); err == nil {
		t.Fatal("a malformed config is refused")
	}
	// An ack of another nonce leaves the answer; its own takes it.
	write(t, filepath.Join(s.Requests, "ack-13"), nonceB+"\n")
	s.Tidy([]int{13}, time.Now())
	if _, err := os.Stat(answer); err != nil {
		t.Fatal("an ack of another nonce leaves the answer")
	}
	write(t, filepath.Join(s.Requests, "ack-13"), nonceA+"\n")
	s.Tidy([]int{13}, time.Now())
	if _, err := os.Stat(answer); !os.IsNotExist(err) {
		t.Fatal("acknowledged: gone")
	}
	// Nobody picked it up: gone after a minute.
	s.Answer(13, nonceA, "SEVDUkVU", "acme/web")
	s.Tidy([]int{13}, time.Now().Add(2*time.Minute))
	if _, err := os.Stat(answer); !os.IsNotExist(err) {
		t.Fatal("an answer nobody picked up goes after the TTL")
	}
}
