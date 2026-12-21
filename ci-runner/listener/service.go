package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
)

// Service is the listener (ci-runner.md § The listener): one process, a message session on every
// scale set (`<repo>-<class>`), one ledger of their jobs and its runners, and the allocator, which
// answers the listener's slots from the spool with the sets' runner configs.
type Service struct {
	Authorize                 func(context.Context, Trust, string, []int64) error
	CancelRun                 func(context.Context, string, int64) error
	pressure                  pressure
	criticalSince, lastSample time.Time
	Paths                     Paths
	Log                       *slog.Logger
	Now                       func() time.Time
	// NewSets builds a repository's scale-set client with a token (live: NewLiveSets).
	NewSets func(repo, token string) (Sets, error)
	REST    REST
	// The session owner GitHub shows (the host).
	Owner string
	// The pace: the allocator's pass, the REST reconcile, a 409's next try, the reconcile's overall
	// limit, a left-out repository's next try (zero: 1 s, 1 min, 15 s, 45 s, 1 min).
	Tick, ReconcileEvery, ConflictRetry, ReconcileLimit, RepoRetry time.Duration

	mu          sync.Mutex
	config      Config
	ledger      *Ledger
	spool       Spool
	privateSlot int
	sets        []SetRef
	setIDs      map[string]int
	clients     map[string]Sets
	// The sets' ids, kept across generations (a token rebuild ensures nothing) while the
	// repositories, the tag and the runner group stay those of ensuredFor.
	ensured    map[string]int
	ensuredFor string
	// The repositories left out (their client or a set of theirs failed), with why: no sessions,
	// no runners, not in queue.json's `repos`; tried again every RepoRetry.
	skipped map[string]string
	// Authorization failures delay the affected sets, never the slot: no runner
	// was requested from GitHub.
	authRetry map[SetRef]time.Time
	lastMint  map[int]time.Time
	minting   map[int]bool
	said      map[string]string
	queue     []byte
	queueAt   time.Time
	// When a message last named each run (repository and run; job empty): the reconcile reads a
	// run's jobs only once it has been quiet (CI_LISTENER_QUIET).
	heard map[JobKey]time.Time
	// When the reconcile last read each run's jobs: at least every recheckEvery, quiet or not.
	read map[JobKey]time.Time
	// The REST calls since usageSince, by kind and status (api.json).
	usage      map[string]int
	usageSince time.Time
	gens       int
	// The gate reserve's week-1 measure, since usageSince (said hourly beside the REST calls).
	reserve  reserveStats
	lastPass time.Time
}

// reserveStats: how long the passes looked, and of that how long normal sat at its cap while no
// gate waited (the reserve idle), and how long a normal job waited for the reserve alone then
// (the reserve's cost: that job could have run).
type reserveStats struct {
	Measured, AtCapNoGate, HeldNoGate time.Duration
}

// add: one pass's sample over the time since the last pass (a pass held up longer than 10 s, or
// the first, counts nothing).
func (r *reserveStats) add(sample ReserveSample, elapsed time.Duration) {
	if elapsed <= 0 || elapsed > 10*time.Second {
		return
	}
	r.Measured += elapsed
	if sample.AtCap && !sample.GateWaits {
		r.AtCapNoGate += elapsed
		if sample.Held {
			r.HeldNoGate += elapsed
		}
	}
}

// share: part of the measured time, 0 to 1 (0 when nothing was measured).
func (r reserveStats) share(part time.Duration) float64 {
	if r.Measured <= 0 {
		return 0
	}
	return float64(part) / float64(r.Measured)
}

// Paths: where the listener reads and writes.
type Paths struct {
	Config   string // config.env
	Spool    string // the requests/ and jit/ spool
	Runtime  string // state.json, queue.json (the operator's, out of ci's reach)
	TokenDir string // the App's installation token (root's token service)
}

// How long a fresh runner or job is left alone by the REST reconcile, how long a slot waits
// between two configs, how long a call to GitHub may take.
const (
	// A run's jobs are read at least this often, however busy its messages: a run that keeps
	// talking (one job a minute) is never quiet, and its missed messages would never be found.
	recheckEvery = 10 * time.Minute
	settle       = 2 * time.Minute
	mintInterval = 15 * time.Second
	callTimeout  = 30 * time.Second
)

func (s *Service) statePath() string { return filepath.Join(s.Paths.Runtime, "state.json") }
func (s *Service) queuePath() string { return filepath.Join(s.Paths.Runtime, "queue.json") }

// sayOnce logs a condition once while it stands under the name; an empty text clears it.
func (s *Service) sayOnce(name, text string, attrs ...any) {
	if s.said == nil {
		s.said = map[string]string{}
	}
	if s.said[name] == text {
		return
	}
	s.said[name] = text
	if text != "" {
		s.Log.Warn(text, attrs...)
	}
}

// Init reads the config and the state; an error when the config is not one.
func (s *Service) Init() error {
	config, err := LoadConfig(s.Paths.Config)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(s.Paths.Runtime, 0o700); err != nil {
		return err
	}
	ledger, err := LoadLedger(s.statePath())
	if err != nil {
		if config.Slice != "" {
			return fmt.Errorf("cannot recover CI reservations: %w", err)
		}
		s.Log.Warn("state.json does not parse: starting empty", "err", err)
	}
	ledger.StampLost(s.Now())
	s.config, s.ledger = config, ledger
	s.spool = Spool{Requests: filepath.Join(s.Paths.Spool, "requests"),
		Answers: filepath.Join(s.Paths.Spool, "jit")}
	s.lastMint, s.minting = map[int]time.Time{}, map[int]bool{}
	if s.Tick == 0 {
		s.Tick = time.Second
	}
	if s.ReconcileEvery == 0 {
		s.ReconcileEvery = time.Minute
	}
	if s.ConflictRetry == 0 {
		s.ConflictRetry = 15 * time.Second
	}
	if s.ReconcileLimit == 0 {
		s.ReconcileLimit = 45 * time.Second
	}
	if s.RepoRetry == 0 {
		s.RepoRetry = time.Minute
	}
	s.ensured, s.skipped = map[string]int{}, map[string]string{}
	s.heard, s.read, s.usage, s.usageSince = map[JobKey]time.Time{}, map[JobKey]time.Time{},
		map[string]int{}, s.Now()
	return nil
}

// Run serves until ctx ends: one generation for the installation snapshots, one allocator.
func (s *Service) Run(ctx context.Context) error {
	s.Log.Info("listening", "repos", s.config.Repos, "slots", s.config.ListenerSlots,
		"budgets", fmt.Sprintf("heavy %d, light %d, tail %d", s.config.Heavy, s.config.Light, s.config.Tail))
	for ctx.Err() == nil {
		if err := s.generation(ctx); err != nil {
			s.Log.Error("generation ended", "err", err)
			sleep(ctx, 2*s.ConflictRetry)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saveLocked()
}

func sleep(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}

// ensureKey: what the sets' ids depend on (their names, the runner group).
func ensureKey(c Config) string {
	return fmt.Sprintf("%s|%s|%d", strings.Join(c.Repos, " "), c.SetTag, c.RunnerGroup)
}

// prepare: a repository's client with the token and its sets' ids, ensured (found or created) only
// when not known from an earlier generation. An error leaves the repository out.
func (s *Service) prepare(ctx context.Context, config Config, repo, token string) (Sets, map[string]int, error) {
	sets, err := s.NewSets(repo, token)
	if err != nil {
		return nil, nil, fmt.Errorf("client: %w", err)
	}
	ids := map[string]int{}
	for _, set := range config.Sets() {
		if set.Repo != repo {
			continue
		}
		s.mu.Lock()
		id, known := s.ensured[set.Name]
		s.mu.Unlock()
		if !known {
			call, cancel := context.WithTimeout(ctx, callTimeout)
			id, err = sets.Ensure(call, set.Name, config.RunnerGroup)
			cancel()
			if err != nil {
				return nil, nil, fmt.Errorf("scale set %s: %w", set.Name, err)
			}
			s.mu.Lock()
			s.ensured[set.Name] = id
			s.mu.Unlock()
		}
		ids[set.Name] = id
	}
	return sets, ids, nil
}

// skippedLocked: the repositories left out, sorted.
func (s *Service) skippedLocked() []string {
	repos := make([]string, 0, len(s.skipped))
	for repo := range s.skipped {
		repos = append(repos, repo)
	}
	slices.Sort(repos)
	return repos
}

// servedLocked: the repositories whose sets are ready or not tried yet, in the config's order
// (queue.json's `repos`: merge-queue reads their runs here, and a left-out one's stalls are not
// the listener's).
func (s *Service) servedLocked() []string {
	served := []string{}
	for _, repo := range s.config.Repos {
		if _, out := s.skipped[repo]; !out {
			served = append(served, repo)
		}
	}
	return served
}

// generation: the installations' clients and sessions, until a token rotates, the sets change or ctx
// ends; every session closed before it returns. Each repository on its own: one whose client or
// sets fail is left out (said once) and tried again every RepoRetry, the others served meanwhile.
func (s *Service) generation(parent context.Context) error {
	s.mu.Lock()
	config := s.config
	if key := ensureKey(config); key != s.ensuredFor {
		s.ensured, s.ensuredFor = map[string]int{}, key
	}
	for repo := range s.skipped {
		if !slices.Contains(config.Repos, repo) {
			delete(s.skipped, repo)
		}
	}
	s.sets, s.setIDs, s.clients = nil, map[string]int{}, map[string]Sets{}
	s.authRetry = map[SetRef]time.Time{}
	s.mu.Unlock()
	tokens := installations(s.Paths.TokenDir, config.Repos, s.Now())
	ctx, cancel := context.WithCancel(parent)
	var listeners, retries sync.WaitGroup
	defer func() {
		cancel()
		retries.Wait()
		listeners.Wait()
		s.mu.Lock()
		s.clients = nil
		s.mu.Unlock()
	}()

	// join: the repositories' sets made ready and listened on, each failure leaving its own out.
	join := func(repos []string) (joined int) {
		for _, repo := range repos {
			if ctx.Err() != nil {
				return joined
			}
			token := tokens[tokenDir(s.Paths.TokenDir, repo)]
			if token.Value == "" {
				s.mu.Lock()
				s.skipped[repo] = "no usable App installation token"
				s.sayOnce("sets "+repo, "waiting for installation token", "repo", repo)
				s.mu.Unlock()
				continue
			}
			sets, ids, err := s.prepare(ctx, config, repo, token.Value)
			s.mu.Lock()
			if err != nil {
				s.skipped[repo] = err.Error()
				s.sayOnce("sets "+repo, "a repository's scale sets are not ready: left out, tried again "+
					"every "+s.RepoRetry.String(), "repo", repo, "err", err)
				s.mu.Unlock()
				continue
			}
			delete(s.skipped, repo)
			s.sayOnce("sets "+repo, "")
			s.clients[repo] = sets
			for name, id := range ids {
				s.setIDs[name] = id
			}
			s.sets = nil
			for _, set := range config.Sets() {
				if _, ready := s.clients[set.Repo]; ready {
					s.sets = append(s.sets, set)
				}
			}
			s.mu.Unlock()
			joined++
			for _, set := range config.Sets() {
				if set.Repo != repo {
					continue
				}
				listeners.Add(1)
				go func() {
					defer listeners.Done()
					s.listen(ctx, set, ids[set.Name], sets, config.MaxAssigned, config.RunnerGroup)
				}()
			}
		}
		return joined
	}
	ready := func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.Log.Info("scale sets ready", "sets", len(s.setIDs), "skipped", strings.Join(s.skippedLocked(), ","))
	}
	join(config.Repos)
	ready()

	s.mu.Lock()
	s.gens++
	s.mu.Unlock()
	// The reconcile: once before the first pass (an earlier listener's runners deleted before any
	// is minted), then in a goroutine of its own, one at a time, each within ReconcileLimit, so a
	// slow GitHub never holds the allocator.
	first, cancelFirst := context.WithTimeout(ctx, s.ReconcileLimit)
	s.reconcile(first)
	cancelFirst()
	lastReconcile, lastRetry := s.Now(), s.Now()
	busy, retrying := make(chan struct{}, 1), make(chan struct{}, 1)
	var reconciles sync.WaitGroup
	defer reconciles.Wait()
	ticker := time.NewTicker(s.Tick)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
		if reason := s.reload(config, tokens); reason != "" {
			s.Log.Info("rebuilding the clients and sessions", "why", reason)
			return nil
		}
		s.tick(ctx)
		// The repositories left out, tried again every RepoRetry, one try at a time, beside the
		// passes (a slow GitHub never holds the allocator, nor ends the generation).
		s.mu.Lock()
		left := s.skippedLocked()
		s.mu.Unlock()
		if len(left) > 0 && s.Now().Sub(lastRetry) >= s.RepoRetry {
			select {
			case retrying <- struct{}{}:
				lastRetry = s.Now()
				retries.Add(1)
				go func() {
					defer retries.Done()
					defer func() { <-retrying }()
					if join(left) > 0 {
						ready()
					}
				}()
			default:
			}
		}
		if s.Now().Sub(lastReconcile) < s.ReconcileEvery {
			continue
		}
		select {
		case busy <- struct{}{}:
		default:
			continue // the last one still runs
		}
		lastReconcile = s.Now()
		reconciles.Add(1)
		go func() {
			defer reconciles.Done()
			defer func() { <-busy }()
			limited, cancel := context.WithTimeout(ctx, s.ReconcileLimit)
			defer cancel()
			s.reconcile(limited)
			if limited.Err() == context.DeadlineExceeded {
				s.Log.Warn("the reconcile ran out of its time limit: the rest next time", "limit", s.ReconcileLimit)
			}
		}()
	}
}

// reload reads config.env and the token again: why the generation must end ("" when it holds).
// A config that does not parse keeps the last one (said once).
func (s *Service) reload(was Config, tokens map[string]Token) string {
	config, err := LoadConfig(s.Paths.Config)
	s.mu.Lock()
	if err != nil {
		s.sayOnce("config", "config.env refused: keeping the last one", "err", err)
		config = s.config
	} else {
		s.sayOnce("config", "")
		s.config = config
	}
	s.mu.Unlock()
	if !slices.Equal(config.Repos, was.Repos) || config.SetTag != was.SetTag ||
		config.MaxAssigned != was.MaxAssigned || config.RunnerGroup != was.RunnerGroup {
		return "the sets changed"
	}
	// A newer token, and the one in use has less than the margin left: built again with it. A
	// newer token alone is not enough (root renews it every 20 minutes; the one in use still has
	// most of its hour): the sessions stay.
	now := s.Now()
	for dir, token := range tokens {
		left := time.Unix(token.Expires, 0).Sub(now)
		if left >= config.TokenMargin {
			continue
		}
		fresh, err := ReadToken(dir, now)
		if err == nil && fresh.Expires > token.Expires {
			return "installation token available: " + dir
		}
		if token.Value != "" && left <= 5*time.Minute {
			return "installation token no longer usable: " + dir
		}
	}
	return ""
}

// listen keeps a session on the set: a 409 (a killed listener's session lingers about two
// minutes) is tried again every 15 s, any other failure after 5 s, said once until a session opens
// again. A 404 (ErrSetGone: the set deleted while its id was kept) drops that set's id and ensures
// that set alone (found or created again), its next session on the new id.
func (s *Service) listen(ctx context.Context, set SetRef, id int, sets Sets, maxAssigned, group int) {
	for attempt := 1; ctx.Err() == nil; attempt++ {
		err := sets.Listen(ctx, id, s.Owner, maxAssigned, &setScaler{s: s, set: set})
		if ctx.Err() != nil {
			return
		}
		if errors.Is(err, ErrConflict) {
			s.Log.Warn("session conflict (409): the set still has an earlier session; trying again",
				"set", set.Name, "attempt", attempt, "in", s.ConflictRetry)
			sleep(ctx, s.ConflictRetry)
			continue
		}
		if errors.Is(err, ErrSetGone) {
			s.mu.Lock()
			delete(s.ensured, set.Name)
			s.mu.Unlock()
			call, cancel := context.WithTimeout(ctx, callTimeout)
			again, ensureErr := sets.Ensure(call, set.Name, group)
			cancel()
			switch {
			case ensureErr != nil:
				err = fmt.Errorf("%w; ensuring it again: %w", err, ensureErr)
			case again == id:
				s.mu.Lock()
				s.ensured[set.Name] = again
				s.mu.Unlock()
				err = fmt.Errorf("%w; ensured again: GitHub still names it %d", err, id)
			default:
				s.mu.Lock()
				s.ensured[set.Name] = again
				if s.setIDs != nil {
					s.setIDs[set.Name] = again
				}
				s.mu.Unlock()
				s.Log.Warn("the set's id was gone (404): ensured again", "set", set.Name, "was", id, "id", again)
				id = again
			}
		}
		s.mu.Lock()
		s.sayOnce("session "+set.Name, "session ended: opening a new one every "+(s.ConflictRetry/3).String()+
			" (said once until one opens)", "set", set.Name, "err", err)
		s.mu.Unlock()
		sleep(ctx, s.ConflictRetry/3)
	}
}

// setScaler: a set's messages into the ledger, saved before the message is acknowledged.
type setScaler struct {
	s   *Service
	set SetRef
}

func (sc *setScaler) Scale(_ context.Context, m *scaleset.RunnerScaleSetMessage) error {
	if m == nil {
		return nil
	}
	s := sc.s
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.Now()
	if m.MessageID == listener.InitialMessageID {
		s.Log.Info("session open", "set", sc.set.Name)
		s.sayOnce("session "+sc.set.Name, "")
	}
	hear := func(run int64) { s.heard[JobKey{Repo: sc.set.Repo, Run: run}] = now }
	for _, c := range m.JobCompletedMessages {
		hear(c.WorkflowRunID)
	}
	for _, a := range m.JobAssignedMessages {
		hear(a.WorkflowRunID)
	}
	for _, st := range m.JobStartedMessages {
		hear(st.WorkflowRunID)
	}
	// A message's job events come split by kind, their order lost: cancelled assignments first
	// (GitHub assigns again at once), then assignments, starts and ends.
	for _, c := range m.JobCompletedMessages {
		if c.RunnerName == "" {
			s.ledger.Completed(sc.set, c.WorkflowRunID, c.JobDisplayName, "", now)
			s.Log.Info("assignment cancelled", "set", sc.set.Name, "run", c.WorkflowRunID,
				"job", c.JobDisplayName, "result", c.Result)
		}
	}
	for _, a := range m.JobAssignedMessages {
		if !s.ledger.Assigned(sc.set, a.WorkflowRunID, a.JobDisplayName, now) {
			s.Log.Warn("assigned a job whose run and display name a running job has: two jobs of one "+
				"run share a display name (the ledger keys jobs by it); the running one kept",
				"set", sc.set.Name, "run", a.WorkflowRunID, "job", a.JobDisplayName)
			continue
		}
		s.Log.Info("assigned", "set", sc.set.Name, "run", a.WorkflowRunID, "job", a.JobDisplayName)
	}
	for _, st := range m.JobStartedMessages {
		if dropped(st.JobDisplayName) {
			s.Log.Warn("proof build: JobStarted dropped (a missed message)", "job", st.JobDisplayName)
			continue
		}
		s.ledger.Started(sc.set, st.WorkflowRunID, st.JobDisplayName, st.RunnerName, now)
		s.Log.Info("started", "set", sc.set.Name, "run", st.WorkflowRunID, "job", st.JobDisplayName,
			"runner", st.RunnerName)
	}
	for _, c := range m.JobCompletedMessages {
		if c.RunnerName != "" {
			s.ledger.record(JobKey{Repo: sc.set.Repo, Run: c.WorkflowRunID, Job: c.JobDisplayName}, c.Result, now)
			s.ledger.Completed(sc.set, c.WorkflowRunID, c.JobDisplayName, c.RunnerName, now)
			s.Log.Info("completed", "set", sc.set.Name, "run", c.WorkflowRunID,
				"job", c.JobDisplayName, "runner", c.RunnerName, "result", c.Result)
		}
	}
	if len(m.JobAvailableMessages) > 0 {
		s.sayOnce("available", "JobAvailable messages: not expected on github.com, ignored")
	}
	if st := m.Statistics; st != nil {
		s.ledger.Statistics(sc.set, st.TotalAssignedJobs-st.TotalRunningJobs,
			m.MessageID == listener.InitialMessageID, now)
	}
	return s.saveLocked()
}

// saveLocked writes state.json; a failure is said once while it lasts (the ledger stays in memory,
// and a restart then resumes an older one).
func (s *Service) saveLocked() error {
	if s.ledger == nil {
		return nil
	}
	err := s.ledger.Save(s.statePath())
	if err != nil {
		s.sayOnce("save", "writing state.json failed", "err", err)
	} else {
		s.sayOnce("save", "")
	}
	return err
}

// tick: one pass of the allocator. The spool tidied; requeued jobs past their grace dropped; a
// runner whose slot asks again (its slot exited) or that took no job within the start timeout
// deleted and forgotten; then each free slot (asking, no runner of its own, none minted for it
// within 15 s) answered as the plan says; queue.json written.
func (s *Service) tick(ctx context.Context) {
	s.mu.Lock()
	now := s.Now()
	config := s.config
	if config.Adaptive {
		s.pressure = samplePressure(config.Slice)
		config = s.pressure.limit(config)
	} else {
		s.pressure = pressure{}
	}
	s.spool.Tidy(config.ListenerSlots, now)
	for _, key := range s.ledger.Sweep(now) {
		s.Log.Info("assignment not made again: dropped", "job", key.String())
	}
	waiting := s.spool.Waiting(config.ActiveSlots())
	s.guard(now)
	var retire, lost []*Runner
	for _, r := range s.ledger.runnersSorted() {
		if r.Slot == 0 {
			continue
		}
		if nonce, ok := waiting[r.Slot]; ok && nonce != r.Nonce {
			// Its process is gone, but GitHub may still hold a job on it (a runner that exited
			// at its job's start, its cancel racing the acquisition, leaves the job running on
			// GitHub for about 5 minutes): lost, not dropped, until the delete says which.
			lost = append(lost, r)
			s.Log.Info("its slot asks again: runner gone", "runner", r.Name, "slot", r.Slot,
				"ran", jobName(r.Job))
		} else if ok && r.Job == nil && !s.spool.Answered(r.Slot, nonce) {
			// Still asking with the nonce the runner was minted for, and no answer carries it: the
			// answer was never written (a crash between the ledger and the answer) or expired unread.
			// The config is not kept: the runner goes, and the slot is free at once.
			retire = append(retire, r)
			s.Log.Warn("its slot never got the runner's config: runner deleted", "runner", r.Name,
				"slot", r.Slot)
		} else if r.Job == nil && (!r.Busy || proofNoRESTTruth) && now.Sub(r.Minted) > config.StartTimeout {
			retire = append(retire, r)
			s.Log.Warn("runner took no job in time: replaced", "runner", r.Name, "slot", r.Slot,
				"after", config.StartTimeout)
		}
	}
	for _, r := range retire {
		s.ledger.DropRunner(r.Name)
	}
	for _, r := range lost {
		s.ledger.Lose(r.Name, now)
	}
	// A lost runner still checking a start timeout on (its delete and the reconcile never said which
	// job GitHub holds on it: its runners cannot be read, say): busy with no job known, covering
	// nothing, so the waiting job it covered gets a runner.
	for _, name := range s.ledger.CheckedOut(now, config.StartTimeout) {
		s.Log.Warn("lost runner still unsettled after the start timeout: no longer covering a waiting "+
			"job (busy, its job unknown)", "runner", name, "after", config.StartTimeout)
	}
	var free []int
	for _, slot := range sortedKeys(waiting) {
		if s.minting[slot] || now.Sub(s.lastMint[slot]) < mintInterval || s.ledger.RunnerOnSlot(slot) != nil || s.ledger.Local[slot] != nil {
			continue
		}
		free = append(free, slot)
	}
	var mints []Mint
	if config.Slice != "" {
		config.residentMiB = s.pressure.ResidentMiB
		if now.UnixMilli() < s.ledger.NextStart {
			free = nil
		}
		free = free[:min(len(free), 1)]
	}
	if s.clients != nil {
		var demand []Demand
		// Keep all sets visible in queue.json. Only scheduling skips the failed sets.
		var eligible []SetRef
		for _, set := range s.sets {
			if now.Before(s.authRetry[set]) {
				continue
			}
			delete(s.authRetry, set)
			eligible = append(eligible, set)
		}
		preview, _ := Plan(s.ledger, config, eligible, free, now)
		s.privateCapacity(config, free, waiting, preview)
		if config.Slice != "" && now.UnixMilli() < s.ledger.NextStart {
			free = nil
		}
		config, free = s.budget(config, free)
		mints, demand = Plan(s.ledger, config, eligible, free, now)
		normal := s.ledger.Used()[Normal]
		for _, m := range mints {
			if m.Set.Class == Normal {
				normal++
			}
		}
		// Only eligible demand competes for the reserve.
		if !s.lastPass.IsZero() {
			s.reserve.add(SampleReserve(config, demand, normal), now.Sub(s.lastPass))
		}
		s.lastPass = now
	}
	for _, m := range mints {
		s.minting[m.Slot] = true
	}
	s.saveLocked()
	s.mu.Unlock()

	for _, r := range retire {
		s.deleteRunner(ctx, r.Repo, r.ID, r.Name)
	}
	// Serially, before this pass's mints: the plan above counted each lost runner (checking) as
	// covering its set's oldest waiting job, so nothing is minted for the job it may hold, whatever
	// the delete answers; a slow GitHub delays these mints (at most callTimeout a call), not
	// their order.
	for _, r := range lost {
		s.settleLost(ctx, r.Name, r.Repo, r.ID, r.Set)
	}
	for _, m := range mints {
		s.mint(ctx, m, waiting[m.Slot], config.Prefix)
	}
	s.writeQueue()
}

func jobName(key *JobKey) string {
	if key == nil {
		return "no job"
	}
	return key.String()
}

func sortedKeys(m map[int]string) []int {
	keys := make([]int, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// A repository decision covers sibling sets too. A workflow decision names one
// run, and means the repository check passed.
func (s *Service) recordDecision(set SetRef, policy Trust, runs []int64, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !policy.equal(s.config.Trust) || !slices.Equal(runs, waitingRuns(s.ledger, set.Name)) {
		return
	}
	var denial *trustDenial
	if err != nil && !errors.As(err, &denial) {
		return
	}
	for _, job := range s.ledger.Jobs {
		if job.Repo != set.Repo || job.Running || job.Requeued != nil {
			continue
		}
		switch {
		case denial != nil && denial.run == 0:
			job.Denied = "repository"
		case job.Set == set.Name && denial != nil && job.Run == denial.run:
			job.Denied = "workflow"
		case job.Denied == "repository" || (job.Set == set.Name && denial == nil):
			job.Denied = ""
		}
	}
}

// mint: a runner of the set for the slot (its JIT config), recorded, then answered.
func (s *Service) mint(ctx context.Context, m Mint, nonce, prefix string) {
	s.mu.Lock()
	// An earlier slot in this pass may have paused the set or its repository.
	_, failed := s.authRetry[m.Set]
	sets, id := s.clients[m.Set.Repo], s.setIDs[m.Set.Name]
	policy := s.config.Trust
	runs := waitingRuns(s.ledger, m.Set.Name)
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.minting, m.Slot)
		s.mu.Unlock()
	}()
	if sets == nil || failed {
		return
	}
	if s.Authorize != nil {
		check, done := context.WithTimeout(ctx, callTimeout)
		err := s.Authorize(check, policy, m.Set.Repo, runs)
		done()
		if err != nil {
			// A repository denial or an API timeout could repeat for each class,
			// blocking the whole pass. A rejected workflow affects only its own set.
			var denial *trustDenial
			repoWide := errors.Is(err, context.DeadlineExceeded) ||
				(errors.As(err, &denial) && denial.run == 0)
			s.mu.Lock()
			retry := s.Now().Add(mintInterval)
			for _, set := range s.sets {
				if set == m.Set || (repoWide && set.Repo == m.Set.Repo) {
					s.authRetry[set] = retry
				}
			}
			s.mu.Unlock()
			s.Log.Warn("runner denied", "repo", m.Set.Repo, "runs", runs, "err", err)
			if !repoWide && denial != nil && slices.Contains(runs, denial.run) && !s.cancelDenied(ctx, m.Set, policy, denial) {
				// The initial workflow decision passed repository access. The
				// queue reads a run's denials across all classes. Clear stale
				// markers without granting admission or changing demand.
				s.mu.Lock()
				for _, job := range s.ledger.Jobs {
					if job.Repo == m.Set.Repo && (job.Denied == "repository" || job.Run == denial.run) {
						job.Denied = ""
					}
				}
				s.mu.Unlock()
				return
			}
			s.recordDecision(m.Set, policy, runs, err)
			return
		}
		s.recordDecision(m.Set, policy, runs, nil)
	}
	s.mu.Lock()
	now := s.Now()
	s.lastMint[m.Slot] = now
	s.mu.Unlock()
	name := fmt.Sprintf("%s-%d-%d", prefix, m.Slot, now.Unix())
	call, cancel := context.WithTimeout(ctx, callTimeout)
	config, runnerID, err := sets.JIT(call, id, name)
	cancel()
	if err != nil {
		s.Log.Error("JIT config failed", "slot", m.Slot, "set", m.Set.Name, "err", err)
		return
	}
	s.mu.Lock()
	r := &Runner{Name: name, ID: runnerID, Repo: m.Set.Repo, Set: m.Set.Name, Class: m.Set.Class,
		Slot: m.Slot, Nonce: nonce, Minted: now}
	s.ledger.Runners[name] = r
	if s.config.Slice != "" {
		// Persist before publishing. Even a crash before unlinking the request
		// must leave the entire local reservation intact.
		p := samplePressure(s.config.Slice)
		if p.paused() || p.ResidentMiB+cost(m.Set.Class, len(s.config.HeavyJobs) > 0) > s.config.MemoryMiB ||
			readNonce(filepath.Join(s.spool.Requests, fmt.Sprintf("slot-%d", m.Slot))) != nonce {
			err = fmt.Errorf("pressure changed during registration")
		} else {
			s.ledger.Local[m.Slot] = &reservation{Name: name, Nonce: nonce, Class: r.Class, Since: s.Now().Unix(), Expensive: r.Class == Light && len(s.config.HeavyJobs) > 0}
			s.ledger.NextStart = s.Now().Add(startSpacing).UnixMilli()
		}
	}
	if err == nil {
		err = s.saveLocked()
	}
	if err == nil && s.Authorize != nil && (!s.config.Enabled || !policy.equal(s.config.Trust) ||
		!slices.Equal(runs, waitingRuns(s.ledger, m.Set.Name))) {
		err = fmt.Errorf("demand or trust changed while registering runner")
	}
	if err == nil {
		if s.Authorize == nil {
			runs = nil
		}
		err = s.spool.Answer(m.Slot, nonce, config, m.Set.Repo, runs...)
	}
	if err != nil {
		s.ledger.DropRunner(name)
		delete(s.ledger.Local, m.Slot)
		s.saveLocked()
	}
	s.mu.Unlock()
	if err != nil {
		s.Log.Error("answering the slot failed", "slot", m.Slot, "err", err)
		s.deleteRunner(ctx, m.Set.Repo, runnerID, name)
		return
	}
	s.Log.Info("runner config", "slot", m.Slot, "runner", name, "id", runnerID, "set", m.Set.Name)
}

// deleteRunner deletes a runner on GitHub (gone already is fine; a busy one GitHub refuses).
func (s *Service) deleteRunner(ctx context.Context, repo string, id int64, name string) {
	if id == 0 {
		return
	}
	call, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	if err := s.REST.DeleteRunner(call, repo, id); err != nil && !errors.Is(err, ErrGone) {
		s.Log.Warn("deleting a runner failed", "runner", name, "id", id, "err", err)
		return
	}
	s.Log.Info("runner deleted", "runner", name, "id", id)
}

// settleLost: a lost runner (its slot asked again) deleted on GitHub. Deleted, or gone already:
// dropped, its job (if it took one) left to GitHub's messages and the reconcile as before. Busy
// (422: GitHub holds a job on it): its job known (a JobStarted named it, or the REST answer of its
// set's waiting runs names it): lost and busy, that job running (runner lost) until GitHub ends
// it; not found: kept checking, still covering its set's oldest waiting job (the reconcile reads
// which). Any other failure: kept checking (the reconcile settles it).
func (s *Service) settleLost(ctx context.Context, name, repo string, id int64, set string) {
	call, cancel := context.WithTimeout(ctx, callTimeout)
	err := s.REST.DeleteRunner(call, repo, id)
	cancel()
	switch {
	case err == nil || errors.Is(err, ErrGone):
		s.mu.Lock()
		s.ledger.DropRunner(name)
		s.saveLocked()
		s.mu.Unlock()
		s.Log.Info("runner deleted", "runner", name, "id", id)
		return
	case !errors.Is(err, ErrBusy):
		s.Log.Warn("deleting a lost runner failed: kept until the reconcile", "runner", name, "err", err)
		return
	}
	s.mu.Lock()
	r, ok := s.ledger.Runners[name]
	if !ok {
		s.mu.Unlock()
		return
	}
	r.Busy = true
	known := r.Job != nil
	var runs []int64
	for _, job := range s.ledger.Waiting(set) {
		if !job.Placeholder && !slices.Contains(runs, job.Run) {
			runs = append(runs, job.Run)
		}
	}
	s.saveLocked()
	s.mu.Unlock()
	found := ""
	for _, run := range runs {
		if known {
			break
		}
		call, cancel := context.WithTimeout(ctx, callTimeout)
		jobs, err := s.REST.RunJobs(call, repo, run)
		cancel()
		if err != nil {
			continue
		}
		for _, job := range jobs {
			if job.RunnerName == name && job.Status == "in_progress" {
				s.mu.Lock()
				s.ledger.MarkRunning(JobKey{Repo: repo, Run: run, Job: job.Name}, name, s.Now())
				s.saveLocked()
				s.mu.Unlock()
				found = JobKey{Repo: repo, Run: run, Job: job.Name}.String()
			}
		}
	}
	s.mu.Lock()
	if known {
		found = jobName(r.Job)
	}
	if found != "" && s.ledger.Runners[name] == r {
		r.Lost = lostBusy
		s.saveLocked()
	}
	s.mu.Unlock()
	if found == "" {
		s.Log.Warn("runner lost while GitHub says it runs a job, which not known yet: kept checking, "+
			"covering its set's oldest waiting job", "runner", name)
		return
	}
	s.Log.Warn("runner lost while GitHub says it runs a job: the job stays running (runner lost) "+
		"until GitHub ends it", "runner", name, "job", found)
}

var runnerTime = regexp.MustCompile(`-([0-9]+)$`)

// reconcile: the ledger against GitHub's REST answers, for what the messages may have missed (a
// listener down, a message lost); GitHub's REST state is the truth both ways. Runners: one of the
// listener's GitHub no longer lists is forgotten; one it lists but the ledger lacks (an earlier
// listener's) is deleted when idle and counted when busy; GitHub's busy flag is kept (a busy runner
// never "took no job in time"). Jobs, of a run no message named for CI_LISTENER_QUIET: completed
// (or a run GitHub no longer has) is dropped; in progress on a runner is running (a JobStarted
// missed: no phantom waiting job); queued while the ledger has it running for longer than settle
// is waiting again. Fresh runners and jobs (settle) are left alone. Every GET is conditional (an
// unchanged answer is free); the calls are counted (api.json).
func (s *Service) reconcile(ctx context.Context) {
	s.mu.Lock()
	now := s.Now()
	prefix := s.config.Prefix
	quiet := s.config.Quiet
	// The served repositories' runners, and those of any repository the ledger still holds a runner
	// or a job of (one left out, or no longer configured: its leftovers still reconciled); never a
	// left-out one's otherwise (its calls would only fail).
	repos := s.servedLocked()
	held := func(repo string) {
		if repo != "" && !slices.Contains(repos, repo) {
			repos = append(repos, repo)
		}
	}
	for _, r := range s.ledger.runnersSorted() {
		held(r.Repo)
	}
	for _, job := range s.ledger.sorted() {
		held(job.Repo)
	}
	runs := map[JobKey]bool{}
	// A run never read counts from its first job's first sight.
	firstSeen := map[JobKey]time.Time{}
	for _, job := range s.ledger.Jobs {
		run := JobKey{Repo: job.Repo, Run: job.Run}
		if at, ok := firstSeen[run]; !ok || job.FirstSeen.Before(at) {
			firstSeen[run] = job.FirstSeen
		}
	}
	for _, job := range s.ledger.Jobs {
		run := JobKey{Repo: job.Repo, Run: job.Run}
		lastRead := s.read[run]
		if lastRead.IsZero() {
			lastRead = firstSeen[run]
		}
		if !job.Placeholder && now.Sub(job.FirstSeen) > settle &&
			(now.Sub(s.heard[run]) >= quiet || now.Sub(lastRead) >= recheckEvery) {
			runs[run] = true
		}
	}
	// The snapshot's time: a run a message names after it (a re-run, a job started while its jobs
	// were read) is not judged by the answer read before that message.
	snapshot := now
	s.mu.Unlock()
	say := func(name, text string, attrs ...any) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.sayOnce(name, text, attrs...)
	}

	type stale struct {
		repo string
		id   int64
		name string
	}
	var deletes []stale
	for _, repo := range repos {
		call, cancel := context.WithTimeout(ctx, callTimeout)
		listed, err := s.REST.Runners(call, repo)
		cancel()
		if err != nil {
			say("runners "+repo, "listing runners failed", "repo", repo, "err", err)
			continue
		}
		say("runners "+repo, "")
		s.mu.Lock()
		names := map[string]bool{}
		for _, r := range listed {
			names[r.Name] = true
			match := runnerTime.FindStringSubmatch(r.Name)
			if len(match) < 2 || len(r.Name) < len(prefix)+1 || r.Name[:len(prefix)+1] != prefix+"-" {
				continue
			}
			if known, ok := s.ledger.Runners[r.Name]; ok {
				known.Busy = r.Busy
				// A lost runner (its process gone): busy with its job known, GitHub's until it ends
				// it; busy, job unknown, still checking; idle, nothing holds it: deleted.
				switch {
				case known.Lost != "" && r.Busy && known.Job != nil:
					known.Lost = lostBusy
				case known.Lost != "" && r.Busy:
					// Busy with a job not known: still checking (the jobs' read below may name it).
				case known.Lost != "":
					deletes = append(deletes, stale{repo, r.ID, r.Name})
					s.ledger.DropRunner(r.Name)
				}
				continue
			}
			born, _ := strconv.ParseInt(match[1], 10, 64)
			if now.Sub(time.Unix(born, 0)) < settle {
				continue
			}
			if r.Busy {
				// Its job's class when a message named it, else none: it holds its slot, no budget.
				runner := &Runner{Name: r.Name, ID: r.ID, Repo: repo, Minted: time.Unix(born, 0), Busy: true,
					Job: &JobKey{Repo: repo, Job: "(a job the listener did not see start)"}}
				for _, job := range s.ledger.Jobs {
					if job.Runner == r.Name {
						runner.Set, runner.Class, runner.Job = job.Set, job.Class, &job.JobKey
					}
				}
				s.ledger.Runners[r.Name] = runner
				s.Log.Info("busy runner the ledger lacked: counted", "runner", r.Name, "job", jobName(runner.Job))
				continue
			}
			deletes = append(deletes, stale{repo, r.ID, r.Name})
		}
		for _, r := range s.ledger.runnersSorted() {
			if r.Repo == repo && !names[r.Name] && now.Sub(r.Minted) > settle {
				s.ledger.DropRunner(r.Name)
				s.Log.Info("runner no longer registered: forgotten", "runner", r.Name, "ran", jobName(r.Job))
			}
		}
		s.mu.Unlock()
	}
	for _, d := range deletes {
		if ctx.Err() != nil {
			break
		}
		s.Log.Info("stale runner (not the ledger's, idle)", "runner", d.name)
		s.deleteRunner(ctx, d.repo, d.id, d.name)
	}

	for run := range runs {
		if ctx.Err() != nil {
			break
		}
		call, cancel := context.WithTimeout(ctx, callTimeout)
		jobs, err := s.REST.RunJobs(call, run.Repo, run.Run)
		cancel()
		if err != nil && !errors.Is(err, ErrGone) {
			say(fmt.Sprintf("run %v", run), "reading a run's jobs failed", "run", run.Run, "err", err)
			continue
		}
		byName := map[string]RESTJob{}
		for _, job := range jobs {
			byName[job.Name] = job
		}
		s.mu.Lock()
		now := s.Now()
		s.read[run] = now
		if s.heard[run].After(snapshot) {
			s.Log.Info("a message about the run came during its read: its answer left for the next",
				"run", run.Run)
			s.mu.Unlock()
			continue
		}
		for _, job := range s.ledger.sorted() {
			if job.Repo != run.Repo || job.Run != run.Run || job.Placeholder || now.Sub(job.FirstSeen) <= settle {
				continue
			}
			rest, known := byName[job.Job]
			switch {
			case errors.Is(err, ErrGone) || (known && rest.Status == "completed"):
				s.ledger.DropJob(job.JobKey)
				if job.Runner != "" {
					s.ledger.DropRunner(job.Runner)
				}
				s.Log.Info("job ended (GitHub's REST answer): dropped", "job", job.String())
			case known && rest.Status == "in_progress" && rest.RunnerName != "" && !proofNoRESTTruth:
				if s.ledger.MarkRunning(job.JobKey, rest.RunnerName, now) {
					s.Log.Warn("job runs (GitHub's REST answer), no JobStarted said so: marked running",
						"job", job.String(), "runner", rest.RunnerName)
				}
			case known && rest.Status == "queued" && job.Running && job.StartedAt != nil &&
				now.Sub(*job.StartedAt) > settle:
				s.ledger.MarkWaiting(job.JobKey)
				s.Log.Warn("job queued again (GitHub's REST answer): waiting", "job", job.String())
			}
		}
		s.mu.Unlock()
	}
	s.mu.Lock()
	s.saveLocked()
	s.recordUsageLocked()
	s.mu.Unlock()
}

// recordUsageLocked adds the REST calls since the last reconcile to api.json (the calls of the
// current hour, by kind and status, and the client rebuilds), and says the hour's total once it
// is over.
func (s *Service) recordUsageLocked() {
	if u, ok := s.REST.(Usage); ok {
		for k, v := range u.TakeUsage() {
			s.usage[k] += v
		}
	}
	now := s.Now()
	total, counted := 0, 0
	for k, v := range s.usage {
		total += v
		if !strings.HasSuffix(k, " 304") {
			counted += v
		}
	}
	reserve := map[string]any{"measuredSeconds": int(s.reserve.Measured.Seconds()),
		"atCapNoGateShare": s.reserve.share(s.reserve.AtCapNoGate),
		"heldNoGateShare":  s.reserve.share(s.reserve.HeldNoGate)}
	data, _ := json.MarshalIndent(map[string]any{"since": s.usageSince.Unix(), "at": now.Unix(),
		"calls": s.usage, "total": total, "counted": counted, "rebuilds": s.gens,
		"gateReserve": reserve}, "", "  ")
	if err := writeWhole(filepath.Join(s.Paths.Runtime, "api.json"), append(data, '\n'), 0o644); err != nil {
		s.sayOnce("api", "writing api.json failed", "err", err)
	}
	if now.Sub(s.usageSince) >= time.Hour {
		s.Log.Info("GitHub REST calls in the last hour", "total", total, "counted", counted,
			"calls", fmt.Sprint(s.usage), "rebuilds", s.gens)
		s.Log.Info("the gate reserve in the last hour", "reserve", s.config.GateReserve,
			"normal_cap", s.config.NormalCap(), "measured", s.reserve.Measured.Round(time.Second),
			"at_cap_no_gate", fmt.Sprintf("%.1f%%", 100*s.reserve.share(s.reserve.AtCapNoGate)),
			"held_no_gate", fmt.Sprintf("%.1f%%", 100*s.reserve.share(s.reserve.HeldNoGate)))
		s.usage, s.usageSince, s.gens, s.reserve = map[string]int{}, now, 0, reserveStats{}
	}
}
