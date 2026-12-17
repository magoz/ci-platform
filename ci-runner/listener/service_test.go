package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
)

// fakeGitHub: the scale sets' service and the REST API in memory. Each set's session takes the
// messages a test sends it; a set answers 409 as many times as `conflicts` says first.
type fakeGitHub struct {
	mu        sync.Mutex
	ids       map[string]int
	names     map[int]string
	conflicts map[string]int
	sessions  map[int]chan *scaleset.RunnerScaleSetMessage
	initial   map[string]*scaleset.RunnerScaleSetStatistic
	opened    int
	closed    int
	tokens    []string
	jits      []string
	nextID    int64
	runners   map[string]RESTRunner
	deleted   []int64
	runJobs   map[int64][]RESTJob
	jobReads  int
	// onRunJobs: called during each RunJobs, before it answers (a message arriving meanwhile).
	onRunJobs func()
	// block: Runners waits for its context's end (a GitHub that hangs).
	block bool
	// ensures: Ensure's calls by set; failSets and failClients: a repository whose Ensure, or whose
	// client, fails with the error.
	ensures     map[string]int
	failSets    map[string]error
	failClients map[string]error
	// ends: a way to end each open session with an error; gone: set ids GitHub no longer knows
	// (a session on one is ErrSetGone); runnerReads: the repositories whose runners were listed.
	ends        map[int]chan error
	gone        map[int]bool
	runnerReads []string
	setSeq      int
	// failRunners: the runners listing fails with it (a repository whose runners cannot be read).
	failRunners error
}

func newFake() *fakeGitHub {
	return &fakeGitHub{ids: map[string]int{}, names: map[int]string{}, conflicts: map[string]int{},
		sessions: map[int]chan *scaleset.RunnerScaleSetMessage{},
		initial:  map[string]*scaleset.RunnerScaleSetStatistic{}, runners: map[string]RESTRunner{},
		runJobs: map[int64][]RESTJob{}, nextID: 100, ensures: map[string]int{},
		failSets: map[string]error{}, failClients: map[string]error{}, ends: map[int]chan error{},
		gone: map[int]bool{}}
}

type fakeSets struct {
	f    *fakeGitHub
	repo string
}

func (f *fakeGitHub) newSets(repo, token string) (Sets, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokens = append(f.tokens, token)
	if err := f.failClients[repo]; err != nil {
		return nil, err
	}
	return fakeSets{f, repo}, nil
}

func (s fakeSets) Ensure(_ context.Context, name string, _ int) (int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	s.f.ensures[name]++
	if err := s.f.failSets[s.repo]; err != nil {
		return 0, err
	}
	if id, ok := s.f.ids[name]; ok {
		return id, nil
	}
	s.f.setSeq++
	id := s.f.setSeq
	s.f.ids[name], s.f.names[id] = id, name
	return id, nil
}

func (s fakeSets) Listen(ctx context.Context, set int, _ string, max int, scaler listener.Scaler) error {
	f := s.f
	f.mu.Lock()
	name := f.names[set]
	if f.conflicts[name] > 0 {
		f.conflicts[name]--
		f.mu.Unlock()
		return ErrConflict
	}
	if max <= 0 {
		f.mu.Unlock()
		return fmt.Errorf("maxCapacity %d", max)
	}
	if f.gone[set] {
		f.mu.Unlock()
		return fmt.Errorf("%w: 404 Not Found", ErrSetGone)
	}
	messages := make(chan *scaleset.RunnerScaleSetMessage, 64)
	end := make(chan error, 1)
	f.sessions[set], f.ends[set] = messages, end
	f.opened++
	stats := f.initial[name]
	if stats == nil {
		stats = &scaleset.RunnerScaleSetStatistic{}
	}
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		delete(f.sessions, set)
		delete(f.ends, set)
		f.closed++
		f.mu.Unlock()
	}()
	if err := scaler.Scale(ctx, &scaleset.RunnerScaleSetMessage{MessageID: listener.InitialMessageID,
		Statistics: stats}); err != nil {
		return err
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-end:
			return err
		case m := <-messages:
			if err := scaler.Scale(ctx, m); err != nil {
				return err
			}
		}
	}
}

func (s fakeSets) Delete(context.Context, string, int) error { return nil }

func (s fakeSets) JIT(_ context.Context, _ int, name string) (string, int64, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	s.f.nextID++
	s.f.jits = append(s.f.jits, name)
	s.f.runners[name] = RESTRunner{ID: s.f.nextID, Name: name, Status: "offline"}
	return "SEVDUkVU", s.f.nextID, nil
}

func (f *fakeGitHub) Runners(ctx context.Context, repo string) ([]RESTRunner, error) {
	f.mu.Lock()
	f.runnerReads = append(f.runnerReads, repo)
	if f.failRunners != nil {
		defer f.mu.Unlock()
		return nil, f.failRunners
	}
	if f.block {
		f.mu.Unlock()
		<-ctx.Done()
		return nil, ctx.Err()
	}
	defer f.mu.Unlock()
	var out []RESTRunner
	for _, r := range f.runners {
		out = append(out, r)
	}
	return out, nil
}

func (f *fakeGitHub) DeleteRunner(_ context.Context, _ string, id int64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.runners {
		if r.ID == id && r.Busy {
			return fmt.Errorf("DELETE runners/%d: %w", id, ErrBusy)
		}
	}
	f.deleted = append(f.deleted, id)
	for name, r := range f.runners {
		if r.ID == id {
			delete(f.runners, name)
		}
	}
	return nil
}

func (f *fakeGitHub) RunJobs(_ context.Context, _ string, run int64) ([]RESTJob, error) {
	f.mu.Lock()
	hook := f.onRunJobs
	f.mu.Unlock()
	if hook != nil {
		hook()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.jobReads++
	return f.runJobs[run], nil
}

// send a message to a set's session, once it is open.
func (f *fakeGitHub) send(t *testing.T, set string, m *scaleset.RunnerScaleSetMessage) {
	t.Helper()
	eventually(t, "a session on "+set, func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		ch, ok := f.sessions[f.ids[set]]
		if ok {
			ch <- m
		}
		return ok
	})
}

func (f *fakeGitHub) get(read func(f *fakeGitHub) bool) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return read(f)
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("never: %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func assigned(run int64, jobs ...string) *scaleset.RunnerScaleSetMessage {
	m := &scaleset.RunnerScaleSetMessage{MessageID: 1}
	for _, job := range jobs {
		a := &scaleset.JobAssigned{}
		a.WorkflowRunID, a.JobDisplayName = run, job
		m.JobAssignedMessages = append(m.JobAssignedMessages, a)
	}
	return m
}

func started(run int64, job, runner string) *scaleset.RunnerScaleSetMessage {
	s := &scaleset.JobStarted{RunnerName: runner}
	s.WorkflowRunID, s.JobDisplayName = run, job
	return &scaleset.RunnerScaleSetMessage{MessageID: 2, JobStartedMessages: []*scaleset.JobStarted{s}}
}

func completed(run int64, job, runner string) *scaleset.RunnerScaleSetMessage {
	c := &scaleset.JobCompleted{RunnerName: runner, Result: "succeeded"}
	c.WorkflowRunID, c.JobDisplayName = run, job
	return &scaleset.RunnerScaleSetMessage{MessageID: 3, JobCompletedMessages: []*scaleset.JobCompleted{c}}
}

// harness: a service over the fake, temporary spool, runtime and token folders, and a clock the
// test moves.
type harness struct {
	t      *testing.T
	f      *fakeGitHub
	dir    string
	s      *Service
	clock  atomic.Int64
	cancel context.CancelFunc
	done   chan error
	spool  Spool
}

// tune: set by a test to change the next harness's service before it runs.
var tune func(*Service)

func newHarness(t *testing.T, f *fakeGitHub, dir string, extra string) *harness {
	t.Helper()
	h := &harness{t: t, f: f, dir: dir}
	h.clock.Store(time.Now().UnixNano())
	for _, d := range []string{"opt", "spool/requests", "spool/jit", "run", "token"} {
		os.MkdirAll(filepath.Join(dir, d), 0o755)
	}
	config := "CI_PERSONAL_LOGIN=acme\nCI_SLOTS=16\nCI_ENABLED=1\nCI_LISTENER_SLOTS='13-16'\nCI_LISTENER_REPOS='acme/web'\n" + extra
	write(t, filepath.Join(dir, "opt/config.env"), config)
	h.token("ghs_first", time.Now().Add(time.Hour))
	h.spool = Spool{Requests: filepath.Join(dir, "spool/requests"), Answers: filepath.Join(dir, "spool/jit")}
	h.s = &Service{
		Paths: Paths{Config: filepath.Join(dir, "opt/config.env"), Spool: filepath.Join(dir, "spool"),
			Runtime: filepath.Join(dir, "run"), TokenDir: filepath.Join(dir, "token")},
		Log:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		Now:            func() time.Time { return time.Unix(0, h.clock.Load()) },
		NewSets:        f.newSets,
		REST:           f,
		Owner:          "test",
		Tick:           10 * time.Millisecond,
		ReconcileEvery: time.Hour,
		ConflictRetry:  20 * time.Millisecond,
	}
	if os.Getenv("LISTENER_TEST_LOG") != "" {
		h.s.Log = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}
	if tune != nil {
		tune(h.s)
		tune = nil
	}
	if err := h.s.Init(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	h.cancel, h.done = cancel, make(chan error, 1)
	go func() { h.done <- h.s.Run(ctx) }()
	t.Cleanup(h.stop)
	return h
}

func (h *harness) token(value string, expires time.Time) {
	write(h.t, filepath.Join(h.dir, "token/token"), value+"\n")
	write(h.t, filepath.Join(h.dir, "token/expires"), fmt.Sprintf("%d\n", expires.Unix()))
}

func (h *harness) stop() {
	if h.cancel != nil {
		h.cancel()
		<-h.done
		h.cancel = nil
	}
}

func (h *harness) advance(d time.Duration) { h.clock.Add(int64(d)) }

func (h *harness) ask(slot int, nonce string) {
	write(h.t, filepath.Join(h.spool.Requests, fmt.Sprintf("slot-%d", slot)), nonce+"\n")
}

// answered: the slot's answer, once it carries the nonce.
func (h *harness) answered(slot int, nonce string) bool {
	data, err := os.ReadFile(filepath.Join(h.spool.Answers, fmt.Sprintf("slot-%d", slot)))
	return err == nil && strings.HasPrefix(string(data), nonce+"\n")
}

// pickUp: the slot reads its answer and acknowledges it (ci-slot-inner).
func (h *harness) pickUp(slot int, nonce string) {
	write(h.t, filepath.Join(h.spool.Requests, fmt.Sprintf("ack-%d", slot)), nonce+"\n")
}

func (h *harness) queue() QueueV2 {
	var q QueueV2
	data, _ := os.ReadFile(filepath.Join(h.dir, "run/queue.json"))
	json.Unmarshal(data, &q)
	return q
}

func (h *harness) ledger() *Ledger {
	h.s.mu.Lock()
	defer h.s.mu.Unlock()
	data, _ := json.Marshal(h.s.ledger)
	l := NewLedger()
	json.Unmarshal(data, l)
	return l
}

func nonce(n int) string { return fmt.Sprintf("%032x", n) }

// A set fails authorization with enough demand to take every slot. The next pass must
// serve another repository without advancing the clock after the failure.
func TestFailedAuthorizationLeavesSlotsFree(t *testing.T) {
	for _, tc := range []struct {
		failure error
		sibling int // runners the same repository's light set should get during the pause
	}{
		{&trustDenial{run: 7, reason: "workflow"}, 1},
		{&trustDenial{reason: "repository"}, 0},
		{context.DeadlineExceeded, 0},
	} {
		t.Run(tc.failure.Error(), func(t *testing.T) {
			var checks atomic.Int32
			var allow atomic.Bool
			started, finish := make(chan struct{}), make(chan struct{})
			tune = func(s *Service) {
				s.Authorize = func(ctx context.Context, _ Trust, repo string, runs []int64) error {
					if repo == "acme/web" && len(runs) == 1 && runs[0] == 7 {
						if checks.Add(1) == 1 {
							close(started)
							select {
							case <-finish:
							case <-ctx.Done():
								return ctx.Err()
							}
						}
						if !allow.Load() {
							return tc.failure
						}
					}
					return nil
				}
			}
			f := newFake()
			// web sorts first on every pass, including ties within light.
			h := newHarness(t, f, t.TempDir(), "CI_LISTENER_REPOS='acme/web acme/worker'\n")
			for slot := 13; slot <= 16; slot++ {
				h.ask(slot, nonce(slot))
			}
			f.send(t, "web-gate", assigned(7, "one", "two", "three", "four"))
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("no authorization check")
			}
			f.send(t, "web-light", assigned(9, "lint"))
			f.send(t, "worker-light", assigned(8, "one", "two"))
			eventually(t, "other jobs waiting", func() bool { return len(h.ledger().Jobs) == 7 })
			if tc.failure == context.DeadlineExceeded {
				h.advance(callTimeout)
			}
			close(finish)
			eventually(t, "both other jobs have runners", func() bool {
				return len(h.ledger().Starting("worker-light", h.s.Now(), time.Minute)) == 2
			})
			if checks.Load() != 1 || len(h.ledger().Runners) != 2+tc.sibling {
				t.Fatalf("wrong authorization scope: %d checks, %d runners", checks.Load(), len(h.ledger().Runners))
			}
			allow.Store(true)
			h.advance(mintInterval)
			eventually(t, "recovered set gets the remaining slots", func() bool {
				return len(h.ledger().Starting("web-gate", h.s.Now(), time.Minute)) == 2-tc.sibling
			})
			if checks.Load() != int32(3-tc.sibling) {
				t.Fatal("each runner needs fresh authorization")
			}
		})
	}
}

func TestServesASlotFromItsSet(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "slot 13 answered", func() bool { return h.answered(13, nonce(1)) })
	data, _ := os.ReadFile(filepath.Join(h.spool.Answers, "slot-13"))
	if string(data) != nonce(1)+"\nSEVDUkVU\nacme/web\n" {
		t.Fatalf("answer %q", data)
	}
	eventually(t, "queue.json shows it starting", func() bool {
		c := h.queue().Classes[Light]
		return c != nil && len(c.Starting) == 1 && c.Starting[0].Slot == 13
	})
	if r := h.ledger().RunnerOnSlot(13); r == nil || r.Set != "web-light" || !strings.HasPrefix(r.Name, "boxl-13-") {
		t.Fatalf("runner %+v", r)
	}
	h.pickUp(13, nonce(1))
	eventually(t, "the acknowledged answer deleted", func() bool { return !h.answered(13, nonce(1)) })
	name := h.ledger().RunnerOnSlot(13).Name
	f.send(t, "web-light", started(7, "fast-unit", name))
	eventually(t, "running", func() bool { return len(h.queue().Classes[Light].Running) == 1 })
	f.send(t, "web-light", completed(7, "fast-unit", name))
	eventually(t, "done", func() bool { l := h.ledger(); return len(l.Jobs) == 0 && len(l.Runners) == 0 })
}

// A slot killed after it got its config asks again (a new nonce): its runner is deleted and the
// job gets a new one.
func TestReplacesTheRunnerOfASlotThatAsksAgain(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	h.ask(14, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-db"))
	eventually(t, "answered", func() bool { return h.answered(14, nonce(1)) })
	h.pickUp(14, nonce(1))
	first := h.ledger().RunnerOnSlot(14)
	h.advance(16 * time.Second)
	h.ask(14, nonce(2))
	eventually(t, "a new runner for the same job", func() bool { return h.answered(14, nonce(2)) })
	if !f.get(func(f *fakeGitHub) bool { return len(f.deleted) == 1 && f.deleted[0] == first.ID }) {
		t.Fatal("the gone runner is deleted")
	}
	if second := h.ledger().RunnerOnSlot(14); second == nil || second.Name == first.Name {
		t.Fatal("a second runner")
	}
}

// A runner that took no job within the start timeout is deleted; its slot gets another.
func TestReplacesARunnerThatNeverStarts(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "CI_LISTENER_START_TIMEOUT=60\n")
	h.ask(15, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-static"))
	eventually(t, "answered", func() bool { return h.answered(15, nonce(1)) })
	h.pickUp(15, nonce(1))
	first := h.ledger().RunnerOnSlot(15)
	h.advance(61 * time.Second)
	eventually(t, "deleted after the timeout", func() bool {
		return f.get(func(f *fakeGitHub) bool { return len(f.deleted) == 1 && f.deleted[0] == first.ID })
	})
	h.ask(15, nonce(2))
	// The ledger, not the answer file: past answerTTL on the test's clock, a fresh answer's real
	// mtime reads as expired and the next pass's Tidy may remove it before it is read.
	eventually(t, "replaced", func() bool { return mintedOn(h, 15, first.Name) })
}

// mintedOn: a runner other than `old` given to the slot (the ledger's word, whatever the answer
// file's fate on a test clock moved past answerTTL).
func mintedOn(h *harness, slot int, old string) bool {
	r := h.ledger().RunnerOnSlot(slot)
	return r != nil && r.Name != old
}

// Four fast jobs, light budget 3, four slots: three runners; the fourth waits, in queue.json.
func TestFourthFastJobWaitsForTheBudget(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	for slot := 13; slot <= 16; slot++ {
		h.ask(slot, nonce(slot))
	}
	f.send(t, "web-light", assigned(7, "fast-static", "fast-unit", "fast-db"))
	f.send(t, "web-light", assigned(8, "fast-static"))
	eventually(t, "three answered, the fourth waits", func() bool {
		q := h.queue()
		c := q.Classes[Light]
		return c != nil && len(c.Starting) == 3 && len(c.Assigned) == 1 && c.Assigned[0].Wait == "budget" &&
			c.Assigned[0].Run == 8 && len(q.Slots.Waiting) == 1 && q.Slots.Used["light"] == 3
	})
	if n := f.get(func(f *fakeGitHub) bool { return len(f.jits) == 3 }); !n {
		t.Fatal("three runner configs, no more")
	}
	// One ends: the fourth gets the slot that asks.
	name := h.ledger().RunnerOnSlot(13).Name
	f.send(t, "web-light", started(7, "fast-static", name))
	f.send(t, "web-light", completed(7, "fast-static", name))
	h.advance(16 * time.Second)
	h.ask(13, nonce(99))
	eventually(t, "the fourth runs", func() bool { return h.answered(13, nonce(99)) || h.answered(16, nonce(16)) })
}

// A killed listener's sessions linger (409): tried again until they open.
func TestSessionConflictsAreTriedAgain(t *testing.T) {
	f := newFake()
	for _, class := range Classes {
		f.conflicts["web-"+string(class)] = 3
	}
	newHarness(t, f, t.TempDir(), "")
	eventually(t, "every session open", func() bool { return f.get(func(f *fakeGitHub) bool { return f.opened == 4 }) })
}

// A restart (a kill -9: no goodbye) resumes the ledger: the running job keeps its runner, no
// second runner is minted for it, and its end still frees the runner.
func TestRestartResumesWithoutDuplicates(t *testing.T) {
	dir := t.TempDir()
	f := newFake()
	h := newHarness(t, f, dir, "")
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "answered", func() bool { return h.answered(13, nonce(1)) })
	h.pickUp(13, nonce(1))
	name := h.ledger().RunnerOnSlot(13).Name
	f.send(t, "web-light", started(7, "fast-unit", name))
	eventually(t, "running", func() bool { r := h.ledger().Runners[name]; return r != nil && r.Job != nil })
	h.stop()

	for _, class := range Classes {
		f.conflicts["web-"+string(class)] = 2
	}
	h2 := newHarness(t, f, dir, "")
	h2.ask(14, nonce(2))
	eventually(t, "sessions open again", func() bool { return f.get(func(f *fakeGitHub) bool { return f.opened == 8 }) })
	time.Sleep(100 * time.Millisecond)
	if f.get(func(f *fakeGitHub) bool { return len(f.jits) != 1 }) || h2.answered(14, nonce(2)) {
		t.Fatal("no second runner for the running job")
	}
	f.send(t, "web-light", completed(7, "fast-unit", name))
	eventually(t, "its end frees the runner", func() bool { return len(h2.ledger().Runners) == 0 })
}

// A crash between the ledger and the answer: the slot still asks with the runner's nonce and no
// answer carries it. The runner is deleted and the slot answered again, not held for the start
// timeout.
func TestSlotThatNeverGotItsConfigIsFreedAtStart(t *testing.T) {
	dir := t.TempDir()
	f := newFake()
	os.MkdirAll(filepath.Join(dir, "run"), 0o755)
	l := NewLedger()
	l.Assigned(ooLight, 7, "fast-unit", time.Now())
	l.Runners["boxl-13-1"] = &Runner{Name: "boxl-13-1", ID: 55, Repo: "acme/web", Set: "web-light",
		Class: Light, Slot: 13, Nonce: nonce(1), Minted: time.Now()}
	if err := l.Save(filepath.Join(dir, "run/state.json")); err != nil {
		t.Fatal(err)
	}
	f.runners["boxl-13-1"] = RESTRunner{ID: 55, Name: "boxl-13-1", Status: "offline"}
	os.MkdirAll(filepath.Join(dir, "spool/requests"), 0o755)
	write(t, filepath.Join(dir, "spool/requests/slot-13"), nonce(1)+"\n")
	h := newHarness(t, f, dir, "")
	eventually(t, "the unanswered runner deleted", func() bool {
		return f.get(func(f *fakeGitHub) bool { return len(f.deleted) == 1 && f.deleted[0] == 55 })
	})
	h.advance(16 * time.Second)
	eventually(t, "the slot answered with a new runner", func() bool { return h.answered(13, nonce(1)) })
	if r := h.ledger().RunnerOnSlot(13); r == nil || r.Name == "boxl-13-1" {
		t.Fatalf("a new runner on slot 13: %+v", r)
	}
}

// The token rotates: the clients are built again with the new one, the sessions closed and opened.
// A newer token while the one in use has most of its hour: nothing rebuilt (root renews it every
// 20 minutes). Once the one in use has less than the margin left: rebuilt, with the newer one.
func TestTokenRotationRebuildsTheClientsNearExpiry(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	eventually(t, "open", func() bool { return f.get(func(f *fakeGitHub) bool { return f.opened == 4 }) })
	h.token("ghs_second", time.Now().Add(2*time.Hour))
	time.Sleep(100 * time.Millisecond)
	if f.get(func(f *fakeGitHub) bool { return len(f.tokens) != 1 || f.closed != 0 }) {
		t.Fatal("a renewal alone rebuilds nothing")
	}
	// The one in use (an hour) comes within the 15-minute margin: rebuilt with the newer one.
	h.advance(46 * time.Minute)
	eventually(t, "rebuilt with the new token", func() bool {
		return f.get(func(f *fakeGitHub) bool {
			return len(f.tokens) == 2 && f.tokens[1] == "ghs_second" && f.closed == 4 && f.opened == 8
		})
	})
}

// The REST reconcile: an earlier listener's idle runner is deleted, a busy one counted, a job
// GitHub says completed dropped.
func TestReconcileAgainstREST(t *testing.T) {
	f := newFake()
	old := time.Now().Add(-time.Hour).Unix()
	f.runners[fmt.Sprintf("boxl-15-%d", old)] = RESTRunner{ID: 1, Name: fmt.Sprintf("boxl-15-%d", old), Status: "online"}
	f.runners[fmt.Sprintf("boxl-16-%d", old)] = RESTRunner{ID: 2, Name: fmt.Sprintf("boxl-16-%d", old), Busy: true}
	f.runners[fmt.Sprintf("box-3-%d", old)] = RESTRunner{ID: 3, Name: fmt.Sprintf("box-3-%d", old), Status: "online"}
	f.runJobs[7] = []RESTJob{{Name: "fast-unit", Status: "completed"}}
	h := newHarness(t, f, t.TempDir(), "")
	eventually(t, "the idle one deleted, another prefix's left", func() bool {
		return f.get(func(f *fakeGitHub) bool { return len(f.deleted) == 1 && f.deleted[0] == 1 })
	})
	if l := h.ledger(); len(l.Runners) != 1 || l.Used()[""] != 1 {
		t.Fatalf("the busy one counted: %+v", l.Runners)
	}
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "assigned", func() bool { return len(h.ledger().Jobs) == 1 })
	h.advance(3 * time.Minute)
	h.s.reconcile(context.Background())
	if len(h.ledger().Jobs) != 0 {
		t.Fatal("a job GitHub says completed is dropped")
	}
}

// SIGTERM: every session closed before the process ends (a restart then gets new ones at once).
func TestStopClosesEverySession(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	eventually(t, "open", func() bool { return f.get(func(f *fakeGitHub) bool { return f.opened == 4 }) })
	h.stop()
	if !f.get(func(f *fakeGitHub) bool { return f.closed == 4 }) {
		t.Fatal("every session closed")
	}
}

// Drained (CI_ENABLED=0): nothing answered.
func TestDrainAnswersNothing(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	write(t, filepath.Join(h.dir, "opt/config.env"),
		"CI_PERSONAL_LOGIN=acme\nCI_SLOTS=16\nCI_ENABLED=0\nCI_LISTENER_SLOTS='13-16'\nCI_LISTENER_REPOS='acme/web'\n")
	time.Sleep(50 * time.Millisecond)
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	time.Sleep(100 * time.Millisecond)
	if h.answered(13, nonce(1)) {
		t.Fatal("drained: no answer")
	}
}

// A missed JobStarted: the job would stay a phantom waiting job on a "starting" runner (which the
// start timeout would then delete under its job). The reconcile, once the run is quiet, reads
// GitHub's answer: in progress on that runner, so running; the runner busy, so never timed out.
func TestReconcileMarksAMissedStart(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "CI_LISTENER_START_TIMEOUT=300\n")
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "answered", func() bool { return h.answered(13, nonce(1)) })
	h.pickUp(13, nonce(1))
	r := h.ledger().RunnerOnSlot(13)
	// The runner took the job; its JobStarted never comes.
	f.mu.Lock()
	f.runJobs[7] = []RESTJob{{Name: "fast-unit", Status: "in_progress", RunnerName: r.Name}}
	f.runners[r.Name] = RESTRunner{ID: r.ID, Name: r.Name, Status: "online", Busy: true}
	f.mu.Unlock()
	// Within the quiet time (a message named the run a moment ago): not read.
	h.advance(150 * time.Second)
	h.s.reconcile(context.Background())
	if f.get(func(f *fakeGitHub) bool { return f.jobReads != 0 }) {
		t.Fatal("a run a message named lately is not read")
	}
	if len(h.ledger().Waiting("web-light")) != 1 {
		t.Fatal("still waiting (the phantom)")
	}
	h.advance(60 * time.Second)
	h.s.reconcile(context.Background())
	l := h.ledger()
	if f.get(func(f *fakeGitHub) bool { return f.jobReads != 1 }) || len(l.Waiting("web-light")) != 0 ||
		l.Runners[r.Name].Job == nil || !l.Runners[r.Name].Busy {
		t.Fatalf("marked running on its busy runner: %+v", l.Runners[r.Name])
	}
	// Past the start timeout: a busy runner is not deleted.
	h.advance(10 * time.Minute)
	time.Sleep(50 * time.Millisecond)
	if f.get(func(f *fakeGitHub) bool { return len(f.deleted) != 0 }) {
		t.Fatal("a busy runner never takes no job in time")
	}
	// And back: GitHub says queued again (its runner lost it): waiting.
	f.mu.Lock()
	f.runJobs[7] = []RESTJob{{Name: "fast-unit", Status: "queued"}}
	f.mu.Unlock()
	h.s.reconcile(context.Background())
	if len(h.ledger().Waiting("web-light")) != 1 {
		t.Fatal("queued again: waiting")
	}
}

// A GitHub that hangs holds the reconcile, never the allocator: slots are answered meanwhile,
// and the reconcile ends at its time limit.
func TestReconcileNeverHoldsTheAllocator(t *testing.T) {
	started := time.Now()
	f := newFake()
	f.block = true
	tune = func(s *Service) { s.ReconcileEvery, s.ReconcileLimit = 20*time.Millisecond, 300*time.Millisecond }
	h := newHarness(t, f, t.TempDir(), "")
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "answered while the reconcile hangs", func() bool { return h.answered(13, nonce(1)) })
	// The first (before any pass) ended at its limit; the periodic ones run one at a time beside
	// the passes.
	if time.Since(started) > 4*time.Second {
		t.Fatal("the reconcile held the allocator")
	}
}

// A run that keeps talking is never quiet: its jobs are read all the same every recheckEvery. And
// an answer read while a message about the run came (a re-run, a start) is left for the next read.
func TestReconcileRechecksBusyRunsAndSkipsAnswersOverrun(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "assigned", func() bool { return len(h.ledger().Jobs) == 1 })
	hear := func(run int64) {
		h.s.mu.Lock()
		h.s.heard[JobKey{Repo: "acme/web", Run: run}] = h.s.Now()
		h.s.mu.Unlock()
	}
	f.mu.Lock()
	f.runJobs[7] = []RESTJob{{Name: "fast-unit", Status: "completed"}}
	f.mu.Unlock()
	for minute := 1; minute <= 11; minute++ {
		h.advance(time.Minute)
		hear(7)
		h.s.reconcile(context.Background())
		reads := f.get(func(f *fakeGitHub) bool { return f.jobReads > 0 })
		if minute < 10 && (reads || len(h.ledger().Jobs) != 1) {
			t.Fatalf("minute %d: a run that talks is not read before 10 minutes", minute)
		}
	}
	if len(h.ledger().Jobs) != 0 {
		t.Fatal("read after 10 minutes however it talks: the completed job dropped")
	}
	// The read races a message: its answer ("completed") is not applied, the next one is.
	f.send(t, "web-light", assigned(8, "fast-db"))
	eventually(t, "assigned", func() bool { return len(h.ledger().Jobs) == 1 })
	f.mu.Lock()
	f.runJobs[8] = []RESTJob{{Name: "fast-db", Status: "completed"}}
	f.onRunJobs = func() {
		h.s.mu.Lock()
		h.s.heard[JobKey{Repo: "acme/web", Run: 8}] = h.s.Now().Add(time.Second)
		h.s.mu.Unlock()
	}
	f.mu.Unlock()
	h.advance(3 * time.Minute)
	h.s.reconcile(context.Background())
	if len(h.ledger().Jobs) != 1 {
		t.Fatal("an answer read while a message came is left for the next read")
	}
	f.mu.Lock()
	f.onRunJobs = nil
	f.mu.Unlock()
	h.advance(4 * time.Minute) // quiet again since that message
	h.s.reconcile(context.Background())
	if len(h.ledger().Jobs) != 0 {
		t.Fatal("the next read applies it")
	}
}
