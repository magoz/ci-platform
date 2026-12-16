package main

import (
	"errors"
	"strings"
	"testing"
)

// --delete-sets refuses while box-listener.service serves a set it would delete; another tag's
// sets (the proofs') go, and a stopped service refuses nothing.
func TestDeleteSetsRefusedWhileTheServiceServesThem(t *testing.T) {
	config := func(tag string) Config {
		c, err := NewConfig(map[string]string{"CI_PERSONAL_LOGIN": "acme", "CI_LISTENER_SLOTS": "7-16",
			"CI_LISTENER_REPOS": "acme/web acme/drawing", "CI_LISTENER_SET_TAG": tag})
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	live := func() (Config, error) { return config(""), nil }
	running, stopped := func() bool { return true }, func() bool { return false }

	why := deleteGuard(config(""), running, live)
	if !strings.Contains(why, "serves web-gate, web-normal") || !strings.Contains(why, "systemctl --user stop box-listener") {
		t.Fatalf("refused, naming the sets: %q", why)
	}
	if why := deleteGuard(config("proof"), running, live); why != "" {
		t.Fatalf("the proofs' sets are not its: %q", why)
	}
	if why := deleteGuard(config(""), stopped, live); why != "" {
		t.Fatalf("stopped: %q", why)
	}
	unreadable := func() (Config, error) { return Config{}, errors.New("no such file") }
	if why := deleteGuard(config("proof"), running, unreadable); !strings.Contains(why, "cannot be read") {
		t.Fatalf("running, its config unknown: refused: %q", why)
	}
}
