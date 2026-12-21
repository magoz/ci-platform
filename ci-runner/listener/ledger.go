package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// JobKey names a job across re-assignments: GitHub's `jobId` changes each time a job is assigned
// again (scaleset-spike.md § 1), its run and display name do not.
type JobKey struct {
	Repo string `json:"repo"`
	Run  int64  `json:"run"`
	Job  string `json:"job"`
}

func (k JobKey) String() string { return fmt.Sprintf("%s %d %s", k.Repo, k.Run, k.Job) }

// Job is a job GitHub assigned to one of the sets: waiting for a runner (assigned) or running on
// one. FirstSeen is the listener's own clock (GitHub's queueTime is always zero): the aging and
// the order within a class.
type Job struct {
	JobKey
	Denied    string    `json:"-"`
	Set       string    `json:"set"`
	Class     Class     `json:"class"`
	FirstSeen time.Time `json:"firstSeen"`
	Running   bool      `json:"running,omitempty"`
	Runner    string    `json:"runner,omitempty"`
	// When it was seen to start (a message, or the REST reconcile).
	StartedAt *time.Time `json:"startedAt,omitempty"`
	// Requeued: GitHub cancelled the assignment (no runner came for 5 minutes) and assigns it
	// again at once; a job not assigned again within requeueGrace was cancelled for good.
	Requeued *time.Time `json:"requeued,omitempty"`
	// Placeholder: a job the set's statistics count that no message named (one assigned while the
	// listener was down): demand all the same, its name unknown.
	Placeholder bool `json:"placeholder,omitempty"`
}

// Runner is a runner the listener had GitHub register (a scale set's JIT config) for a slot:
// starting until a job of its set starts on it, then running that job.
type Runner struct {
	Name   string    `json:"name"`
	ID     int64     `json:"id"`
	Repo   string    `json:"repo"`
	Set    string    `json:"set"`
	Class  Class     `json:"class"`
	Slot   int       `json:"slot"`
	Nonce  string    `json:"nonce"`
	Minted time.Time `json:"minted"`
	Job    *JobKey   `json:"job,omitempty"`
	// Busy: GitHub's runners listing said it runs a job (the reconcile): never "took no job in
	// time", whatever the messages said.
	Busy bool `json:"busy,omitempty"`
	// Lost: its slot asked again (its process is gone) while GitHub may still hold a job on it:
	// `checking` (which job, if any, not known: it covers its set's oldest waiting job, so nothing
	// is minted for the job it may have taken), `busy` (GitHub said it runs one and which: that job
	// stays running, runner lost, until GitHub ends it, about 5 minutes on). No slot (its slot is
	// free for other work), no budget.
	Lost string `json:"lost,omitempty"`
	// LostAt: when its slot asked again. A `checking` runner covers its set's oldest waiting job
	// only until CI_LISTENER_START_TIMEOUT after it (then `busy`, no job known: covering nothing),
	// so a repository whose runners cannot be read never holds a waiting job back for good.
	LostAt *time.Time `json:"lostAt,omitempty"`
}

const (
	lostChecking = "checking"
	lostBusy     = "busy"
)

// How long a job whose assignment GitHub cancelled is kept for its re-assignment (seen within a
// second, scaleset-spike.md § 4) before it counts as cancelled for good.
const requeueGrace = 3 * time.Minute

// Ledger is the listener's state: the sets' jobs and its runners. Kept on disk (state.json) so a
// restart, a kill -9 included, resumes it.
type Ledger struct {
	// A GitHub completion releases the remote runner. Only evidence from the slot
	// releases its local reservation, even across a listener restart.
	Local     map[int]*reservation `json:"local,omitempty"`
	NextStart int64                `json:"nextStart,omitempty"`
	NextShed  int64                `json:"nextShed,omitempty"`
	History   []finished           `json:"history,omitempty"`
	Jobs      map[string]*Job      `json:"jobs"`
	Runners   map[string]*Runner   `json:"runners"`
	// The placeholders made so far (their keys are unique).
	Placeholders int `json:"placeholders"`
}

type finished struct {
	JobKey
	At     int64  `json:"at"`
	Wait   int64  `json:"waitSeconds"`
	Wall   int64  `json:"wallSeconds"`
	Result string `json:"result"`
}

func (l *Ledger) record(key JobKey, result string, now time.Time) {
	job := l.Jobs[key.String()]
	if job == nil || job.StartedAt == nil {
		return
	}
	l.History = append(l.History, finished{key, now.Unix(),
		max(0, job.StartedAt.Unix()-job.FirstSeen.Unix()), max(0, now.Unix()-job.StartedAt.Unix()), result})
	if len(l.History) > 200 {
		l.History = l.History[len(l.History)-200:]
	}
}

func NewLedger() *Ledger {
	return &Ledger{Jobs: map[string]*Job{}, Runners: map[string]*Runner{}, Local: map[int]*reservation{}}
}

// LoadLedger reads state.json; none (or one that does not parse: said by the caller) is empty.
func LoadLedger(path string) (*Ledger, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return NewLedger(), nil
	}
	if err != nil {
		return NewLedger(), err
	}
	ledger := NewLedger()
	if err := json.Unmarshal(data, ledger); err != nil {
		return NewLedger(), err
	}
	if ledger.Jobs == nil {
		ledger.Jobs = map[string]*Job{}
	}
	if ledger.Runners == nil {
		ledger.Runners = map[string]*Runner{}
	}
	if ledger.Local == nil {
		ledger.Local = map[int]*reservation{}
	}
	return ledger, nil
}

// Save writes state.json whole (a temporary file, then a rename).
func (l *Ledger) Save(path string) error {
	data, err := json.MarshalIndent(l, "", "  ")
	if err != nil {
		return err
	}
	return writeWhole(path, append(data, '\n'), 0o600)
}

func writeWhole(path string, data []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// Assigned: GitHub assigned the job to the set (again, after a cancelled assignment: its first
// sight stays). A new job fills a placeholder of its set when there is one (the statistics counted
// it before its message came). A job is its run and display name, so two jobs of one run with one
// display name are one to the ledger (keep them unique: web's are). An assignment of a key that
// runs on a runner the ledger still has is such a twin, said by the caller (false), the running
// job left as it is; one whose runner the ledger no longer has (gone: GitHub no longer lists it)
// or has lost (its slot asked again) is GitHub assigning the job again: waiting, its first sight
// kept.
func (l *Ledger) Assigned(set SetRef, run int64, name string, now time.Time) bool {
	key := JobKey{Repo: set.Repo, Run: run, Job: name}
	if job, ok := l.Jobs[key.String()]; ok {
		r := l.Runners[job.Runner]
		if job.Running && r != nil && r.Lost == "" {
			return false
		}
		// Its runner gone or lost (its process exited): GitHub assigning the job again. The lost
		// runner no longer claims it (it may still hold GitHub's last attempt until GitHub ends it).
		if r != nil && r.Job != nil && *r.Job == key {
			r.Job = nil
		}
		job.Running, job.Runner, job.StartedAt, job.Requeued = false, "", nil, nil
		job.Denied = ""
		return true
	}
	l.dropPlaceholders(set.Name, 1)
	l.Jobs[key.String()] = &Job{JobKey: key, Set: set.Name, Class: set.Class, FirstSeen: now}
	return true
}

// Started: the job runs on the runner; a job no message assigned (missed while down) takes a
// placeholder's place.
func (l *Ledger) Started(set SetRef, run int64, name, runner string, now time.Time) {
	key := JobKey{Repo: set.Repo, Run: run, Job: name}
	job, ok := l.Jobs[key.String()]
	if !ok {
		l.dropPlaceholders(set.Name, 1)
		job = &Job{JobKey: key, Set: set.Name, Class: set.Class, FirstSeen: now}
		l.Jobs[key.String()] = job
	}
	l.markRunning(job, runner, now)
}

func (l *Ledger) markRunning(job *Job, runner string, now time.Time) {
	started := now
	job.Running, job.Runner, job.Requeued, job.StartedAt = true, runner, nil, &started
	if r, ok := l.Runners[runner]; ok {
		key := job.JobKey
		r.Job = &key
	}
}

// MarkRunning: GitHub's REST answer says the job runs on the runner, though no JobStarted said so
// (a message missed): running, so it is no phantom waiting job; false when it already was.
func (l *Ledger) MarkRunning(key JobKey, runner string, now time.Time) bool {
	job, ok := l.Jobs[key.String()]
	if !ok || (job.Running && job.Runner == runner) {
		return false
	}
	l.markRunning(job, runner, now)
	return true
}

// MarkWaiting: GitHub's REST answer says the job is queued though the ledger has it running (its
// runner lost it, or a JobStarted for another job): waiting again, its first sight kept; its
// runner, if the ledger still has it, is on its way again (the start timeout decides).
func (l *Ledger) MarkWaiting(key JobKey) {
	job, ok := l.Jobs[key.String()]
	if !ok || !job.Running {
		return
	}
	if r, ok := l.Runners[job.Runner]; ok && r.Job != nil && *r.Job == key {
		r.Job = nil
	}
	job.Running, job.Runner, job.StartedAt = false, "", nil
}

// Completed: the job ended on its runner, or (no runner) GitHub cancelled its assignment, which it
// makes again at once: kept, requeued, until requeueGrace.
func (l *Ledger) Completed(set SetRef, run int64, name, runner string, now time.Time) {
	key := JobKey{Repo: set.Repo, Run: run, Job: name}
	if runner != "" {
		delete(l.Jobs, key.String())
		delete(l.Runners, runner)
		return
	}
	if job, ok := l.Jobs[key.String()]; ok && !job.Running {
		requeued := now
		job.Requeued = &requeued
		return
	}
	delete(l.Jobs, key.String())
}

// Statistics: the set's own count of the jobs waiting for a runner (assigned less running). At a
// session's start (`grow`) the listener makes placeholders for those no message named; at any
// message it drops the placeholders the count no longer has room for.
func (l *Ledger) Statistics(set SetRef, waiting int, grow bool, now time.Time) {
	known, placeholders := 0, 0
	for _, job := range l.Jobs {
		if job.Set != set.Name || job.Running || job.Requeued != nil {
			continue
		}
		if job.Placeholder {
			placeholders++
		} else {
			known++
		}
	}
	want := max(waiting-known, 0)
	if placeholders > want {
		l.dropPlaceholders(set.Name, placeholders-want)
	}
	for ; grow && placeholders < want; placeholders++ {
		l.Placeholders++
		key := JobKey{Repo: set.Repo, Run: 0, Job: fmt.Sprintf("(unnamed %d)", l.Placeholders)}
		l.Jobs[key.String()] = &Job{JobKey: key, Set: set.Name, Class: set.Class, FirstSeen: now,
			Placeholder: true}
	}
}

func (l *Ledger) dropPlaceholders(set string, n int) {
	for _, job := range l.sorted() {
		if n == 0 {
			return
		}
		if job.Set == set && job.Placeholder {
			delete(l.Jobs, job.String())
			n--
		}
	}
}

// Sweep drops the jobs whose assignment was cancelled and not made again within requeueGrace.
func (l *Ledger) Sweep(now time.Time) []JobKey {
	var dropped []JobKey
	for key, job := range l.Jobs {
		if job.Requeued != nil && now.Sub(*job.Requeued) > requeueGrace {
			delete(l.Jobs, key)
			dropped = append(dropped, job.JobKey)
		}
	}
	return dropped
}

// sorted: every job, oldest first (first sight, then key): a set's order, as GitHub gives a new
// runner its set's oldest assigned job.
func (l *Ledger) sorted() []*Job {
	jobs := make([]*Job, 0, len(l.Jobs))
	for _, job := range l.Jobs {
		jobs = append(jobs, job)
	}
	slices.SortFunc(jobs, func(a, b *Job) int {
		return cmp.Or(a.FirstSeen.Compare(b.FirstSeen), cmp.Compare(a.String(), b.String()))
	})
	return jobs
}

// Waiting: the set's jobs waiting for a runner (assigned, not requeued), oldest first.
func (l *Ledger) Waiting(set string) []*Job {
	var jobs []*Job
	for _, job := range l.sorted() {
		if job.Set == set && !job.Running && job.Requeued == nil {
			jobs = append(jobs, job)
		}
	}
	return jobs
}

// Starting: the set's runners on their way (no job yet), oldest first; a lost one still checked
// (it may hold the set's oldest job) among them while it was lost less than `checkFor` ago, a lost
// busy one with no job known not.
func (l *Ledger) Starting(set string, now time.Time, checkFor time.Duration) []*Runner {
	var runners []*Runner
	for _, r := range l.runnersSorted() {
		if r.Set == set && r.Job == nil && r.Lost != lostBusy && !r.checkedOut(now, checkFor) {
			runners = append(runners, r)
		}
	}
	return runners
}

func (l *Ledger) runnersSorted() []*Runner {
	runners := make([]*Runner, 0, len(l.Runners))
	for _, r := range l.Runners {
		runners = append(runners, r)
	}
	slices.SortFunc(runners, func(a, b *Runner) int {
		return cmp.Or(a.Minted.Compare(b.Minted), cmp.Compare(a.Name, b.Name))
	})
	return runners
}

// RunnerOnSlot: the runner last given to the slot, if any.
func (l *Ledger) RunnerOnSlot(slot int) *Runner {
	for _, r := range l.Runners {
		if r.Slot == slot {
			return r
		}
	}
	return nil
}

// DropRunner forgets a runner and frees the job it ran (left to GitHub's next message or the
// reconcile: a job that started stays running until GitHub says it ended).
func (l *Ledger) DropRunner(name string) {
	delete(l.Runners, name)
}

// DropJob forgets a job (it ended: GitHub's REST answer).
func (l *Ledger) DropJob(key JobKey) {
	delete(l.Jobs, key.String())
}

// Used: the runners each class has (starting or running): what its budget counts; a lost one
// holds no slot and runs nothing on the box: none.
func (l *Ledger) Used() map[Class]int {
	used := map[Class]int{}
	for _, local := range l.Local {
		if l.Runners[local.Name] == nil {
			used[local.Class]++
		}
	}
	for _, r := range l.Runners {
		if r.Lost == "" {
			used[r.Class]++
		}
	}
	return used
}

// Lose: the runner's slot asked again (its process is gone): no slot, checking whether GitHub
// still holds a job on it.
func (l *Ledger) Lose(name string, now time.Time) {
	if r, ok := l.Runners[name]; ok {
		lostAt := now
		r.Slot, r.Lost, r.LostAt = 0, lostChecking, &lostAt
	}
}

// StampLost: a lost runner with no LostAt (a state.json from before it was kept) counts as lost
// now, so its `checking` cover still ends a start timeout on.
func (l *Ledger) StampLost(now time.Time) {
	for _, r := range l.Runners {
		if r.Lost != "" && r.LostAt == nil {
			lostAt := now
			r.LostAt = &lostAt
		}
	}
}

// checkedOut: a `checking` runner lost `checkFor` ago or longer: no longer covering.
func (r *Runner) checkedOut(now time.Time, checkFor time.Duration) bool {
	return r.Lost == lostChecking && r.LostAt != nil && now.Sub(*r.LostAt) >= checkFor
}

// CheckedOut: the `checking` runners lost `checkFor` ago or longer, made `busy` with no job known
// (GitHub may still hold one on them; they cover nothing now). Their names.
func (l *Ledger) CheckedOut(now time.Time, checkFor time.Duration) []string {
	var names []string
	for _, r := range l.runnersSorted() {
		if r.checkedOut(now, checkFor) {
			r.Lost = lostBusy
			names = append(names, r.Name)
		}
	}
	return names
}
