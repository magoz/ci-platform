package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"
)

const (
	heavyMiB       = 5120
	lightMiB       = 1536
	tailMiB        = 512
	startSpacing   = 5 * time.Second
	exitGrace      = 90 * time.Second
	criticalWindow = 45 * time.Second
)

// Name and nonce identify one namespace. They stay in private state.json only.
type reservation struct {
	Name, Nonce         string
	Class               Class
	Since, Ended        int64
	Expensive, Stopping bool
	Private             bool
}

func cost(class Class, expensive bool) int {
	switch {
	case class == Tail:
		return tailMiB
	case class == Light && !expensive:
		return lightMiB
	default:
		return heavyMiB
	}
}

// A set can dispatch a different job from the one at the front of the queue.
// Reserve the worst case until JobStarted identifies the real workload.
func (l *Ledger) expensiveLights() int {
	n := 0
	for _, local := range l.Local {
		if local.Expensive {
			n++
		}
	}
	return n
}

func (c Config) fits(l *Ledger, used map[Class]int, class Class) bool {
	if c.Slice == "" {
		return true
	}
	expensive := l.expensiveLights()
	heavy := used[Gate] + used[Normal] + expensive
	charge := cost(class, len(c.HeavyJobs) > 0)
	if charge == heavyMiB && (heavy >= c.Heavy || (class == Light && used[Normal]+expensive >= c.NormalCap())) {
		return false
	}
	reserved := heavy*heavyMiB + (used[Light]-expensive)*lightMiB + used[Tail]*tailMiB
	return max(reserved, c.residentMiB)+charge <= c.MemoryMiB
}

func (s Spool) stopPath(slot int) string {
	return filepath.Join(s.Answers, fmt.Sprintf("stop-%d", slot))
}

// The outer supervisor can only terminate its own systemd unit. Never address a
// process by PID or a slot by number alone: a delayed stop must miss its successor.
func (s *Service) stop(slot int, local *reservation, reason string) bool {
	if local.Stopping {
		return false
	}
	if err := writeWhole(s.spool.stopPath(slot), []byte(local.Nonce+"\n"), 0o640); err != nil {
		s.Log.Error("cannot stop CI slot", "slot", slot, "err", err)
		return false
	}
	local.Stopping = true
	s.Log.Warn("stopping CI slot", "slot", slot, "reason", reason)
	return true
}

// Called under the listener lock. A new request proves the previous namespace
// exited. The same request can survive a crash between publication and unlink;
// never infer exit from a missing answer or a GitHub completion.
func (s *Service) guard(now time.Time) {
	if s.config.Slice == "" && len(s.ledger.Local) == 0 {
		return
	}
	waiting := s.spool.Waiting(s.config.ListenerSlots)
	victim := 0
	for slot, local := range s.ledger.Local {
		if n := waiting[slot]; n != "" && n != local.Nonce {
			delete(s.ledger.Local, slot)
			os.Remove(s.spool.stopPath(slot))
			continue
		}
		// The private supervisor exits on disconnect; there is no remote runner.
		if r := s.ledger.Runners[local.Name]; r != nil {
			local.Ended = 0
			local.Expensive = r.Class == Light && len(s.config.HeavyJobs) > 0 && (r.Job == nil || slices.Contains(s.config.HeavyJobs, r.Job.Job))
		} else if !local.Private && local.Ended == 0 {
			local.Ended = now.Unix()
		} else if local.Ended != 0 && now.Sub(time.Unix(local.Ended, 0)) >= exitGrace {
			s.stop(slot, local, "runner gone on GitHub but slot still occupied")
		}
		if !local.Stopping && (victim == 0 || preferVictim(local, s.ledger.Local[victim])) {
			victim = slot
		}
	}
	p := s.pressure
	// External pressure pauses starts. Only sustained stalls in CI's own slice
	// with a large working set justify terminating work. Gaps restart the timer.
	critical := s.config.Slice != "" && !p.Missing && p.ResidentMiB >= s.config.MemoryMiB*3/4 &&
		(p.SliceMemory >= 30 || p.SliceIO >= 60)
	if !critical || victim == 0 || now.Sub(s.lastSample) > 5*time.Second {
		s.criticalSince = time.Time{}
	}
	s.lastSample = now
	if !critical || victim == 0 {
		return
	}
	if s.criticalSince.IsZero() {
		s.criticalSince = now
	}
	if now.Sub(s.criticalSince) >= criticalWindow && now.UnixMilli() >= s.ledger.NextShed &&
		s.stop(victim, s.ledger.Local[victim], "sustained CI memory pressure") {
		s.ledger.NextShed = now.Add(time.Minute).UnixMilli()
		s.criticalSince = time.Time{}
	}
}

// Prefer abandoned work, then expensive jobs outside the gate, newest first.
func preferVictim(a, b *reservation) bool {
	if (a.Ended != 0) != (b.Ended != 0) {
		return a.Ended != 0
	}
	if x, y := cost(a.Class, a.Expensive), cost(b.Class, b.Expensive); x != y {
		return x > y
	}
	if (a.Class == Gate) != (b.Class == Gate) {
		return b.Class == Gate
	}
	return a.Since > b.Since
}
