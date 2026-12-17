package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
)

// The GitHub the listener talks to, behind two ports (tests fake them): the scale sets' service

// (actions/scaleset: sets, sessions, JIT configs) and the REST API (runners, a run's jobs), both
// with the App's installation token (ci-runner.md § The minter's GitHub App: root's token service,
// kept for the listener), read from its directory; never the App's key.

// Token: the App's installation token as `ci-runner-auth` takes it (`app_token`): while it has
// five minutes left, else none.
type Token struct {
	Value   string
	Expires int64
}

var tokenPattern = regexp.MustCompile(`^ghs_[A-Za-z0-9_.-]+$`)

// Only operator uses the original installation. Never fall back across owners.
func tokenDir(root, repo string) string {
	owner, _, _ := strings.Cut(strings.ToLower(repo), "/")
	if owner == env("CI_PERSONAL_LOGIN", "") {
		return root
	}
	return filepath.Join(root, "owners", owner)
}

// One snapshot per installation for a generation. Missing credentials leave only that
// owner's repositories out; a recovered installation starts a new generation.
func installations(root string, repos []string, now time.Time) map[string]Token {
	tokens := map[string]Token{}
	for _, repo := range repos { // validated by NewConfig
		dir := tokenDir(root, repo)
		if _, seen := tokens[dir]; !seen {
			tokens[dir], _ = ReadToken(dir, now)
		}
	}
	return tokens
}

// ReadToken reads dir/token and dir/expires; an error when there is no usable token.
func ReadToken(dir string, now time.Time) (Token, error) {
	expires, err := os.ReadFile(filepath.Join(dir, "expires"))
	if err != nil {
		return Token{}, fmt.Errorf("no token expiry in %s", dir)
	}
	at, err := strconv.ParseInt(strings.TrimSpace(string(expires)), 10, 64)
	if err != nil || at <= now.Unix()+300 {
		return Token{}, fmt.Errorf("the token in %s expires within five minutes, or its expiry is unreadable", dir)
	}
	value, err := os.ReadFile(filepath.Join(dir, "token"))
	if err != nil {
		return Token{}, fmt.Errorf("no token in %s", dir)
	}
	token := strings.TrimSpace(string(value))
	if !tokenPattern.MatchString(token) {
		return Token{}, fmt.Errorf("the token in %s is not an installation token", dir)
	}
	return Token{Value: token, Expires: at}, nil
}

// Sets is a repository's scale sets' service, as one client built with one token.
type Sets interface {
	// Ensure: the set's id, the set created (its only label its name) when missing.
	Ensure(ctx context.Context, name string, group int) (int, error)
	// Listen opens a message session on the set (a 409 when another holds it: ErrConflict) and
	// runs the SDK's listener on it until ctx ends or the session fails; the session is closed
	// before it returns, but on a kill. A 404 (the set deleted, its id stale) is ErrSetGone.
	Listen(ctx context.Context, set int, owner string, maxAssigned int, scaler listener.Scaler) error
	// JIT registers a runner of the set: its config (only for the slot) and its id.
	JIT(ctx context.Context, set int, name string) (string, int64, error)
	// Delete removes the set and its runners (none: nothing to do).
	Delete(ctx context.Context, name string, group int) error
}

// ErrConflict: the set already has a session (one left by a killed listener: GitHub lets it lapse
// in about two minutes).
var ErrConflict = errors.New("the set already has a session")

// ErrSetGone: GitHub no longer knows the set's id (404: the set deleted while its id was kept):
// the set is ensured again, alone.
var ErrSetGone = errors.New("the set is gone")

type liveSets struct {
	client *scaleset.Client
}

// NewLiveSets: the SDK's client for the repository, with the token.
func NewLiveSets(repo, token, version string) (Sets, error) {
	client, err := scaleset.NewClientWithPersonalAccessToken(scaleset.NewClientWithPersonalAccessTokenConfig{
		GitHubConfigURL:     "https://github.com/" + repo,
		PersonalAccessToken: token,
		SystemInfo:          scaleset.SystemInfo{System: "box-listener", Version: version},
	})
	if err != nil {
		return nil, err
	}
	return liveSets{client: client}, nil
}

func (s liveSets) Ensure(ctx context.Context, name string, group int) (int, error) {
	set, err := s.client.GetRunnerScaleSet(ctx, group, name)
	if err != nil {
		return 0, err
	}
	if set != nil {
		return set.ID, nil
	}
	created, err := s.client.CreateRunnerScaleSet(ctx, &scaleset.RunnerScaleSet{
		Name:          name,
		RunnerGroupID: group,
		Labels:        []scaleset.Label{{Name: name, Type: "System"}},
	})
	if err != nil {
		return 0, err
	}
	return created.ID, nil
}

func (s liveSets) Listen(ctx context.Context, set int, owner string, maxAssigned int, scaler listener.Scaler) error {
	session, err := s.client.MessageSessionClient(ctx, set, owner)
	if errors.Is(err, scaleset.ConflictError) {
		return ErrConflict
	}
	if errors.Is(err, scaleset.NotFoundError) {
		return fmt.Errorf("%w: %w", ErrSetGone, err)
	}
	if err != nil {
		return err
	}
	defer func() {
		closing, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		defer cancel()
		session.Close(closing)
	}()
	l, err := listener.New(session, listener.Config{ScaleSetID: set, MaxRunners: maxAssigned})
	if err != nil {
		return err
	}
	err = l.Run(ctx, scaler)
	if errors.Is(err, scaleset.NotFoundError) {
		return fmt.Errorf("%w: %w", ErrSetGone, err)
	}
	return err
}

func (s liveSets) Delete(ctx context.Context, name string, group int) error {
	set, err := s.client.GetRunnerScaleSet(ctx, group, name)
	if err != nil || set == nil {
		return err
	}
	return s.client.DeleteRunnerScaleSet(ctx, set.ID)
}

func (s liveSets) JIT(ctx context.Context, set int, name string) (string, int64, error) {
	jit, err := s.client.GenerateJitRunnerConfig(ctx,
		&scaleset.RunnerScaleSetJitRunnerSetting{Name: name, WorkFolder: "_work"}, set)
	if err != nil {
		return "", 0, err
	}
	if jit.Runner == nil {
		return "", 0, errors.New("the JIT config names no runner")
	}
	return jit.EncodedJITConfig, int64(jit.Runner.ID), nil
}

// RESTRunner and RESTJob: what the REST API says of a runner and of a run's job.
type RESTRunner struct {
	ID     int64  `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status"`
	Busy   bool   `json:"busy"`
}

type RESTJob struct {
	Name       string `json:"name"`
	Status     string `json:"status"`
	RunnerName string `json:"runner_name"`
}

// REST is the REST API, each call with the token read then.
type REST interface {
	Runners(ctx context.Context, repo string) ([]RESTRunner, error)
	DeleteRunner(ctx context.Context, repo string, id int64) error
	// RunJobs: the run's latest attempt's jobs, the first 100 (one page: a run with more has the
	// rest left to the messages); ErrGone when GitHub no longer has the run.
	RunJobs(ctx context.Context, repo string, run int64) ([]RESTJob, error)
}

var ErrGone = errors.New("gone")

// ErrBusy: GitHub refuses to delete a runner it says runs a job (422).
var ErrBusy = errors.New("busy: GitHub says it runs a job")

// Usage: the REST calls made, by kind and status (`runners 304`), since the last Take. A 304 (an
// unchanged answer to a conditional GET) costs no rate limit.
type Usage interface {
	TakeUsage() map[string]int
}

type cached struct {
	etag string
	body []byte
}

type liveREST struct {
	cache    *cacheStats
	base     string
	tokenDir string
	http     *http.Client
	mu       *sync.Mutex
	etags    map[string]cached
	usage    map[string]int
}

type cacheStats struct{ hits, reads int }

func NewLiveREST(tokenDir string) REST {
	return liveREST{base: "https://api.github.com", tokenDir: tokenDir,
		http: &http.Client{Timeout: 30 * time.Second}, mu: &sync.Mutex{},
		cache: &cacheStats{}, etags: map[string]cached{}, usage: map[string]int{}}
}

// etagEntries: how many GET answers the ETag cache keeps (the runners' pages, a run's jobs each).
// When it is full an arbitrary entry goes (Go's map order: not the oldest): its next read is an
// unconditional 200, counted, nothing worse. 500 is far above what the reconcile reads (a page or
// two of runners a repository, the runs with jobs in the ledger).
const etagEntries = 500

func kind(path string) string {
	switch {
	case strings.Contains(path, "/jobs"):
		return "run-jobs"
	case strings.Contains(path, "/runners/"):
		return "runner"
	default:
		return "runners"
	}
}

func (r liveREST) TakeUsage() map[string]int {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := map[string]int{}
	for k, v := range r.usage {
		out[k] = v
		delete(r.usage, k)
	}
	return out
}

// call: one REST call; a GET asked with the ETag of its last answer, an unchanged one (304)
// served from the cache, free.
func (r liveREST) call(ctx context.Context, method, repo, suffix string, out any) error {
	if !validRepo(repo) {
		return errors.New("invalid repository")
	}
	path := "repos/" + repo + "/actions/" + suffix
	if suffix == collaborators {
		path = "repos/" + repo + "/" + suffix
	} else if suffix == "" {
		path = "repos/" + repo
	}
	token, err := ReadToken(tokenDir(r.tokenDir, repo), time.Now())
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, method, r.base+"/"+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token.Value)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	r.mu.Lock()
	known, isCached := r.etags[path]
	r.mu.Unlock()
	if method == http.MethodGet && isCached {
		req.Header.Set("If-None-Match", known.etag)
	}
	resp, err := r.http.Do(req)
	if err != nil {
		r.count(method, path, "error")
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	r.count(method, path, strconv.Itoa(resp.StatusCode))
	if resp.StatusCode == http.StatusNotModified && isCached {
		body = known.body
	} else if method == http.MethodGet && resp.StatusCode == http.StatusOK && resp.Header.Get("ETag") != "" {
		r.mu.Lock()
		if len(r.etags) >= etagEntries {
			for k := range r.etags {
				delete(r.etags, k)
				break
			}
		}
		r.etags[path] = cached{etag: resp.Header.Get("ETag"), body: body}
		r.mu.Unlock()
	}
	switch {
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone:
		return ErrGone
	case method == http.MethodDelete && resp.StatusCode == http.StatusUnprocessableEntity:
		return fmt.Errorf("%s %s: %w", method, path, ErrBusy)
	case resp.StatusCode >= 300 && resp.StatusCode != http.StatusNotModified:
		return fmt.Errorf("%s %s: %d", method, path, resp.StatusCode)
	case out != nil:
		return json.Unmarshal(body, out)
	}
	return nil
}

func (r liveREST) count(method, path, status string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	name := kind(path)
	if method == http.MethodGet && r.cache != nil {
		r.cache.reads++
		if status == "304" {
			r.cache.hits++
		}
	}
	if method == http.MethodDelete {
		name = "delete"
	}
	r.usage[name+" "+status]++
}

func (r liveREST) Runners(ctx context.Context, repo string) ([]RESTRunner, error) {
	var runners []RESTRunner
	for page := 1; ; page++ {
		var answer struct {
			Runners []RESTRunner `json:"runners"`
		}
		path := fmt.Sprintf("runners?per_page=100&page=%d", page)
		if err := r.call(ctx, http.MethodGet, repo, path, &answer); err != nil {
			return nil, err
		}
		runners = append(runners, answer.Runners...)
		if len(answer.Runners) < 100 {
			return runners, nil
		}
	}
}

func (r liveREST) DeleteRunner(ctx context.Context, repo string, id int64) error {
	return r.call(ctx, http.MethodDelete, repo, fmt.Sprintf("runners/%d", id), nil)
}

func (r liveREST) RunJobs(ctx context.Context, repo string, run int64) ([]RESTJob, error) {
	var answer struct {
		Jobs []RESTJob `json:"jobs"`
	}
	path := fmt.Sprintf("runs/%d/jobs?filter=latest&per_page=100", run)
	if err := r.call(ctx, http.MethodGet, repo, path, &answer); err != nil {
		return nil, err
	}
	return answer.Jobs, nil
}
