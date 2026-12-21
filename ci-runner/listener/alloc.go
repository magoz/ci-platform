package main

import (
	"cmp"
	"slices"
	"time"
)

// The allocator (ci-runner.md § The listener): one decision for the whole box, which set gets the
// next free slot. GitHub assigns every set all its demand (maxCapacity above 0) and a set's new
// runner takes the set's oldest assigned job, so choosing the set is choosing the job.
//
// Order: gate jobs and normal jobs first seen more than CI_LISTENER_AGE ago (aged: they join the
// gates, never pass them), then tail, normal and light jobs; within a rank by first sight. Budgets
// in runners at once: heavy (gate and normal together), light and tail, each never exceeded; a job
// whose class is at its budget waits while a lower-ranked one of another class may take the slot.
// Within heavy, the gate reserve (CI_LISTENER_GATE_RESERVE): a normal job not aged gets a runner
// only while normal runners number fewer than heavy less the reserve (else it waits: `reserve`), so
// the reserve is free when a gate comes; an aged one competes as a gate, uncapped. Nothing is
// preempted.

// Rank: the allocator's order of a waiting job (0 first).
func Rank(job *Job, age time.Duration, now time.Time) int {
	switch job.Class {
	case Normal:
		if age > 0 && now.Sub(job.FirstSeen) > age {
			return 1
		}
		return 3
	case Gate:
		return 1
	case Tail:
		return 2
	default:
		return 4
	}
}

// Demand is a job waiting for a runner, in the allocator's order, and what it waits for.
type Demand struct {
	*Job
	Rank int
	// Covered: a runner of its set is on its way (the set's oldest waiting jobs are covered first).
	Covered *Runner
	// Why it has no runner yet: "" (covered), "budget" (its class is at its budget), "slot" (no free
	// slot).
	Wait string
}

// Mint: give a free slot a runner of a set.
type Mint struct {
	Slot int
	Set  SetRef
}

// Plan decides, for the slots waiting (in order), which set each gets a runner of, and returns
// every waiting job with what it waits for.
func Plan(l *Ledger, config Config, sets []SetRef, free []int, now time.Time) ([]Mint, []Demand) {
	byName := map[string]SetRef{}
	for _, set := range sets {
		byName[set.Name] = set
	}
	var demand []Demand
	for _, set := range sets {
		starting := l.Starting(set.Name, now, config.StartTimeout)
		for i, job := range l.Waiting(set.Name) {
			d := Demand{Job: job, Rank: Rank(job, config.Age, now)}
			if i < len(starting) {
				d.Covered = starting[i]
			}
			demand = append(demand, d)
		}
	}
	slices.SortStableFunc(demand, func(a, b Demand) int {
		return cmp.Or(cmp.Compare(a.Rank, b.Rank), a.FirstSeen.Compare(b.FirstSeen),
			cmp.Compare(a.String(), b.String()))
	})
	used := l.Used()
	room := func(class Class) bool {
		if !config.fits(l, used, class) {
			return false
		}
		if class == Gate || class == Normal {
			return used[Gate]+used[Normal] < config.Heavy
		}
		return used[class] < config.Budget(class)
	}
	// A normal job not aged (rank 3) also within the normal cap.
	capped := func(d *Demand) bool {
		return d.Class == Normal && d.Rank == 3 && used[Normal]+l.expensiveLights() >= config.NormalCap()
	}
	var mints []Mint
	for i := range demand {
		d := &demand[i]
		if d.Covered != nil {
			continue
		}
		if !room(d.Class) {
			d.Wait = "budget"
			continue
		}
		if capped(d) {
			d.Wait = "reserve"
			continue
		}
		if len(free) == 0 {
			d.Wait = "slot"
			continue
		}
		set, ok := byName[d.Set]
		if !ok {
			d.Wait = "set"
			continue
		}
		mints = append(mints, Mint{Slot: free[0], Set: set})
		free = free[1:]
		used[d.Class]++
		d.Covered = &Runner{Set: d.Set, Class: d.Class, Slot: mints[len(mints)-1].Slot}
	}
	return mints, demand
}

// ReserveSample: one look at the gate reserve after a pass (the plan's waiting jobs and the normal
// runners then): whether normal sits at its cap, whether a gate (or an aged normal job) waits with
// no runner on its way, and whether a normal job waits for the reserve alone. Its cost is the time
// normal is capped while no gate waits (held: a normal job could have run there).
type ReserveSample struct{ AtCap, GateWaits, Held bool }

func SampleReserve(config Config, demand []Demand, normalRunners int) ReserveSample {
	var s ReserveSample
	s.AtCap = config.GateReserve > 0 && normalRunners >= config.NormalCap()
	for _, d := range demand {
		if d.Covered == nil && d.Rank == 1 {
			s.GateWaits = true
		}
		if d.Wait == "reserve" {
			s.Held = true
		}
	}
	return s
}
