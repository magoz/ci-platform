package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestScheduleTrustAndCancellationEvidence(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "token"), "ghs_test")
	write(t, filepath.Join(dir, "expires"), fmt.Sprint(time.Now().Add(time.Hour).Unix()))
	const run = `{"id":7,"actor":{"id":42},"triggering_actor":{"id":42},"event":"schedule",
	"repository":{"private":true,"full_name":"acme/web","id":9},"head_repository":{"id":9},
	"status":"queued","run_attempt":2,"head_branch":"trunk","head_commit":{"author":{"email":"me@example.org"}}}`
	const metadata = `{"private":true,"full_name":"acme/web","id":9,"default_branch":"trunk"}`
	for _, tc := range []struct {
		name, from, to string
		allow, cancel  bool
	}{
		{"default branch", "", "", true, false},
		{"wrong branch", `"head_branch":"trunk"`, `"head_branch":"other"`, false, true},
		{"wrong actor", `"actor":{"id":42}`, `"actor":{"id":2}`, false, true},
		{"rerun", `"triggering_actor":{"id":42}`, `"triggering_actor":{"id":2}`, false, true},
		{"wrong author", "me@example.org", "them@example.org", false, true},
		{"fork", `"head_repository":{"id":9}`, `"head_repository":{"id":8}`, false, true},
		{"unsupported", "schedule", "pull_request_target", false, true},
		{"missing author", "me@example.org", "", false, false},
		{"missing default", `"default_branch":"trunk"`, `"default_branch":""`, false, false},
		{"wrong repository", `"full_name":"acme/web"`, `"full_name":"other/web"`, false, false},
		{"started", `"status":"queued","run_attempt":2,"head_branch":"trunk"`, `"status":"in_progress","run_attempt":2,"head_branch":"other"`, false, false},
		{"missing attempt", `"run_attempt":2,"head_branch":"trunk"`, `"head_branch":"other"`, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body string
				switch r.URL.Path {
				case "/repos/acme/web/collaborators":
					body = `[{"id":42}]`
				case "/repos/acme/web":
					body = metadata
				case "/repos/acme/web/actions/runs/7":
					body = run
				default:
					http.NotFound(w, r)
					return
				}
				fmt.Fprint(w, strings.ReplaceAll(body, tc.from, tc.to))
			}))
			defer srv.Close()
			api := NewLiveREST(dir).(liveREST)
			api.base = srv.URL
			err := api.authorize(t.Context(), Trust{Actor: "42", Authors: []string{"me@example.org"}}, "acme/web", []int64{7})
			var denial *trustDenial
			cancel := errors.As(err, &denial) && denial.queuedAttempt == 2 && denial.run == 7 && denial.repoID == 9
			if (err == nil) != tc.allow || cancel != tc.cancel {
				t.Fatalf("decision %v, cancel %t", err, cancel)
			}
		})
	}
}

func TestCancelRunUsesOperatorCLI(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	t.Setenv("ARGS", filepath.Join(dir, "args"))
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte("#!/bin/sh\necho \"$@\" >\"$ARGS\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if cancelRun(t.Context(), "acme/..", 7) == nil || cancelRun(t.Context(), "acme/web", 0) == nil {
		t.Fatal("invalid cancellation target")
	}
	if err := cancelRun(t.Context(), "acme/web", 7); err != nil {
		t.Fatal(err)
	}
	args, err := os.ReadFile(filepath.Join(dir, "args"))
	if err != nil || string(args) != "api --hostname github.com --method POST --silent repos/acme/web/actions/runs/7/cancel\n" {
		t.Fatalf("gh arguments %q, %v", args, err)
	}
}

func TestRejectedRunClearsOnlyAfterGitHubConfirms(t *testing.T) {
	denied := &trustDenial{run: 7, queuedAttempt: 1, repoID: 9, reason: "workflow"}
	cancelled := make(chan int64, 4)
	tune = func(s *Service) {
		s.Authorize = func(_ context.Context, _ Trust, _ string, ids []int64) error {
			if slices.Contains(ids, int64(7)) {
				return denied
			}
			return nil
		}
		s.CancelRun = func(_ context.Context, repo string, id int64) error {
			if repo != "acme/web" {
				t.Errorf("unexpected repo %s", repo)
			}
			cancelled <- id
			return nil
		}
	}
	f := newFake()
	h := newHarness(t, f, t.TempDir(), "CI_CANCEL_DENIED_RUNS=1\n")
	f.send(t, "web-light", assigned(7, "explore"))
	f.send(t, "web-light", assigned(8, "lint"))
	eventually(t, "both runs waiting", func() bool { return len(h.ledger().Jobs) == 2 })
	h.ask(13, nonce(1))
	eventually(t, "cancellation requested", func() bool { return len(cancelled) > 0 })
	if id := <-cancelled; id != 7 || len(h.ledger().Runners) != 0 || len(h.ledger().Jobs) != 2 {
		t.Fatalf("cancelled %d; a request is not confirmation", id)
	}
	end := completed(7, "explore", "")
	end.JobCompletedMessages[0].Result = "canceled"
	f.send(t, "web-light", end)
	eventually(t, "rejected run left", func() bool { return len(h.ledger().Waiting("web-light")) == 1 })
	h.advance(mintInterval)
	eventually(t, "neighbor served", func() bool { return h.answered(13, nonce(1)) })
	data, err := os.ReadFile(filepath.Join(h.spool.Answers, "slot-13"))
	if err != nil || !strings.HasSuffix(string(data), "\nacme/web\n8 \n") || len(cancelled) != 0 {
		t.Fatalf("wrong authorized runs: %q, %v", data, err)
	}
}

func TestCancelRechecksPolicyAttemptAndAssignment(t *testing.T) {
	for _, change := range []string{"off", "allowed", "timeout", "repository", "rerun", "started", "drain", "opt-out", "gone", "policy", "removed"} {
		t.Run(change, func(t *testing.T) {
			config := "CI_PERSONAL_LOGIN=acme\nCI_LISTENER_REPOS=acme/web\nCI_CANCEL_DENIED_RUNS=1\n"
			file := filepath.Join(t.TempDir(), "config.env")
			write(t, file, config)
			cfg, err := LoadConfig(file)
			if err != nil {
				t.Fatal(err)
			}
			s := Service{Paths: Paths{Config: file}, ledger: NewLedger(), config: cfg}
			s.config.CancelDenied = change != "off"
			s.ledger.Assigned(ooNormal, 7, "unit", t0)
			first := trustDenial{run: 7, queuedAttempt: 1, repoID: 9}
			s.Authorize = func(_ context.Context, _ Trust, _ string, ids []int64) error {
				if !slices.Equal(ids, []int64{7}) {
					t.Fatal(ids)
				}
				again := first
				switch change {
				case "off":
					t.Fatal("opted out")
				case "allowed":
					return nil
				case "timeout":
					return context.DeadlineExceeded
				case "repository":
					return &trustDenial{}
				case "rerun":
					again.queuedAttempt++
				case "started":
					again.queuedAttempt = 0
				case "drain":
					write(t, file, config+"CI_ENABLED=0\n")
				case "opt-out":
					write(t, file, config+"CI_CANCEL_DENIED_RUNS=0\n")
				case "gone":
					s.ledger = NewLedger()
				case "policy":
					write(t, file, config+"CI_TRUSTED_ACTOR_ID=2\nCI_TRUSTED_AUTHORS=me@example.org\nCI_LISTENER_SLOTS=1-16\n")
				case "removed":
					write(t, file, config+"CI_LISTENER_REPOS=acme/other\n")
				}
				return &again
			}
			s.CancelRun = func(context.Context, string, int64) error {
				t.Fatal("unexpected cancellation")
				return nil
			}
			if publish := s.cancelDenied(t.Context(), ooNormal, cfg.Trust, &first); publish != (change == "off") {
				t.Fatalf("publish denial: %t", publish)
			}
			if _, err := LoadConfig(file); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestQueueOnlyPublishesConfirmedRejection(t *testing.T) {
	for _, changed := range []bool{false, true} {
		file := filepath.Join(t.TempDir(), "config.env")
		write(t, file, "CI_PERSONAL_LOGIN=acme\nCI_LISTENER_REPOS=acme/web\nCI_CANCEL_DENIED_RUNS=1\n")
		cfg, err := LoadConfig(file)
		if err != nil {
			t.Fatal(err)
		}
		f := newFake()
		s := Service{Paths: Paths{Config: file}, ledger: NewLedger(), config: cfg, sets: cfg.Sets(),
			clients: map[string]Sets{ooNormal.Repo: fakeSets{f, ooNormal.Repo}}, authRetry: map[SetRef]time.Time{},
			Now: time.Now, Log: slog.New(slog.DiscardHandler)}
		s.ledger.Assigned(ooNormal, 7, "unit", t0)
		s.ledger.Assigned(ooGate, 7, "gate", t0)
		s.ledger.Assigned(ooGate, 8, "other", t0)
		denied := &trustDenial{run: 7, queuedAttempt: 1, repoID: 9}
		s.recordDecision(ooGate, cfg.Trust, []int64{7, 8}, denied)
		s.recordDecision(ooGate, cfg.Trust, []int64{7, 8}, &trustDenial{run: 8})
		s.ledger.Waiting(ooNormal.Name)[0].Denied = "repository"
		checks, writes := 0, 0
		s.Authorize = func(context.Context, Trust, string, []int64) error {
			checks++
			if changed && checks == 2 {
				return nil
			}
			return denied
		}
		s.CancelRun = func(context.Context, string, int64) error {
			writes++
			return errors.New("gh unavailable")
		}
		s.mint(t.Context(), Mint{Set: ooNormal, Slot: 13}, nonce(1), "test")
		jobs := s.queueLocked(t0).Order
		if checks != 2 || len(f.jits) != 0 || len(jobs) != 3 ||
			(changed && writes != 0) || (!changed && writes != 1) {
			t.Fatalf("changed %t: checks %d, writes %d, queue %+v", changed, checks, writes, jobs)
		}
		for _, job := range jobs {
			if job.Wait == "denied:repository" || (job.Wait == "denied:workflow") != (job.Run == 8 || !changed) {
				t.Fatalf("changed %t: wrong denial %+v", changed, job)
			}
		}
	}
}
