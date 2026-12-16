package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// sessionsOpen: the sets with a session now.
func (f *fakeGitHub) sessionsOpen() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var open []string
	for id := range f.sessions {
		open = append(open, f.names[id])
	}
	slices.Sort(open)
	return open
}

var ooSets = []string{"web-gate", "web-light", "web-normal", "web-tail"}

func TestInstallationLossRecoveryAndRotation(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "CI_LISTENER_REPOS='acme/web Example-Org/two'\n")
	onlyPersonal := func() bool {
		q := h.queue()
		return len(q.Skipped) == 1 && q.Skipped[0].Repo == "Example-Org/two" &&
			slices.Equal(f.sessionsOpen(), ooSets)
	}
	eventually(t, "missing organization skipped", onlyPersonal)
	org := filepath.Join(h.dir, "token/owners/example-org")
	if err := os.MkdirAll(org, 0o700); err != nil {
		t.Fatal(err)
	}
	renew := func(value string, life time.Duration) {
		write(t, filepath.Join(org, "token"), value)
		write(t, filepath.Join(org, "expires"), fmt.Sprint(h.s.Now().Add(life).Unix()))
	}
	joined := func(value string) bool {
		return f.get(func(f *fakeGitHub) bool {
			n := len(f.tokens)
			return n >= 2 && f.tokens[n-2] == "ghs_first" && f.tokens[n-1] == value && len(f.sessions) == 8
		})
	}
	renew("ghs_other", 20*time.Minute)
	eventually(t, "both accounts served", func() bool { return joined("ghs_other") })
	renew("ghs_renewed", 30*time.Minute)
	h.advance(6 * time.Minute)
	eventually(t, "organization token rotates first", func() bool { return joined("ghs_renewed") })
	h.advance(20 * time.Minute)
	eventually(t, "only the expired installation drops out", onlyPersonal)
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "personal work still runs", func() bool { return h.answered(13, nonce(1)) })
}

// A repository whose sets fail (not in the App's installation, say) is left out: web's sessions
// open and serve a job meanwhile, queue.json's `repos` names web alone, and the generation goes on.
// Tried again every RepoRetry: once its sets can be made, they join without closing web's.
func TestARepositoryWhoseSetsFailIsLeftOut(t *testing.T) {
	for name, fail := range map[string]func(f *fakeGitHub, err error){
		"its sets":   func(f *fakeGitHub, err error) { f.failSets["acme/gone"] = err },
		"its client": func(f *fakeGitHub, err error) { f.failClients["acme/gone"] = err },
	} {
		t.Run(name, func(t *testing.T) {
			f := newFake()
			fail(f, errors.New("404 Not Found"))
			h := newHarness(t, f, t.TempDir(), "CI_LISTENER_REPOS='acme/web acme/gone'\n")
			eventually(t, "web's four sessions", func() bool { return slices.Equal(f.sessionsOpen(), ooSets) })
			h.ask(13, nonce(1))
			f.send(t, "web-light", assigned(7, "fast-unit"))
			eventually(t, "web's job served", func() bool { return h.answered(13, nonce(1)) })
			eventually(t, "queue.json: web alone", func() bool { return slices.Equal(h.queue().Repos, []string{"acme/web"}) })

			// Its failure mended: within RepoRetry nothing is tried; past it, its sets join.
			f.mu.Lock()
			delete(f.failSets, "acme/gone")
			delete(f.failClients, "acme/gone")
			f.mu.Unlock()
			time.Sleep(100 * time.Millisecond)
			if len(f.sessionsOpen()) != 4 {
				t.Fatal("tried again only after RepoRetry")
			}
			h.advance(61 * time.Second)
			eventually(t, "its four sessions join", func() bool { return len(f.sessionsOpen()) == 8 })
			eventually(t, "queue.json: both", func() bool {
				return slices.Equal(h.queue().Repos, []string{"acme/web", "acme/gone"})
			})
			if f.get(func(f *fakeGitHub) bool { return f.closed != 0 || f.opened != 8 }) {
				t.Fatal("web's sessions kept: the generation never ended")
			}
		})
	}
}

// Every repository failing: nothing served, the listener still runs and tries again.
func TestEveryRepositoryFailingKeepsTrying(t *testing.T) {
	f := newFake()
	f.failSets["acme/web"] = errors.New("503")
	h := newHarness(t, f, t.TempDir(), "")
	eventually(t, "queue.json: none", func() bool { q := h.queue(); return q.Version == 2 && len(q.Repos) == 0 })
	first := f.get(func(f *fakeGitHub) bool { return f.ensures["web-gate"] == 1 })
	if !first {
		t.Fatal("tried once")
	}
	f.mu.Lock()
	delete(f.failSets, "acme/web")
	f.mu.Unlock()
	h.advance(61 * time.Second)
	eventually(t, "web's sessions", func() bool { return slices.Equal(f.sessionsOpen(), ooSets) })
}

// The sets' ids are kept across generations: a token rebuild ensures nothing; a change of the
// repositories ensures every set again.
func TestSetIDsKeptAcrossTokenRebuilds(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	eventually(t, "open", func() bool { return f.get(func(f *fakeGitHub) bool { return f.opened == 4 }) })
	ensured := func(want int) bool {
		return f.get(func(f *fakeGitHub) bool {
			for _, set := range ooSets {
				if f.ensures[set] != want {
					return false
				}
			}
			return true
		})
	}
	if !ensured(1) {
		t.Fatal("each set ensured once")
	}
	h.token("ghs_second", time.Now().Add(2*time.Hour))
	h.advance(46 * time.Minute)
	eventually(t, "rebuilt with the new token", func() bool {
		return f.get(func(f *fakeGitHub) bool { return len(f.tokens) == 2 && f.opened == 8 })
	})
	if !ensured(1) {
		t.Fatal("a token rebuild ensures nothing")
	}
	write(t, h.s.Paths.Config, "CI_PERSONAL_LOGIN=acme\nCI_SLOTS=16\nCI_ENABLED=1\nCI_LISTENER_SLOTS='13-16'\n"+
		"CI_LISTENER_REPOS='acme/web acme/drawing'\n")
	eventually(t, "the sets changed: every set ensured again", func() bool {
		return ensured(2) && f.get(func(f *fakeGitHub) bool { return f.ensures["drawing-light"] == 1 })
	})
	eventually(t, "eight sessions", func() bool { return len(f.sessionsOpen()) == 8 })
}

// endSession ends the open session on a set id with the error (the SDK's listener failing).
func (f *fakeGitHub) endSession(t *testing.T, id int, err error) {
	t.Helper()
	eventually(t, fmt.Sprintf("a session on set %d", id), func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		end, ok := f.ends[id]
		if ok {
			end <- err
		}
		return ok
	})
}

// queue.json says the repositories left out, with why; once one joins, none.
func TestQueueSaysTheSkippedRepositories(t *testing.T) {
	f := newFake()
	f.failSets["acme/gone"] = errors.New("404 Not Found")
	h := newHarness(t, f, t.TempDir(), "CI_LISTENER_REPOS='acme/web acme/gone'\n")
	eventually(t, "skipped, with why", func() bool {
		q := h.queue()
		return len(q.Skipped) == 1 && q.Skipped[0].Repo == "acme/gone" &&
			strings.Contains(q.Skipped[0].Why, "404 Not Found")
	})
	f.mu.Lock()
	delete(f.failSets, "acme/gone")
	f.mu.Unlock()
	h.advance(61 * time.Second)
	eventually(t, "none skipped", func() bool { q := h.queue(); return q.Skipped != nil && len(q.Skipped) == 0 && len(q.Repos) == 2 })
}

// A set deleted while its id was kept: its session's 404 drops that id and ensures that set alone
// (created again: a new id), and its next session opens on it; the other sets are untouched.
func TestAGoneSetIsEnsuredAgainAlone(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "")
	eventually(t, "open", func() bool { return slices.Equal(f.sessionsOpen(), ooSets) })
	f.mu.Lock()
	old := f.ids["web-light"]
	delete(f.ids, "web-light")
	f.gone[old] = true
	f.mu.Unlock()
	f.endSession(t, old, fmt.Errorf("%w: 404", ErrSetGone))
	eventually(t, "ensured again, a session on its new id", func() bool {
		return f.get(func(f *fakeGitHub) bool {
			_, open := f.sessions[f.ids["web-light"]]
			return f.ensures["web-light"] == 2 && f.ids["web-light"] != old && open
		})
	})
	for _, set := range []string{"web-gate", "web-normal", "web-tail"} {
		if f.get(func(f *fakeGitHub) bool { return f.ensures[set] != 1 }) {
			t.Fatalf("%s untouched", set)
		}
	}
	h.s.mu.Lock()
	id, ensured := h.s.setIDs["web-light"], h.s.ensured["web-light"]
	h.s.mu.Unlock()
	if now := f.get(func(f *fakeGitHub) bool { return f.ids["web-light"] == id && id == ensured }); !now {
		t.Fatal("the new id kept for the runners and the next generation")
	}
	h.ask(13, nonce(1))
	f.send(t, "web-light", assigned(7, "fast-unit"))
	eventually(t, "served on it", func() bool { return h.answered(13, nonce(1)) })
}

// setID: a set's id now.
func (f *fakeGitHub) setID(set string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ids[set]
}

// safeBuffer: a log the listener's goroutines write while the test reads it.
type safeBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *safeBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *safeBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// A session that keeps failing (here: its set gone, and ensuring it fails) is said once while it
// fails, however often it is tried; once a session opens, a new failure is said again.
func TestASessionFailureIsSaidOnce(t *testing.T) {
	var logs safeBuffer
	tune = func(s *Service) { s.Log = slog.New(slog.NewTextHandler(&logs, nil)) }
	f := newFake()
	newHarness(t, f, t.TempDir(), "")
	eventually(t, "open", func() bool { return len(f.sessionsOpen()) == 4 })
	said := func() int { return strings.Count(logs.String(), "session ended") }
	f.mu.Lock()
	gone := f.ids["web-tail"]
	f.gone[gone] = true
	delete(f.ids, "web-tail")
	f.failSets["acme/web"] = errors.New("503")
	f.mu.Unlock()
	f.endSession(t, gone, fmt.Errorf("%w: 404", ErrSetGone))
	eventually(t, "tried again and again", func() bool {
		return f.get(func(f *fakeGitHub) bool { return f.ensures["web-tail"] >= 6 })
	})
	if n := said(); n != 1 {
		t.Fatalf("said once while it fails, not %d times", n)
	}
	f.mu.Lock()
	delete(f.failSets, "acme/web")
	f.mu.Unlock()
	eventually(t, "open again on a new id", func() bool { return len(f.sessionsOpen()) == 4 })
	f.endSession(t, f.setID("web-tail"), errors.New("500"))
	eventually(t, "a new failure said again", func() bool { return said() == 2 })
}

// The reconcile lists the runners of the served repositories, and of a left-out one only while
// the ledger holds a runner of it.
func TestReconcileListsServedRepositories(t *testing.T) {
	f := newFake()
	f.failSets["acme/gone"] = errors.New("404")
	h := newHarness(t, f, t.TempDir(), "CI_LISTENER_REPOS='acme/web acme/gone'\n")
	eventually(t, "web open", func() bool { return len(f.sessionsOpen()) == 4 })
	reads := func() []string {
		f.mu.Lock()
		defer f.mu.Unlock()
		out := slices.Clone(f.runnerReads)
		f.runnerReads = nil
		return out
	}
	reads()
	h.s.reconcile(context.Background())
	if got := reads(); !slices.Equal(got, []string{"acme/web"}) {
		t.Fatalf("served alone: %v", got)
	}
	h.s.mu.Lock()
	h.s.ledger.Runners["boxl-13-1"] = &Runner{Name: "boxl-13-1", Repo: "acme/gone", Set: "gone-light",
		Class: Light, Slot: 13, Minted: h.s.Now()}
	h.s.mu.Unlock()
	h.s.reconcile(context.Background())
	if got := reads(); !slices.Equal(got, []string{"acme/web", "acme/gone"}) {
		t.Fatalf("and the one the ledger holds a runner of: %v", got)
	}
	// A job alone (its runner forgotten) keeps a repository listed too.
	h.s.mu.Lock()
	delete(h.s.ledger.Runners, "boxl-13-1")
	h.s.ledger.Assigned(SetRef{Repo: "acme/left", Class: Light, Name: "left-light"}, 9, "fast-unit", h.s.Now())
	h.s.mu.Unlock()
	h.s.reconcile(context.Background())
	if got := reads(); !slices.Equal(got, []string{"acme/web", "acme/left"}) {
		t.Fatalf("and the one the ledger holds a job of: %v", got)
	}
}

// api.json carries the gate reserve's measure beside the REST calls.
func TestAPIJSONSaysTheGateReserve(t *testing.T) {
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "CI_LISTENER_HEAVY=6\nCI_LISTENER_GATE_RESERVE=2\n")
	eventually(t, "open", func() bool { return len(f.sessionsOpen()) == 4 })
	h.s.mu.Lock()
	h.s.reserve = reserveStats{Measured: 10 * time.Second, AtCapNoGate: 5 * time.Second}
	h.s.recordUsageLocked()
	h.s.mu.Unlock()
	data, err := os.ReadFile(filepath.Join(h.dir, "run/api.json"))
	if err != nil {
		t.Fatal(err)
	}
	var api struct {
		GateReserve struct {
			Measured float64 `json:"measuredSeconds"`
			AtCap    float64 `json:"atCapNoGateShare"`
		} `json:"gateReserve"`
	}
	if json.Unmarshal(data, &api) != nil || api.GateReserve.Measured != 10 || api.GateReserve.AtCap != 0.5 {
		t.Fatalf("api.json: %s", data)
	}
	eventually(t, "queue.json's budgets say the reserve", func() bool {
		return h.queue().Slots.Budgets["gateReserve"] == 2
	})
}
