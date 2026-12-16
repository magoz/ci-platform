package main

import (
	"fmt"
	"slices"
	"testing"
	"time"
)

func testConfig(t *testing.T, values map[string]string) Config {
	t.Helper()
	base := map[string]string{"CI_PERSONAL_LOGIN": "acme", "CI_LISTENER_SLOTS": "13-16", "CI_LISTENER_REPOS": "acme/web"}
	for k, v := range values {
		base[k] = v
	}
	config, err := NewConfig(base)
	if err != nil {
		t.Fatal(err)
	}
	return config
}

func slotsOf(mints []Mint) []string {
	var out []string
	for _, m := range mints {
		out = append(out, m.Set.Name)
	}
	return out
}

// Four fast jobs, light budget 3, four free slots: three runners, the fourth job waits (budget).
func TestPlanLightBudget(t *testing.T) {
	config := testConfig(t, nil)
	l := NewLedger()
	for i, name := range []string{"a", "b", "c", "d"} {
		l.Assigned(ooLight, 7, name, t0.Add(time.Duration(i)*time.Second))
	}
	mints, demand := Plan(l, config, config.Sets(), []int{13, 14, 15, 16}, t0)
	if len(mints) != 3 || mints[0].Slot != 13 || mints[2].Slot != 15 {
		t.Fatalf("mints %v", mints)
	}
	if last := demand[3]; last.Job.Job != "d" || last.Wait != "budget" {
		t.Fatalf("the fourth: %s waits %q", last.Job.Job, last.Wait)
	}
}

// Order: gates and aged normal jobs (one rank, by first sight), then tail, normal and light.
func TestPlanOrder(t *testing.T) {
	config := testConfig(t, nil)
	l := NewLedger()
	now := t0.Add(time.Hour)
	l.Assigned(ooLight, 1, "light", t0)
	l.Assigned(ooNormal, 2, "normal-young", now.Add(-time.Minute))
	l.Assigned(ooTail, 3, "tail", now.Add(-time.Minute))
	l.Assigned(ooGate, 4, "gate-late", now.Add(-time.Second))
	l.Assigned(ooGate, 5, "gate-early", now.Add(-2*time.Second))
	l.Assigned(ooNormal, 6, "normal-aged", now.Add(-31*time.Minute))
	_, demand := Plan(l, config, config.Sets(), nil, now)
	var order []string
	for _, d := range demand {
		order = append(order, d.Job.Job)
		if d.Wait != "slot" {
			t.Fatalf("%s waits %q with no free slot", d.Job.Job, d.Wait)
		}
	}
	want := []string{"normal-aged", "gate-early", "gate-late", "tail", "normal-young", "light"}
	// (normal-aged was first seen 31 minutes ago, before both gates: it goes first by first sight.)
	for i := range want {
		if order[i] != want[i] {
			t.Fatalf("order %v, want %v", order, want)
		}
	}
	mints, _ := Plan(l, config, config.Sets(), []int{13, 14}, now)
	if got := slotsOf(mints); len(got) != 2 || got[0] != "web-normal" || got[1] != "web-gate" {
		t.Fatalf("two free slots go to %v", got)
	}
}

// An aged normal job joins the gates by first sight: a gate seen before it still goes first.
func TestPlanAgedNormalJoinsTheGates(t *testing.T) {
	config := testConfig(t, nil)
	l := NewLedger()
	now := t0.Add(2 * time.Hour)
	l.Assigned(ooGate, 1, "gate-older", now.Add(-40*time.Minute))
	l.Assigned(ooNormal, 2, "normal-aged", now.Add(-35*time.Minute))
	l.Assigned(ooGate, 3, "gate-newer", now.Add(-time.Minute))
	_, demand := Plan(l, config, config.Sets(), nil, now)
	var order []string
	for _, d := range demand {
		order = append(order, d.Job.Job)
	}
	if len(order) != 3 || order[0] != "gate-older" || order[1] != "normal-aged" || order[2] != "gate-newer" {
		t.Fatalf("order %v: an aged normal job ranks with the gates, by first sight", order)
	}
	if Rank(demand[1].Job, config.Age, now) != Rank(demand[0].Job, config.Age, now) {
		t.Fatal("aged normal and gate: one rank")
	}
}

// Heavy is gate and normal together; a class at its budget lets a lower rank of another class by.
func TestPlanHeavyBudgetShared(t *testing.T) {
	config := testConfig(t, map[string]string{"CI_LISTENER_HEAVY": "2"})
	l := NewLedger()
	l.Runners["r1"] = &Runner{Name: "r1", Set: "web-gate", Class: Gate, Job: &JobKey{}}
	l.Runners["r2"] = &Runner{Name: "r2", Set: "web-normal", Class: Normal, Job: &JobKey{}}
	l.Assigned(ooGate, 1, "gate", t0)
	l.Assigned(ooLight, 2, "light", t0.Add(time.Minute))
	mints, demand := Plan(l, config, config.Sets(), []int{13}, t0.Add(2*time.Minute))
	if got := slotsOf(mints); len(got) != 1 || got[0] != "web-light" {
		t.Fatalf("mints %v", got)
	}
	if demand[0].Job.Job != "gate" || demand[0].Wait != "budget" {
		t.Fatalf("the gate waits for its budget: %+v", demand[0])
	}
}

// A runner on its way covers its set's oldest waiting job: no second runner for it.
func TestPlanStartingRunnerCovers(t *testing.T) {
	config := testConfig(t, nil)
	l := NewLedger()
	l.Assigned(ooLight, 1, "a", t0)
	l.Assigned(ooLight, 1, "b", t0.Add(time.Second))
	l.Runners["boxl-13-1"] = &Runner{Name: "boxl-13-1", Set: "web-light", Class: Light, Slot: 13, Minted: t0}
	mints, demand := Plan(l, config, config.Sets(), []int{14, 15}, t0)
	if len(mints) != 1 || demand[0].Covered == nil || demand[0].Covered.Name != "boxl-13-1" {
		t.Fatalf("mints %v, first covered by %+v", mints, demand[0].Covered)
	}
}

// The gate reserve: heavy 6, reserve 2. With no gate, normal stops at its cap (4): the other two
// slots stay free for a gate, the rest of normal waits (`reserve`).
func TestPlanNormalStopsAtItsCap(t *testing.T) {
	config := testConfig(t, map[string]string{"CI_LISTENER_HEAVY": "6", "CI_LISTENER_GATE_RESERVE": "2",
		"CI_LISTENER_SLOTS": "7-16"})
	l := NewLedger()
	for i := range 6 {
		l.Assigned(ooNormal, 7, fmt.Sprintf("heavy (%d)", i), t0.Add(time.Duration(i)*time.Second))
	}
	mints, demand := Plan(l, config, config.Sets(), []int{7, 8, 9, 10, 11, 12}, t0.Add(time.Minute))
	if len(mints) != 4 {
		t.Fatalf("four normal runners, the cap: %v", slotsOf(mints))
	}
	var waits []string
	for _, d := range demand {
		if d.Covered == nil {
			waits = append(waits, d.Wait)
		}
	}
	if !slices.Equal(waits, []string{"reserve", "reserve"}) {
		t.Fatalf("the rest wait for the reserve: %v", waits)
	}
	if s := SampleReserve(config, demand, 4); !s.AtCap || s.GateWaits || !s.Held {
		t.Fatalf("at its cap, no gate waiting, normal held: %+v", s)
	}
}

// Normal at its cap (four running): a gate's jobs get the reserved slots, and with heavy full the
// rest wait for the budget, not the reserve.
func TestPlanAGateGetsTheReserve(t *testing.T) {
	config := testConfig(t, map[string]string{"CI_LISTENER_HEAVY": "6", "CI_LISTENER_GATE_RESERVE": "2",
		"CI_LISTENER_SLOTS": "7-16"})
	l := NewLedger()
	now := t0.Add(time.Minute)
	for i := range 4 {
		name := fmt.Sprintf("heavy (%d)", i)
		l.Assigned(ooNormal, 7, name, t0)
		runner := fmt.Sprintf("boxl-%d-1", 7+i)
		l.Runners[runner] = &Runner{Name: runner, Set: "web-normal", Class: Normal, Slot: 7 + i}
		l.Started(ooNormal, 7, name, runner, t0)
	}
	l.Assigned(ooNormal, 7, "heavy (4)", t0)
	l.Assigned(ooGate, 8, "static", now.Add(-time.Second))
	l.Assigned(ooGate, 8, "db", now.Add(-time.Second))
	l.Assigned(ooGate, 8, "unit (all)", now.Add(-time.Second))
	mints, demand := Plan(l, config, config.Sets(), []int{11, 12, 13}, now)
	if !slices.Equal(slotsOf(mints), []string{"web-gate", "web-gate"}) {
		t.Fatalf("the reserve to the gate: %v", slotsOf(mints))
	}
	for _, d := range demand {
		if d.Covered == nil && d.Wait != "budget" {
			t.Fatalf("heavy full: %s waits %q", d.Job.Job, d.Wait)
		}
	}
	if s := SampleReserve(config, demand, 4); !s.AtCap || !s.GateWaits {
		t.Fatalf("a gate job still waits (the third): %+v", s)
	}
}

// An aged normal job competes as a gate: past the cap, within heavy.
func TestPlanAgedNormalIsUncapped(t *testing.T) {
	config := testConfig(t, map[string]string{"CI_LISTENER_HEAVY": "6", "CI_LISTENER_GATE_RESERVE": "2",
		"CI_LISTENER_SLOTS": "7-16"})
	l := NewLedger()
	now := t0.Add(time.Hour)
	for i := range 4 {
		name := fmt.Sprintf("heavy (%d)", i)
		l.Assigned(ooNormal, 7, name, now.Add(-time.Minute))
		runner := fmt.Sprintf("boxl-%d-1", 7+i)
		l.Runners[runner] = &Runner{Name: runner, Set: "web-normal", Class: Normal, Slot: 7 + i}
		l.Started(ooNormal, 7, name, runner, now.Add(-time.Minute))
	}
	l.Assigned(ooNormal, 9, "aged", now.Add(-31*time.Minute))
	l.Assigned(ooNormal, 10, "young", now.Add(-time.Minute))
	mints, demand := Plan(l, config, config.Sets(), []int{11, 12}, now)
	if len(mints) != 1 || mints[0].Set.Name != "web-normal" {
		t.Fatalf("one runner, for the aged job: %v", slotsOf(mints))
	}
	for _, d := range demand {
		if d.Job.Job == "young" && d.Wait != "reserve" {
			t.Fatalf("the young one waits for the reserve: %q", d.Wait)
		}
		if d.Job.Job == "aged" && d.Covered == nil {
			t.Fatal("the aged one has its runner")
		}
	}
}

// No reserve (0, the default): normal takes the whole heavy budget, as before.
func TestPlanNoReserve(t *testing.T) {
	config := testConfig(t, map[string]string{"CI_LISTENER_HEAVY": "6", "CI_LISTENER_SLOTS": "7-16"})
	l := NewLedger()
	for i := range 6 {
		l.Assigned(ooNormal, 7, fmt.Sprintf("heavy (%d)", i), t0)
	}
	if mints, _ := Plan(l, config, config.Sets(), []int{7, 8, 9, 10, 11, 12}, t0); len(mints) != 6 {
		t.Fatalf("six: %v", slotsOf(mints))
	}
	if s := SampleReserve(config, nil, 6); s.AtCap {
		t.Fatal("no reserve, never capped")
	}
}

// The week-1 measure: time at the cap while no gate waits, and of it, time a normal job was held;
// a pass held up past 10 s counts nothing.
func TestReserveStats(t *testing.T) {
	var r reserveStats
	r.add(ReserveSample{AtCap: true, Held: true}, 3*time.Second)
	r.add(ReserveSample{AtCap: true}, time.Second)
	r.add(ReserveSample{AtCap: true, GateWaits: true, Held: true}, 2*time.Second)
	r.add(ReserveSample{}, 4*time.Second)
	r.add(ReserveSample{AtCap: true, Held: true}, time.Minute)
	if r.Measured != 10*time.Second || r.AtCapNoGate != 4*time.Second || r.HeldNoGate != 3*time.Second {
		t.Fatalf("%+v", r)
	}
	if r.share(r.AtCapNoGate) != 0.4 || (reserveStats{}).share(time.Second) != 0 {
		t.Fatal("shares")
	}
}
