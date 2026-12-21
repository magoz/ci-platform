package main

import (
	"bytes"
	"encoding/json"
	"os"
	"slices"
	"time"
)

// QueueV2 is the listener's queue.json (version 2; the retired minter's was version 1), from its
// own state: per class the jobs assigned (waiting for a runner, with why: "budget" or "slot"),
// starting (a runner on its way: the set's oldest waiting jobs) and running, each with its
// repository, run, job and first sight; and `order`, the waiting jobs in the allocator's order.
type QueueV2 struct {
	Local      *localStatus `json:"local,omitempty"`
	Pressure   pressure     `json:"pressure"`
	History    []finished   `json:"history,omitempty"`
	CacheHits  int          `json:"apiCacheHits"`
	CacheReads int          `json:"apiCacheReads"`
	Version    int          `json:"version"`
	At         int64        `json:"at"`
	// The repositories the listener serves (CI_LISTENER_REPOS, but the ones left out: their client or
	// a set failed): merge-queue reads their runs here, and a left-out one's stalls are not the
	// listener's.
	Repos []string `json:"repos"`
	// The repositories left out (their client or a set failed), with why: merge-queue says their
	// gates' stalls as the listener's.
	Skipped []QueueSkip           `json:"skipped"`
	Slots   QueueSlots            `json:"slots"`
	Classes map[Class]*QueueClass `json:"classes"`
	Order   []QueueJob            `json:"order"`
	Idle    []QueueRunner         `json:"idle"`
}

type localStatus struct {
	Occupied  int  `json:"occupied"`
	Abandoned int  `json:"abandoned"`
	Stopping  int  `json:"stopping"`
	Paused    bool `json:"paused"`
}

type QueueSkip struct {
	Repo string `json:"repo"`
	Why  string `json:"why"`
}

type QueueSlots struct {
	Listener []int          `json:"listener"`
	Waiting  []int          `json:"waiting"`
	Budgets  map[string]int `json:"budgets"`
	Used     map[string]int `json:"used"`
}

type QueueClass struct {
	Assigned []QueueJob `json:"assigned"`
	Starting []QueueJob `json:"starting"`
	Running  []QueueJob `json:"running"`
}

type QueueJob struct {
	Repo        string `json:"repo"`
	Run         int64  `json:"run"`
	Job         string `json:"job"`
	Class       Class  `json:"class"`
	Set         string `json:"set"`
	FirstSeen   string `json:"firstSeen"`
	Wait        string `json:"wait,omitempty"`
	Runner      string `json:"runner,omitempty"`
	Slot        int    `json:"slot,omitempty"`
	Placeholder bool   `json:"placeholder,omitempty"`
	// RunnerLost: running on a runner whose process is gone while GitHub still holds the job on it
	// (it ends it about 5 minutes on).
	RunnerLost bool `json:"runnerLost,omitempty"`
}

// QueueRunner: a runner on its way with no waiting job left to take (its job was cancelled):
// the start timeout replaces it.
type QueueRunner struct {
	Runner string `json:"runner"`
	Set    string `json:"set"`
	Slot   int    `json:"slot"`
	Minted string `json:"minted"`
}

func queueJob(job *Job) QueueJob {
	return QueueJob{Repo: job.Repo, Run: job.Run, Job: job.Job, Class: job.Class, Set: job.Set,
		FirstSeen: job.FirstSeen.UTC().Format(time.RFC3339), Placeholder: job.Placeholder}
}

// Queue builds queue.json v2 from the ledger (lock held).
func (s *Service) queueLocked(now time.Time) QueueV2 {
	q := QueueV2{Version: 2, At: now.Unix(), Repos: s.servedLocked(), Skipped: []QueueSkip{},
		Pressure: s.pressure, History: slices.Clone(s.ledger.History),
		Classes: map[Class]*QueueClass{},
		Order:   []QueueJob{}, Idle: []QueueRunner{}}
	for _, repo := range s.skippedLocked() {
		q.Skipped = append(q.Skipped, QueueSkip{Repo: repo, Why: s.skipped[repo]})
	}
	for _, class := range Classes {
		q.Classes[class] = &QueueClass{Assigned: []QueueJob{}, Starting: []QueueJob{}, Running: []QueueJob{}}
	}
	if api, ok := s.REST.(liveREST); ok && api.cache != nil {
		api.mu.Lock()
		q.CacheHits, q.CacheReads = api.cache.hits, api.cache.reads
		api.mu.Unlock()
	}
	active := s.config.ActiveSlots()
	effective := s.pressure.limit(s.config)
	effective.residentMiB = s.pressure.ResidentMiB
	if s.config.Slice != "" {
		q.Local = &localStatus{Occupied: len(s.ledger.Local), Paused: s.pressure.paused() || !s.config.Enabled}
		if s.privateSlot > 0 && s.ledger.Local[s.privateSlot] == nil {
			q.Local.Occupied++
		}
		for _, r := range s.ledger.Local {
			if r.Ended != 0 && now.Sub(time.Unix(r.Ended, 0)) >= exitGrace {
				q.Local.Abandoned++
			}
			if r.Stopping {
				q.Local.Stopping++
			}
		}
	}
	q.Slots = QueueSlots{Listener: active, Waiting: []int{},
		Budgets: map[string]int{"heavy": effective.Heavy, "light": effective.Light, "tail": effective.Tail,
			"gateReserve": effective.GateReserve},
		Used: map[string]int{"heavy": 0, "light": 0, "tail": 0}}
	if q.Slots.Listener == nil {
		q.Slots.Listener = []int{}
	}
	for slot := range s.spool.Waiting(active) {
		if slot != s.privateSlot && s.ledger.Local[slot] == nil && s.ledger.RunnerOnSlot(slot) == nil {
			q.Slots.Waiting = append(q.Slots.Waiting, slot)
		}
	}
	slices.Sort(q.Slots.Waiting)
	for class, n := range s.ledger.Used() {
		key := string(class)
		if class == Gate || class == Normal {
			key = "heavy"
		}
		q.Slots.Used[key] += n
	}
	q.Slots.Used["heavy"] += s.ledger.expensiveLights()
	// The plan with no free slot: every uncovered job waits, for its budget or a slot.
	config, _ := s.budget(effective, nil)
	if s.privateSlot != 0 && s.ledger.Local[s.privateSlot] == nil {
		q.Slots.Used["heavy"]++
	}
	_, demand := Plan(s.ledger, config, s.sets, nil, now)
	covered := map[string]bool{}
	for _, d := range demand {
		entry := queueJob(d.Job)
		if d.Covered != nil && d.Covered.Name != "" {
			entry.Runner, entry.Slot = d.Covered.Name, d.Covered.Slot
			covered[d.Covered.Name] = true
			q.Classes[d.Class].Starting = append(q.Classes[d.Class].Starting, entry)
			continue
		}
		entry.Wait = d.Wait
		if d.Job.Denied != "" {
			entry.Wait = "denied:" + d.Job.Denied
		}
		q.Classes[d.Class].Assigned = append(q.Classes[d.Class].Assigned, entry)
		q.Order = append(q.Order, entry)
	}
	for _, job := range s.ledger.sorted() {
		if !job.Running {
			continue
		}
		entry := queueJob(job)
		entry.Runner = job.Runner
		if r, ok := s.ledger.Runners[job.Runner]; ok {
			entry.Slot, entry.RunnerLost = r.Slot, r.Lost != ""
		}
		if c, ok := q.Classes[job.Class]; ok {
			c.Running = append(c.Running, entry)
		}
	}
	for _, r := range s.ledger.runnersSorted() {
		if r.Job == nil && !covered[r.Name] {
			q.Idle = append(q.Idle, QueueRunner{Runner: r.Name, Set: r.Set, Slot: r.Slot,
				Minted: r.Minted.UTC().Format(time.RFC3339)})
		}
	}
	return q
}

// Retire removes queue.json when the listener has nothing to listen for (no slots or repositories:
// a rollback): a queue left behind would name repositories it no longer serves, and merge-queue
// would read their gates' stalls as the listener's. A listener that stops with slots to serve (a
// crash, a stop) leaves it: its stall is then the listener's. Gone already is fine.
func (s *Service) Retire() error {
	err := os.Remove(s.queuePath())
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

// writeQueue writes queue.json whole when it changed, and at least every 10 s (its `at` the
// heartbeat).
func (s *Service) writeQueue() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.Now()
	q := s.queueLocked(now)
	at := q.At
	q.At = 0
	body, err := json.Marshal(q)
	if err != nil {
		return
	}
	if bytes.Equal(body, s.queue) && now.Sub(s.queueAt) < 10*time.Second {
		return
	}
	s.queue, s.queueAt = body, now
	q.At = at
	data, err := json.MarshalIndent(q, "", "  ")
	if err != nil {
		return
	}
	if err := writeWhole(s.queuePath(), append(data, '\n'), 0o644); err != nil {
		s.sayOnce("queue", "writing queue.json failed", "err", err)
		return
	}
	s.sayOnce("queue", "")
}
