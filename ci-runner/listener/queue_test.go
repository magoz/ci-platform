package main

import (
	"context"
	"os"
	"testing"
)

func TestDeniedRunDoesNotImplicateItsNeighbors(t *testing.T) {
	s := Service{ledger: NewLedger(), sets: testConfig(t, nil).Sets()}
	s.ledger.Assigned(ooNormal, 7, "unit", t0)
	s.ledger.Assigned(ooNormal, 8, "lint", t0)
	runs := waitingRuns(s.ledger, ooNormal.Name)
	check := func(err error, want map[int64]string) {
		t.Helper()
		s.recordDecision(ooNormal.Name, s.config.Trust, runs, err)
		jobs := s.queueLocked(t0).Classes[Normal].Assigned
		if len(jobs) != 2 {
			t.Fatal(jobs)
		}
		for _, j := range jobs {
			if reason, denied := want[j.Run]; denied && j.Wait != reason || !denied && (j.Wait == "denied:workflow" || j.Wait == "denied:repository") {
				t.Fatal(j)
			}
		}
	}
	check(context.DeadlineExceeded, nil)
	check(&trustDenial{run: 7}, map[int64]string{7: "denied:workflow"})
	check(&trustDenial{}, map[int64]string{7: "denied:repository", 8: "denied:repository"})
	check(nil, nil)
}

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
