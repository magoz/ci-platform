package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTrustRequiresExclusiveAccessAndEveryAssignedRun(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "token"), "ghs_test")
	write(t, filepath.Join(dir, "expires"), fmt.Sprint(time.Now().Add(time.Hour).Unix()))
	const trusted = `{"id":7,"actor":{"id":42},"triggering_actor":{"id":42},
	"repository":{"private":true,"full_name":"acme/app","id":9},
	"head_repository":{"id":9},"event":"pull_request","head_commit":{"author":{"email":"me@example.org"}}}`
	for _, test := range []struct{ what, from, to string }{
		{"exclusive", "", ""}, {"shared", `[{"id":42}]`, `[{"id":42},{"id":1}]`},
		{"public", `"private":true`, `"private":false`},
		{"fork", `"head_repository":{"id":9}`, `"head_repository":{"id":8}`},
		{"spoofed email", `"actor":{"id":42}`, `"actor":{"id":1}`},
		{"rerun", `"triggering_actor":{"id":42}`, `"triggering_actor":{"id":1}`},
		{"author", "me@example.org", "them@example.org"},
		{"unsupported event", "pull_request", "pull_request_target"},
	} {
		t.Run(test.what, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body := trusted
				switch r.URL.Path {
				case "/repos/acme/app/collaborators":
					body = `[{"id":42}]`
				case "/repos/acme/app/actions/runs/7":
				default:
					http.Error(w, "unavailable", 403)
					return
				}
				fmt.Fprint(w, strings.ReplaceAll(body, test.from, test.to))
			}))
			defer srv.Close()
			api := NewLiveREST(dir).(liveREST)
			api.base = srv.URL
			check := func(ids ...int64) error {
				return api.authorize(context.Background(), Trust{Actor: "42", Authors: []string{"me@example.org"}}, "acme/app", ids)
			}
			if err := check(7); (err == nil) != (test.what == "exclusive") {
				t.Fatalf("unexpected decision %v", err)
			}
			if check(7, 8) == nil || check(0) == nil || check() == nil {
				t.Fatal("unverified demand authorized")
			}
		})
	}
}

func TestScopedReaderException(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "token"), "ghs_test")
	write(t, filepath.Join(dir, "expires"), fmt.Sprint(time.Now().Add(time.Hour).Unix()))
	const users = `[{"id":11,"role_name":"read","permissions":{"pull":true,"push":false,"maintain":false,"admin":false,"triage":false}},{"id":42}]`
	const metadata = `{"private":true,"full_name":"acme/app","allow_forking":false}`
	for _, tt := range []struct{ name, exception, from, to string }{
		{"reader", "acme/app:11", "", ""},
		{"wrong repo", "acme/another:11", "", ""},
		{"unknown reader", "acme/app:12", "", ""},
		{"writer", "acme/app:11", `"push":false`, `"push":true`},
		{"unknown permission", "acme/app:11", `"push":false,`, ``},
		{"forks", "acme/app:11", `"allow_forking":false`, `"allow_forking":true`},
		{"another collaborator", "acme/app:11", `{"id":42}`, `{"id":42},{"id":22}`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body := metadata
				if strings.HasSuffix(r.URL.Path, "/collaborators") {
					body = users
				}
				fmt.Fprint(w, strings.ReplaceAll(body, tt.from, tt.to))
			}))
			defer srv.Close()
			api := NewLiveREST(dir).(liveREST)
			api.base = srv.URL
			err := api.exclusive(context.Background(), Trust{Actor: "42", Reader: tt.exception}, "acme/app")
			if (err == nil) != (tt.name == "reader") {
				t.Fatalf("unexpected access: %v", err)
			}
		})
	}
}

func TestNamedSharedRepository(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "token"), "ghs_test")
	write(t, filepath.Join(dir, "expires"), fmt.Sprint(time.Now().Add(time.Hour).Unix()))
	const run = `{"id":7,"actor":{"id":42},"triggering_actor":{"id":42},
	"repository":{"private":true,"full_name":"acme/app","id":9},
	"head_repository":{"id":9},"event":"push","head_commit":{"author":{"email":"me@example.org"}}}`
	const users = `[{"id":11,"role_name":"admin","permissions":{"pull":true,"push":true,"admin":true}},{"id":12,"role_name":"write"},{"id":42}]`
	const metadata = `{"private":true,"full_name":"acme/app","id":9,"default_branch":"trunk","allow_forking":false}`
	for _, tt := range []struct {
		name, shared, from, to string
		allowed                bool
	}{
		{"named admins", "acme/app:11,12", "", "", true},
		{"a named member who left", "acme/app:11,12,13", "", "", true},
		{"nobody named", "", "", "", false},
		{"another repository", "acme/another:11,12", "", "", false},
		{"one not named", "acme/app:11", "", "", false},
		{"forks", "acme/app:11,12", `"allow_forking":false`, `"allow_forking":true`, false},
		{"public", "acme/app:11,12", `"private":true`, `"private":false`, false},
		{"owner gone", "acme/app:11,12", `,{"id":42}]`, `]`, false},
		{"a named member's run", "acme/app:11,12", `"actor":{"id":42},"triggering_actor":{"id":42}`,
			`"actor":{"id":11},"triggering_actor":{"id":11}`, false},
		{"a named member's rerun", "acme/app:11,12", `"triggering_actor":{"id":42}`, `"triggering_actor":{"id":11}`, false},
		{"a schedule in the owner's name", "acme/app:11,12", `"event":"push"`, `"event":"schedule","head_branch":"trunk"`, false},
		{"a merge queue gate", "acme/app:11,12", `"event":"push"`, `"event":"workflow_dispatch","head_branch":"gate/pr-5"`, false},
		{"the owner's manual run", "acme/app:11,12", `"event":"push"`, `"event":"workflow_dispatch","head_branch":"topic"`, true},
		{"a named member's commit", "acme/app:11,12", "me@example.org", "them@example.org", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body := metadata
				switch r.URL.Path {
				case "/repos/acme/app/collaborators":
					body = users
				case "/repos/acme/app/actions/runs/7":
					body = run
				}
				fmt.Fprint(w, strings.ReplaceAll(body, tt.from, tt.to))
			}))
			defer srv.Close()
			api := NewLiveREST(dir).(liveREST)
			api.base = srv.URL
			trust := Trust{Actor: "42", Authors: []string{"me@example.org"}, Shared: strings.Fields(tt.shared)}
			err := api.authorize(context.Background(), trust, "acme/app", []int64{7})
			// A refusal is a decision, never missing evidence.
			var denial *trustDenial
			if (err == nil) != tt.allowed || err != nil && !errors.As(err, &denial) {
				t.Fatalf("unexpected decision: %v", err)
			}
		})
	}
}

func TestSharedRepositoryListIsWhole(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "token"), "ghs_test")
	write(t, filepath.Join(dir, "expires"), fmt.Sprint(time.Now().Add(time.Hour).Unix()))
	full := `{"id":42}` + strings.Repeat(`,{"id":11}`, 99)
	for _, tt := range []struct {
		name, users, forking string
		allowed              bool
	}{
		{"everyone else gone", `{"id":42}`, "false", true},
		{"everyone else gone, forks allowed", `{"id":42}`, "true", false},
		{"a full page of collaborators", full, "false", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/collaborators") {
					fmt.Fprintf(w, "[%s]", tt.users)
					return
				}
				fmt.Fprintf(w, `{"private":true,"full_name":"acme/app","allow_forking":%s}`, tt.forking)
			}))
			defer srv.Close()
			api := NewLiveREST(dir).(liveREST)
			api.base = srv.URL
			err := api.exclusive(context.Background(), Trust{Actor: "42", Shared: []string{"acme/app:11"}}, "acme/app")
			if (err == nil) != tt.allowed {
				t.Fatalf("unexpected decision: %v", err)
			}
		})
	}
}

func TestSharedOrganizationNeedsItsMembers(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "owners", "example-org")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dir, "token"), "ghs_test")
	write(t, filepath.Join(dir, "expires"), fmt.Sprint(time.Now().Add(time.Hour).Unix()))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/collaborators") {
			fmt.Fprint(w, `[{"id":42},{"id":11}]`)
			return
		}
		fmt.Fprint(w, `{"private":true,"full_name":"example-org/app","allow_forking":false}`)
	}))
	defer srv.Close()
	api := NewLiveREST(root).(liveREST)
	api.base = srv.URL
	check := func() error {
		return api.exclusive(context.Background(), Trust{Actor: "42", Shared: []string{"example-org/app:11"}}, "example-org/app")
	}
	var denial *trustDenial
	if err := check(); !errors.As(err, &denial) {
		t.Fatalf("a list that may leave members out was taken as whole: %v", err)
	}
	write(t, filepath.Join(dir, "members"), "")
	if err := check(); err != nil {
		t.Fatal(err)
	}
}

func TestSharedRepositoriesAreNamedExactly(t *testing.T) {
	for shared, valid := range map[string]bool{
		"":                             true,
		"acme/app:11":                  true,
		"acme/app:11,12 acme/other:11": true,
		"acme/app":                     false,
		"acme/app:":                    false,
		"acme/app:11,":                 false,
		"acme/app:42":                  false,
		"acme/app:011":                 false,
		"acme/app:someone":             false,
		"acme:11":                      false,
		"acme/app:11 ACME/app:12":      false,
	} {
		trust := Trust{Actor: "42", Authors: []string{"me@example.org"}, Shared: strings.Fields(shared)}
		if err := trust.validate(); (err == nil) != valid {
			t.Errorf("%q: %v", shared, err)
		}
	}
	a, b := Trust{Actor: "42"}, Trust{Actor: "42", Shared: []string{"acme/app:11"}}
	if a.equal(b) || !b.equal(b) {
		t.Error("a changed member list must count as a changed policy")
	}
}

func TestPressureCapsAndRecovery(t *testing.T) {
	base := Config{Heavy: 11, GateReserve: 6, Light: 3, Tail: 2}
	for _, p := range []pressure{{Memory: 16}, {CPU: 50}, {Memory: 32}, {CPU: 85}} {
		got := p.limit(base)
		if got.Heavy >= base.Heavy || got.NormalCap() < 1 || got.GateReserve < 1 || got.Tail < 1 || got.Light < 1 {
			t.Fatalf("budget %+v", got)
		}
	}
	if got := (pressure{}).limit(base); got.Heavy != 11 || got.NormalCap() != 5 {
		t.Fatal("did not recover")
	}
}

func TestBoundedHistoryMeasuresWaitSeparately(t *testing.T) {
	l := NewLedger()
	start := time.Unix(100, 0)
	key := JobKey{"acme/app", 7, "tests"}
	l.Jobs[key.String()] = &Job{FirstSeen: start.Add(-5 * time.Second), StartedAt: &start}
	for i := 1; i <= 201; i++ {
		l.record(key, "success", start.Add(time.Duration(i)*time.Second))
	}
	if len(l.History) != 200 || l.History[0].Wall != 2 || l.History[199].Wait != 5 {
		t.Fatal("incorrect history window")
	}
}
