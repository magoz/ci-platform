package main

import (
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestGuardedPrivateJobSharesBudgetAndStopProtocol(t *testing.T) {
	s := guarded(t)
	now := time.Unix(1000, 0)
	s.Now = func() time.Time { return now }
	dir, err := os.MkdirTemp("", "slot")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	s.spool.Answers = dir
	socket, err := net.Listen("unix", filepath.Join(dir, "private-"+nonceB))
	if err != nil {
		t.Fatal(err)
	}
	defer socket.Close()
	request := filepath.Join(s.spool.Requests, "slot-1")
	write(t, request, nonceA)
	waiting := map[int]string{1: nonceA}
	s.privateCapacity((pressure{SliceIO: 90}).limit(s.config), []int{1}, waiting, nil)
	if s.privateSlot != 0 {
		t.Fatal("started while paused")
	}
	s.privateCapacity(s.config, []int{1}, waiting, nil)
	if s.ledger.NextStart != now.Add(startSpacing).UnixMilli() || !s.spool.Answered(1, nonceA) {
		t.Fatal("private start did not stagger subsequent work")
	}
	q := s.queueLocked(now)
	if q.Local.Occupied != 1 || q.Slots.Used["heavy"] != 1 {
		t.Fatal("private reservation not charged exactly once")
	}
	s.pressure = pressure{ResidentMiB: 31000, SliceIO: 95}
	for i := 0; i <= 45; i++ {
		s.guard(now)
		now = now.Add(time.Second)
	}
	if readNonce(s.spool.stopPath(1)) != nonceA || s.ledger.Used()[Normal] != 1 {
		t.Fatal("private job did not yield or released early")
	}
	write(t, request, nonceB)
	s.guard(now)
	s.privateCapacity(s.config, []int{1}, map[int]string{1: nonceB}, nil)
	if s.privateSlot != 0 || len(s.ledger.Local) != 0 {
		t.Fatal("private slot still held")
	}
}

func guarded(t *testing.T) *Service {
	t.Helper()
	return &Service{ledger: NewLedger(), Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		spool: Spool{Requests: t.TempDir(), Answers: t.TempDir()},
		config: Config{Slice: t.TempDir(), Enabled: true, Adaptive: true, Heavy: 6, Light: 3, Tail: 2, GateReserve: 3,
			ListenerSlots: []int{1, 2}, Slots: 2, HeavyJobs: []string{"smoke"}, MemoryMiB: 32768}}
}

func TestLocalBudgetSurvivesCompletionAndRestart(t *testing.T) {
	s := guarded(t)
	now := time.Unix(1000, 0)
	s.ledger.Local[1] = &reservation{Name: "worker", Nonce: nonceA, Class: Gate, Since: now.Unix()}
	s.ledger.Runners["worker"] = &Runner{Name: "worker", Slot: 1, Class: Gate, Nonce: nonceA}
	s.ledger.Started(ooGate, 7, "unit", "worker", now)
	if s.ledger.Used()[Gate] != 1 {
		t.Fatal("double charged")
	}
	s.ledger.Completed(ooGate, 7, "unit", "worker", now)
	path := filepath.Join(t.TempDir(), "state.json")
	if err := s.ledger.Save(path); err != nil {
		t.Fatal(err)
	}
	var err error
	s.ledger, err = LoadLedger(path)
	if err != nil {
		t.Fatal(err)
	}
	request := filepath.Join(s.spool.Requests, "slot-1")
	write(t, request, nonceA)
	s.guard(now)
	s.guard(now.Add(exitGrace - time.Second))
	if readNonce(s.spool.stopPath(1)) != "" || s.ledger.Used()[Gate] != 1 {
		t.Fatal("released or stopped before grace")
	}
	s.guard(now.Add(exitGrace))
	q := s.queueLocked(now.Add(exitGrace))
	if readNonce(s.spool.stopPath(1)) != nonceA || q.Local.Abandoned != 1 || q.Local.Occupied != 1 || q.Slots.Used["heavy"] != 1 {
		t.Fatalf("missing hold: %+v", q.Local)
	}
	write(t, request, nonceB)
	s.guard(now.Add(2 * exitGrace))
	if readNonce(s.spool.stopPath(1)) != "" || s.ledger.Used()[Gate] != 0 {
		t.Fatal("stale stop or capacity leak")
	}
}

func TestChargeUnknownLightAndSmokeAgainstHeavy(t *testing.T) {
	s := guarded(t)
	local := &reservation{Name: "worker", Nonce: nonceA, Class: Light, Expensive: true}
	s.ledger.Local[1] = local
	s.ledger.Runners["worker"] = &Runner{Name: "worker", Slot: 1, Class: Light, Nonce: nonceA}
	now := time.Unix(1000, 0)
	used := map[Class]int{Gate: 5, Light: 1}
	for _, job := range []string{"", "smoke", "lint"} {
		if job != "" {
			s.ledger.Started(ooLight, 7, job, "worker", now)
		}
		s.guard(now)
		if got := s.config.fits(s.ledger, used, Gate); got != (job == "lint") {
			t.Fatalf("job %q: allowed=%v", job, got)
		}
	}
	used[Light] = 2
	if s.config.fits(s.ledger, used, Gate) {
		t.Fatal("overcommitted reserved memory")
	}
	s.config.residentMiB = 30000
	if s.config.fits(s.ledger, nil, Normal) || !s.config.fits(s.ledger, nil, Tail) {
		t.Fatal("working set ignored")
	}
}

func TestEmergencyStopIsLocalSustainedAndRateLimited(t *testing.T) {
	s := guarded(t)
	now := time.Unix(1000, 0)
	for slot, class := range map[int]Class{1: Gate, 2: Normal} {
		name := nonce(slot)
		s.ledger.Local[slot] = &reservation{Name: name, Nonce: name, Class: class}
		s.ledger.Runners[name] = &Runner{Name: name, Class: class, Slot: slot}
	}
	for _, p := range []pressure{{IO: 95}, {Memory: 35}, {Missing: true}, {SliceMemory: 40, ResidentMiB: 100}} {
		s.pressure = p
		if c := p.limit(s.config); c.Heavy+c.Light+c.Tail != 0 {
			t.Fatal("admitted under pressure")
		}
		for i := 0; i < 60; i++ {
			s.guard(now)
			now = now.Add(time.Second)
		}
	}
	s.pressure = pressure{ResidentMiB: 38000, SliceMemory: 37, SliceIO: 98}
	s.guard(now.Add(-time.Minute))
	for i := 0; i < 45; i++ {
		s.guard(now)
		now = now.Add(time.Second)
	}
	if readNonce(s.spool.stopPath(2)) != "" {
		t.Fatal("shed too early or on unrelated pressure")
	}
	s.guard(now)
	if readNonce(s.spool.stopPath(2)) != nonce(2) {
		t.Fatal("expected normal work to yield first")
	}
	for i := 1; i < 60; i++ {
		s.guard(now.Add(time.Duration(i) * time.Second))
	}
	if readNonce(s.spool.stopPath(1)) != "" {
		t.Fatal("shed twice within a minute")
	}
	s.guard(now.Add(time.Minute))
	if readNonce(s.spool.stopPath(1)) != nonce(1) {
		t.Fatal("persistent critical pressure ignored")
	}
}

func TestPressureReadsSlice(t *testing.T) {
	dir := t.TempDir()
	for file, text := range map[string]string{"memory.current": "3145728\n", "memory.stat": "anon 2048\ninactive_file 1048576\n", "memory.events": "low 0\nhigh 112\nmax 0\n", "io.pressure": "some avg10=91.23 avg60=31.10 avg300=0.01 total=300\n", "memory.pressure": "some avg10=34.55 avg60=51.10 avg300=0.01 total=300\n"} {
		write(t, filepath.Join(dir, file), text)
	}
	p := samplePressure(dir)
	if p.Missing || p.ResidentMiB != 2 || p.High != 112 || p.SliceIO != 91.23 || p.SliceMemory != 34.55 {
		t.Fatalf("unexpected sample %+v", p)
	}
	if err := os.Remove(filepath.Join(dir, "memory.current")); err != nil {
		t.Fatal(err)
	}
	if !samplePressure(dir).Missing {
		t.Fatal("missing slice read did not block admission")
	}
}
