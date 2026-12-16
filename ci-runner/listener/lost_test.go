package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// The cancel race (box ci-runner.md § The listener): a runner exits at its job's start, before
// any JobStarted, while GitHub keeps the job running on it for about 5 minutes. Its slot asks
// again: the job stays running (runner lost) and nothing is minted for it; the slot is answered for
// other work as normal; GitHub's end of the job drops both.
func TestALostRunnerKeepsItsJobRunning(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "answered", func() bool { return h.answered(13, nonce(1)) })
	h.pickUp(13, nonce(1))
	r := h.ledger().RunnerOnSlot(13)
	// GitHub: the job runs on that runner (no JobStarted came), the runner busy.
	f.mu.Lock()
	f.runJobs[7] = []RESTJob{{Name: "fast-unit", Status: "in_progress", RunnerName: r.Name}}
	f.runners[r.Name] = RESTRunner{ID: r.ID, Name: r.Name, Status: "online", Busy: true}
	f.mu.Unlock()
	// Its process exits; the slot asks again.
	h.advance(16 * time.Second)
	h.ask(13, nonce(2))
	eventually(t, "lost and busy, its job running on it", func() bool {
		l := h.ledger()
		lost := l.Runners[r.Name]
		job := l.Jobs[JobKey{Repo: "acme/web", Run: 7, Job: "fast-unit"}.String()]
		return lost != nil && lost.Lost == lostBusy && lost.Slot == 0 && job != nil && job.Running &&
			job.Runner == r.Name
	})
	// A pass after the loss: slot 13 waits with no runner of its own, the job running on the lost
	// one (queue.json is written after each pass's mints).
	eventually(t, "a pass with slot 13 free planned nothing", func() bool {
		q := h.queue()
		c := q.Classes[Light]
		return slices.Contains(q.Slots.Waiting, 13) && c != nil && len(c.Running) == 1 &&
			c.Running[0].RunnerLost
	})
	if f.get(func(f *fakeGitHub) bool { return len(f.jits) != 1 }) || h.answered(13, nonce(2)) {
		t.Fatal("nothing minted for the job the lost runner holds")
	}
	if f.get(func(f *fakeGitHub) bool { return len(f.deleted) != 0 }) {
		t.Fatal("GitHub refused the delete (busy): nothing deleted")
	}
	if used := h.ledger().Used(); used[Light] != 0 {
		t.Fatalf("a lost runner holds no budget: %v", used)
	}
	eventually(t, "queue.json: running, runner lost", func() bool {
		c := h.queue().Classes[Light]
		return c != nil && len(c.Running) == 1 && c.Running[0].RunnerLost && len(c.Assigned) == 0
	})
	// Other work: the slot is answered as normal.
	f.send(t, "web-light", assigned(8, "fast-db"))
	eventually(t, "the slot answered for other work", func() bool { return h.answered(13, nonce(2)) })
	// GitHub ends the job (about 5 minutes on): the job and the lost runner go.
	f.send(t, "web-light", completed(7, "fast-unit", r.Name))
	eventually(t, "both gone", func() bool {
		l := h.ledger()
		return l.Runners[r.Name] == nil && l.Jobs[JobKey{Repo: "acme/web", Run: 7, Job: "fast-unit"}.String()] == nil
	})
}

// A runner whose slot asks again while GitHub says it is idle (it took no job): deleted and
// dropped, its job waiting again and served by a new runner, as before.
func TestALostIdleRunnerIsDropped(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "answered", func() bool { return h.answered(13, nonce(1)) })
	h.pickUp(13, nonce(1))
	first := h.ledger().RunnerOnSlot(13)
	h.advance(16 * time.Second)
	h.ask(13, nonce(2))
	eventually(t, "deleted, and a new runner for the job", func() bool {
		return h.answered(13, nonce(2)) &&
			f.get(func(f *fakeGitHub) bool { return len(f.deleted) == 1 && f.deleted[0] == first.ID })
	})
	if h.ledger().Runners[first.Name] != nil {
		t.Fatal("dropped")
	}
}

// A lost runner the delete could not settle: the reconcile does. GitHub lists it busy: lost and
// busy; idle: deleted.
func TestTheReconcileSettlesALostRunner(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	eventually(t, "open", func() bool { return len(f.sessionsOpen()) == 4 })
	h.s.mu.Lock()
	h.s.ledger.Runners["boxl-13-1"] = &Runner{Name: "boxl-13-1", ID: 51, Repo: "acme/web",
		Set: "web-light", Class: Light, Minted: h.s.Now().Add(-time.Hour), Lost: lostChecking}
	h.s.ledger.Runners["boxl-14-1"] = &Runner{Name: "boxl-14-1", ID: 52, Repo: "acme/web",
		Set: "web-light", Class: Light, Minted: h.s.Now().Add(-time.Hour), Lost: lostChecking}
	h.s.mu.Unlock()
	f.mu.Lock()
	f.runners["boxl-13-1"] = RESTRunner{ID: 51, Name: "boxl-13-1", Status: "online", Busy: true}
	f.runners["boxl-14-1"] = RESTRunner{ID: 52, Name: "boxl-14-1", Status: "online"}
	f.mu.Unlock()
	h.s.reconcile(t.Context())
	got := h.ledger()
	if r := got.Runners["boxl-13-1"]; r == nil || r.Lost != lostChecking {
		t.Fatalf("busy, its job not known: still checking: %+v", r)
	}
	// Its job named (a JobStarted, or the jobs' read): lost and busy at the next reconcile.
	h.s.mu.Lock()
	h.s.ledger.Runners["boxl-13-1"].Job = &JobKey{Repo: "acme/web", Run: 7, Job: "fast-unit"}
	h.s.mu.Unlock()
	h.s.reconcile(t.Context())
	got = h.ledger()
	if r := got.Runners["boxl-13-1"]; r == nil || r.Lost != lostBusy {
		t.Fatalf("busy, its job known: lost and busy: %+v", r)
	}
	if got.Runners["boxl-14-1"] != nil || f.get(func(f *fakeGitHub) bool { return len(f.deleted) != 1 || f.deleted[0] != 52 }) {
		t.Fatal("idle: deleted and dropped")
	}
}

// A job running on a runner that is then lost: GitHub assigning it again (no completion first) is
// not a twin, the job waits again and the lost runner no longer claims it; a cancelled assignment
// (JobCompleted with no runner) then a new one takes the requeue path as usual. A runner not lost:
// still a twin.
func TestLedgerRequeueWithALostRunner(t *testing.T) {
	key := JobKey{Repo: "acme/web", Run: 7, Job: "fast-unit"}
	start := func() *Ledger {
		l := NewLedger()
		l.Runners["boxl-13-1"] = &Runner{Name: "boxl-13-1", Set: "web-light", Class: Light, Slot: 13}
		l.Assigned(ooLight, 7, "fast-unit", t0)
		l.Started(ooLight, 7, "fast-unit", "boxl-13-1", t0.Add(time.Second))
		return l
	}
	l := start()
	if l.Assigned(ooLight, 7, "fast-unit", t0.Add(time.Minute)) {
		t.Fatal("its runner not lost: a twin, refused")
	}
	l.Lose("boxl-13-1", t0)
	if !l.Assigned(ooLight, 7, "fast-unit", t0.Add(time.Minute)) {
		t.Fatal("its runner lost: assigned again")
	}
	if w := l.Waiting("web-light"); len(w) != 1 || !w[0].FirstSeen.Equal(t0) || l.Runners["boxl-13-1"].Job != nil {
		t.Fatalf("waiting, its first sight kept, the lost runner no longer claims it: %+v", w)
	}
	// The requeue path: the assignment cancelled (no runner), then made again.
	l = start()
	l.Lose("boxl-13-1", t0)
	l.MarkWaiting(key)
	l.Completed(ooLight, 7, "fast-unit", "", t0.Add(2*time.Minute))
	if job := l.Jobs[key.String()]; job == nil || job.Requeued == nil {
		t.Fatalf("requeued: %+v", job)
	}
	if !l.Assigned(ooLight, 7, "fast-unit", t0.Add(2*time.Minute)) || len(l.Waiting("web-light")) != 1 {
		t.Fatal("assigned again: waiting")
	}
}

// A lost runner a JobStarted named: its job known, so GitHub's 422 makes it lost and busy at once
// (no REST read of the runs); the job stays running on it, nothing minted.
func TestALostRunnerAfterJobStarted(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "answered", func() bool { return h.answered(13, nonce(1)) })
	h.pickUp(13, nonce(1))
	r := h.ledger().RunnerOnSlot(13)
	f.send(t, "web-light", started(7, "fast-unit", r.Name))
	eventually(t, "running", func() bool { x := h.ledger().Runners[r.Name]; return x != nil && x.Job != nil })
	f.mu.Lock()
	f.runners[r.Name] = RESTRunner{ID: r.ID, Name: r.Name, Status: "online", Busy: true}
	reads := f.jobReads
	f.mu.Unlock()
	h.advance(16 * time.Second)
	h.ask(13, nonce(2))
	eventually(t, "lost and busy", func() bool { x := h.ledger().Runners[r.Name]; return x != nil && x.Lost == lostBusy })
	eventually(t, "a pass with slot 13 free planned nothing", func() bool {
		q := h.queue()
		c := q.Classes[Light]
		return slices.Contains(q.Slots.Waiting, 13) && c != nil && len(c.Running) == 1 &&
			c.Running[0].RunnerLost
	})
	if f.get(func(f *fakeGitHub) bool { return f.jobReads != reads || len(f.jits) != 1 }) || h.answered(13, nonce(2)) {
		t.Fatal("no REST read, nothing minted")
	}
	job := h.ledger().Jobs[JobKey{Repo: "acme/web", Run: 7, Job: "fast-unit"}.String()]
	if job == nil || !job.Running || job.Runner != r.Name {
		t.Fatalf("its job running on it: %+v", job)
	}
}

// A lost runner GitHub says is busy, its job not found (no run's REST answer names it): kept
// checking, it covers its set's oldest waiting job, so no runner is minted for that job; once
// GitHub lists it idle, the reconcile deletes it and the job gets a runner.
func TestACheckingRunnerStopsAMint(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "answered", func() bool { return h.answered(13, nonce(1)) })
	h.pickUp(13, nonce(1))
	r := h.ledger().RunnerOnSlot(13)
	f.mu.Lock()
	f.runners[r.Name] = RESTRunner{ID: r.ID, Name: r.Name, Status: "online", Busy: true}
	f.mu.Unlock()
	h.advance(16 * time.Second)
	h.ask(13, nonce(2))
	eventually(t, "lost, checking, busy", func() bool {
		x := h.ledger().Runners[r.Name]
		return x != nil && x.Lost == lostChecking && x.Busy && x.Slot == 0
	})
	coveredByLost(t, h, r.Name)
	if f.get(func(f *fakeGitHub) bool { return len(f.jits) != 1 }) || h.answered(13, nonce(2)) {
		t.Fatal("the checking runner covers the waiting job: nothing minted")
	}
	// GitHub ends it (idle now): the reconcile deletes it; the job gets a runner.
	f.mu.Lock()
	f.runners[r.Name] = RESTRunner{ID: r.ID, Name: r.Name, Status: "online"}
	f.mu.Unlock()
	h.advance(3 * time.Minute)
	h.s.reconcile(t.Context())
	eventually(t, "deleted, then a runner for the job", func() bool {
		return h.ledger().Runners[r.Name] == nil && mintedOn(h, 13, r.Name)
	})
}

// coveredByLost: a pass after the loss ran with slot 13 free and planned nothing for the waiting
// job, the lost runner covering it (queue.json is written after each pass's mints).
func coveredByLost(t *testing.T, h *harness, runner string) {
	t.Helper()
	eventually(t, "a pass with slot 13 free, the job covered by the lost runner", func() bool {
		q := h.queue()
		c := q.Classes[Light]
		return slices.Contains(q.Slots.Waiting, 13) && c != nil && len(c.Starting) == 1 &&
			c.Starting[0].Runner == runner && len(c.Assigned) == 0
	})
}

// A checking runner covers its set's oldest waiting job only until the start timeout after it was
// lost: here GitHub says it is busy, no run names its job, and its repository's runners cannot be
// read (the reconcile settles nothing). Past the timeout it is busy with no job known, covering
// nothing, and the waiting job gets a runner.
func TestACheckingRunnerCoversOnlyUntilTheStartTimeout(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "CI_LISTENER_START_TIMEOUT=120\n")
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "answered", func() bool { return h.answered(13, nonce(1)) })
	h.pickUp(13, nonce(1))
	r := h.ledger().RunnerOnSlot(13)
	f.mu.Lock()
	f.runners[r.Name] = RESTRunner{ID: r.ID, Name: r.Name, Status: "online", Busy: true}
	f.mu.Unlock()
	h.advance(16 * time.Second)
	h.ask(13, nonce(2))
	eventually(t, "lost, checking", func() bool {
		x := h.ledger().Runners[r.Name]
		return x != nil && x.Lost == lostChecking && x.LostAt != nil
	})
	coveredByLost(t, h, r.Name)
	// The runners listing fails: the reconcile cannot settle it.
	f.mu.Lock()
	f.failRunners = errors.New("503")
	f.mu.Unlock()
	h.advance(time.Minute)
	h.s.reconcile(t.Context())
	if x := h.ledger().Runners[r.Name]; x == nil || x.Lost != lostChecking {
		t.Fatalf("before the timeout: still checking: %+v", x)
	}
	coveredByLost(t, h, r.Name)
	if f.get(func(f *fakeGitHub) bool { return len(f.jits) != 1 }) {
		t.Fatal("still covered: nothing minted")
	}
	// The start timeout after the loss: busy, no job known, covering nothing; the job gets slot 13.
	h.advance(61 * time.Second)
	eventually(t, "a runner for the waiting job", func() bool { return mintedOn(h, 13, r.Name) })
	x := h.ledger().Runners[r.Name]
	if x == nil || x.Lost != lostBusy || x.Job != nil {
		t.Fatalf("busy with no job known, kept until GitHub ends or frees it: %+v", x)
	}
}

// A lost runner in a state.json from before LostAt was kept counts as lost at load: its checking
// cover ends a start timeout after the start, not never.
func TestALostRunnerLoadedWithoutLostAt(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "run"), 0o755)
	l := NewLedger()
	l.Assigned(ooLight, 7, "fast-unit", time.Now().Add(-time.Hour))
	l.Runners["boxl-13-1"] = &Runner{Name: "boxl-13-1", ID: 55, Repo: "acme/web", Set: "web-light",
		Class: Light, Minted: time.Now().Add(-time.Hour), Lost: lostChecking}
	if err := l.Save(filepath.Join(dir, "run/state.json")); err != nil {
		t.Fatal(err)
	}
	f := newFake()
	f.runners["boxl-13-1"] = RESTRunner{ID: 55, Name: "boxl-13-1", Status: "online", Busy: true}
	f.failRunners = errors.New("503")
	h := newHarness(t, f, dir, "CI_LISTENER_START_TIMEOUT=120\n")
	if r := h.ledger().Runners["boxl-13-1"]; r == nil || r.LostAt == nil || r.Lost != lostChecking {
		t.Fatalf("stamped at load, still checking: %+v", r)
	}
	h.ask(13, nonce(1))
	coveredByLost(t, h, "boxl-13-1")
	if f.get(func(f *fakeGitHub) bool { return len(f.jits) != 0 }) {
		t.Fatal("covered until the timeout: nothing minted")
	}
	h.advance(121 * time.Second)
	eventually(t, "a runner for the job past the timeout", func() bool { return mintedOn(h, 13, "boxl-13-1") })
}
