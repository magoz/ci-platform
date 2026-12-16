package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRESTUsesOnlyTheRepositoryInstallation(t *testing.T) {
	t.Setenv("CI_PERSONAL_LOGIN", "acme")
	dir := t.TempDir()
	org := filepath.Join(dir, "owners", "example-org")
	if err := os.MkdirAll(org, 0o700); err != nil {
		t.Fatal(err)
	}
	for path, token := range map[string]string{dir: "ghs_personal", org: "ghs_org"} {
		write(t, filepath.Join(path, "token"), token)
		write(t, filepath.Join(path, "expires"), fmt.Sprint(time.Now().Add(time.Hour).Unix()))
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		want := map[string]string{
			"GET /repos/acme/one/actions/runners":             "ghs_personal",
			"GET /repos/Example-Org/two/actions/runs/12/jobs": "ghs_org",
			"DELETE /repos/Example-Org/two/actions/runners/7": "ghs_org",
		}[r.Method+" "+r.URL.Path]
		if want == "" || r.Header.Get("Authorization") != "Bearer "+want {
			t.Errorf("unexpected request or installation for %s", r.URL.Path)
		}
		fmt.Fprint(w, `{}`)
	}))
	defer srv.Close()
	rest := NewLiveREST(dir).(liveREST)
	rest.base = srv.URL
	ctx := context.Background()
	if _, err := rest.Runners(ctx, "acme/one"); err != nil {
		t.Fatal(err)
	}
	if _, err := rest.RunJobs(ctx, "Example-Org/two", 12); err != nil {
		t.Fatal(err)
	}
	if err := rest.DeleteRunner(ctx, "Example-Org/two", 7); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(org, "expires"), fmt.Sprint(time.Now().Add(time.Minute).Unix()))
	for _, repo := range []string{"Example-Org/two", "unknown/three", "../one", "acme/.."} {
		if _, err := rest.Runners(ctx, repo); err == nil {
			t.Errorf("must not send a request for %q", repo)
		}
	}
}

// Every GET is conditional: an unchanged answer is a 304 (free) served from the cache, counted
// apart.
func TestRESTAsksWithETags(t *testing.T) {
	t.Setenv("CI_PERSONAL_LOGIN", "acme")
	asked := []string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.Header.Get("If-None-Match"))
		if r.Header.Get("Authorization") != "Bearer ghs_test" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Header.Get("If-None-Match") == `W/"v1"` {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", `W/"v1"`)
		fmt.Fprint(w, `{"runners": [{"id": 1, "name": "boxl-13-1", "status": "online", "busy": true}]}`)
	}))
	defer srv.Close()
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "token"), []byte("ghs_test\n"), 0o600)
	os.WriteFile(filepath.Join(dir, "expires"), []byte(fmt.Sprint(time.Now().Add(time.Hour).Unix())), 0o644)
	rest := NewLiveREST(dir).(liveREST)
	rest.base = srv.URL
	for i := 0; i < 2; i++ {
		runners, err := rest.Runners(context.Background(), "acme/web")
		if err != nil || len(runners) != 1 || !runners[0].Busy {
			t.Fatalf("read %d: %+v %v", i, runners, err)
		}
	}
	if len(asked) != 2 || asked[0] != "" || asked[1] != `W/"v1"` {
		t.Fatalf("asked %q", asked)
	}
	usage := rest.TakeUsage()
	if usage["runners 200"] != 1 || usage["runners 304"] != 1 || len(rest.TakeUsage()) != 0 {
		t.Fatalf("usage %v", usage)
	}
}
