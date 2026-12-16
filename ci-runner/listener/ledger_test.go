package main

import (
	"path/filepath"
	"testing"
	"time"
)

var (
	t0       = time.Date(2026, 12, 10, 9, 0, 0, 0, time.UTC)
	ooLight  = SetRef{Repo: "acme/web", Class: Light, Name: "web-light"}
	ooGate   = SetRef{Repo: "acme/web", Class: Gate, Name: "web-gate"}
	ooNormal = SetRef{Repo: "acme/web", Class: Normal, Name: "web-normal"}
	ooTail   = SetRef{Repo: "acme/web", Class: Tail, Name: "web-tail"}
)

func names(jobs []*Job) []string {
	var out []string
	for _, job := range jobs {
		out = append(out, job.Job)
	}
	return out
}

func TestLedgerFollowsAJob(t *testing.T) {
	l := NewLedger()
	l.Assigned(ooLight, 7, "fast-unit", t0)
	l.Runners["boxl-13-1"] = &Runner{Name: "boxl-13-1", Set: "web-light", Class: Light, Slot: 13}
	if len(l.Waiting("web-light")) != 1 || len(l.Starting("web-light", t0, time.Hour)) != 1 {
		t.Fatal("assigned, a runner on its way")
	}
	l.Started(ooLight, 7, "fast-unit", "boxl-13-1", t0.Add(time.Minute))
	if len(l.Waiting("web-light")) != 0 || l.Runners["boxl-13-1"].Job == nil {
		t.Fatal("started: running on its runner")
	}
	if l.Used()[Light] != 1 {
		t.Fatal("a running runner counts against its class")
	}
	l.Completed(ooLight, 7, "fast-unit", "boxl-13-1", t0.Add(2*time.Minute))
	if len(l.Jobs) != 0 || len(l.Runners) != 0 {
		t.Fatal("completed: job and runner gone")
	}
}

// A cancelled assignment (no runner for 5 minutes) is assigned again at once: kept, its first sight
// kept; one not assigned again goes after the grace.
func TestLedgerRequeue(t *testing.T) {
	l := NewLedger()
	l.Assigned(ooNormal, 7, "unit", t0)
	l.Completed(ooNormal, 7, "unit", "", t0.Add(5*time.Minute))
	if len(l.Waiting("web-normal")) != 0 || len(l.Jobs) != 1 {
		t.Fatal("requeued: kept, not waiting")
	}
	l.Assigned(ooNormal, 7, "unit", t0.Add(5*time.Minute+time.Second))
	job := l.Waiting("web-normal")[0]
	if !job.FirstSeen.Equal(t0) || job.Requeued != nil {
		t.Fatal("assigned again: waiting, its first sight kept")
	}
	l.Completed(ooNormal, 7, "unit", "", t0.Add(10*time.Minute))
	if dropped := l.Sweep(t0.Add(12 * time.Minute)); len(dropped) != 0 {
		t.Fatal("within the grace: kept")
	}
	if dropped := l.Sweep(t0.Add(14 * time.Minute)); len(dropped) != 1 || len(l.Jobs) != 0 {
		t.Fatal("past the grace: dropped")
	}
}

// Two jobs of one run with one display name are one key: the assignment of the second, while the
// first runs, is refused (the caller warns) and the running one kept.
func TestLedgerAssignedTwinOfARunningJob(t *testing.T) {
	l := NewLedger()
	key := JobKey{Repo: "acme/web", Run: 7, Job: "twin"}.String()
	l.Runners["boxl-13-1"] = &Runner{Name: "boxl-13-1", Set: "web-light", Class: Light, Slot: 13}
	l.Assigned(ooLight, 7, "twin", t0)
	l.Started(ooLight, 7, "twin", "boxl-13-1", t0)
	if l.Assigned(ooLight, 7, "twin", t0.Add(time.Minute)) {
		t.Fatal("a twin (its runner still the ledger's) is refused")
	}
	if job := l.Jobs[key]; !job.Running || job.Runner != "boxl-13-1" {
		t.Fatal("the running job is kept")
	}
	// Its runner gone (its slot asked again): GitHub assigning it again is a reassignment.
	l.DropRunner("boxl-13-1")
	if !l.Assigned(ooLight, 7, "twin", t0.Add(2*time.Minute)) {
		t.Fatal("a reassignment is taken")
	}
	if job := l.Jobs[key]; job.Running || job.Runner != "" || job.StartedAt != nil || !job.FirstSeen.Equal(t0) {
		t.Fatalf("waiting again, its first sight kept: %+v", job)
	}
	if len(l.Waiting("web-light")) != 1 {
		t.Fatal("waiting for a runner")
	}
}

// The REST answer, both ways: running though no JobStarted came; queued though running.
func TestLedgerMarkRunningAndWaiting(t *testing.T) {
	l := NewLedger()
	key := JobKey{Repo: "acme/web", Run: 7, Job: "j"}
	l.Runners["boxl-13-1"] = &Runner{Name: "boxl-13-1", Set: "web-light", Class: Light, Slot: 13}
	l.Assigned(ooLight, 7, "j", t0)
	if !l.MarkRunning(key, "boxl-13-1", t0.Add(time.Minute)) || l.MarkRunning(key, "boxl-13-1", t0) {
		t.Fatal("marked once")
	}
	if len(l.Waiting("web-light")) != 0 || l.Runners["boxl-13-1"].Job == nil {
		t.Fatal("running on its runner: no phantom waiting job")
	}
	l.MarkWaiting(key)
	if len(l.Waiting("web-light")) != 1 || l.Runners["boxl-13-1"].Job != nil {
		t.Fatal("waiting again; its runner on its way again")
	}
}

func TestLedgerPlaceholders(t *testing.T) {
	l := NewLedger()
	l.Assigned(ooLight, 7, "a", t0)
	// A session's first statistics: three waiting, one known: two placeholders.
	l.Statistics(ooLight, 3, true, t0)
	if got := len(l.Waiting("web-light")); got != 3 {
		t.Fatalf("waiting %d, want 3", got)
	}
	// A later message never grows them, and drops what the count has no room for.
	l.Statistics(ooLight, 5, false, t0)
	if got := len(l.Waiting("web-light")); got != 3 {
		t.Fatalf("waiting %d, want 3", got)
	}
	// The job a placeholder stood for starts: its place taken.
	l.Started(ooLight, 8, "b", "boxl-13-1", t0)
	if got := len(l.Waiting("web-light")); got != 2 {
		t.Fatalf("waiting %d, want 2", got)
	}
	l.Statistics(ooLight, 1, false, t0)
	if w := l.Waiting("web-light"); len(w) != 1 || w[0].Placeholder {
		t.Fatalf("waiting %v, want the known job alone", names(w))
	}
}

func TestLedgerSavesWhole(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	l := NewLedger()
	l.Assigned(ooGate, 9, "static", t0)
	l.Runners["boxl-14-1"] = &Runner{Name: "boxl-14-1", ID: 44, Set: "web-gate", Class: Gate, Slot: 14,
		Nonce: "n", Minted: t0}
	if err := l.Save(path); err != nil {
		t.Fatal(err)
	}
	back, err := LoadLedger(path)
	if err != nil || len(back.Jobs) != 1 || back.Runners["boxl-14-1"].ID != 44 {
		t.Fatalf("loaded %+v, %v", back, err)
	}
	if missing, err := LoadLedger(filepath.Join(t.TempDir(), "none.json")); err != nil || len(missing.Jobs) != 0 {
		t.Fatal("no state: empty")
	}
}

// A re-run (a new attempt of the same run) asks for jobs of the same run and display names: the
// ledger keys jobs by them (no attempt in GitHub's messages), so a completed job's key must be
// gone by then. It is: a completion on its runner deletes it (and the REST reconcile drops one
// GitHub says completed). The re-run's assignment is then a new job, its own first sight.
func TestLedgerRerunIsANewJob(t *testing.T) {
	l := NewLedger()
	l.Runners["boxl-7-1"] = &Runner{Name: "boxl-7-1", Set: "web-gate", Class: Gate, Slot: 7}
	l.Assigned(ooGate, 7, "static", t0)
	l.Started(ooGate, 7, "static", "boxl-7-1", t0.Add(time.Minute))
	l.Completed(ooGate, 7, "static", "boxl-7-1", t0.Add(5*time.Minute))
	if len(l.Jobs) != 0 {
		t.Fatal("a completed job's key is forgotten")
	}
	rerun := t0.Add(30 * time.Minute)
	if !l.Assigned(ooGate, 7, "static", rerun) {
		t.Fatal("the re-run's assignment is taken")
	}
	if w := l.Waiting("web-gate"); len(w) != 1 || !w[0].FirstSeen.Equal(rerun) {
		t.Fatalf("a new waiting job, its own first sight: %+v", w)
	}
	// Its completion missed (the listener down): the old key still runs on a runner the ledger
	// still has, so the re-run's assignment reads as a twin and is refused; the REST reconcile
	// (GitHub: queued, the latest attempt's) then puts it back to waiting, and the old runner goes
	// once GitHub no longer lists it.
	l2 := NewLedger()
	l2.Runners["boxl-7-1"] = &Runner{Name: "boxl-7-1", Set: "web-gate", Class: Gate, Slot: 7}
	l2.Assigned(ooGate, 7, "static", t0)
	l2.Started(ooGate, 7, "static", "boxl-7-1", t0.Add(time.Minute))
	if l2.Assigned(ooGate, 7, "static", rerun) {
		t.Fatal("refused while its old runner is the ledger's")
	}
	l2.MarkWaiting(JobKey{Repo: "acme/web", Run: 7, Job: "static"})
	if len(l2.Waiting("web-gate")) != 1 {
		t.Fatal("waiting again from REST")
	}
}
