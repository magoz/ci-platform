package main

import (
	"os"
	"testing"
)

// With nothing to listen for (a rollback emptied CI_LISTENER_SLOTS) the listener removes its
// queue.json, so merge-queue no longer reads its repositories' gates as the listener's.
func TestRetireRemovesTheQueue(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	eventually(t, "queue.json written", func() bool {
		_, err := os.Stat(h.s.queuePath())
		return err == nil
	})
	h.stop()
	if err := h.s.Retire(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(h.s.queuePath()); !os.IsNotExist(err) {
		t.Fatal("queue.json removed")
	}
	if err := h.s.Retire(); err != nil {
		t.Fatal("gone already is fine")
	}
}
