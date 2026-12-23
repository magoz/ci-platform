package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Config is what the listener reads from config.env (ci-runner.md § The listener), every second: a
// change applies without a restart, but for the repositories and the set tag, which name the
// scale sets (a change of those rebuilds the sessions).
type Config struct {
	Personal string
	Trust    Trust
	Adaptive bool
	// An opt-in local guard for Linux cgroup v2. HeavyJobs also charges an expensive
	// job in a light set against the shared heavy budget.
	Slice       string
	MemoryMiB   int
	residentMiB int // sampled only for the current plan
	HeavyJobs   []string
	// CI_CANCEL_DENIED_RUNS: use the operator's gh to clear rejected queued runs.
	CancelDenied bool
	// CI_ENABLED: 0 drains (no runner configs; running jobs finish).
	Enabled bool
	// CI_SLOTS: slots above it are off (ci-slot exits 75).
	Slots int
	// CI_LISTENER_SLOTS: the slots the listener answers (every enabled one in trusted mode).
	ListenerSlots []int
	// CI_LISTENER_REPOS: the repositories with scale sets, each one set a class.
	Repos []string
	// CI_LISTENER_SET_TAG: an extra word in every set's name (`<repo>-<tag>-<class>`); empty in
	// production (`<repo>-<class>`), `proof` for the proofs' sets.
	SetTag string
	// Budgets in jobs (runners at once): heavy (gate and normal together), light, tail.
	Heavy, Light, Tail int
	// CI_LISTENER_GATE_RESERVE: heavy runners normal jobs never take (normal runners at once at most
	// heavy minus it), so a gate that comes finds them free (no preemption: it waits for nothing
	// else); an aged normal job competes as a gate, uncapped. At most heavy; 0, none.
	GateReserve int
	// CI_LISTENER_AGE: a normal job first seen this long ago goes before the gates.
	Age time.Duration
	// CI_LISTENER_MAX_ASSIGNED: the maxCapacity every set advertises (above 0, so GitHub assigns all
	// its demand and the allocator sees it).
	MaxAssigned int
	// CI_LISTENER_START_TIMEOUT: a runner that took no job by then is deleted and replaced.
	StartTimeout time.Duration
	// CI_LISTENER_PREFIX: runner names, `<prefix>-<slot>-<unix time>`.
	Prefix string
	// CI_LISTENER_RUNNER_GROUP: the runner group of every set (1, "Default", on a personal repo).
	RunnerGroup int
	// CI_LISTENER_TOKEN_MARGIN: the clients and sessions are built again with a newer App token
	// once the one they use has less than this left (root renews it every 20 minutes, an hour
	// each: about every 45 minutes), not at every renewal.
	TokenMargin time.Duration
	// CI_LISTENER_QUIET: the reconcile reads a run's jobs only once no message about it came for
	// this long (the messages are the news; REST is for what they missed).
	Quiet time.Duration
}

// The classes, one scale set each a repository, in the allocator's order (aging aside).
type Class string

const (
	Gate   Class = "gate"
	Normal Class = "normal"
	Tail   Class = "tail"
	Light  Class = "light"
)

var Classes = []Class{Gate, Normal, Tail, Light}

var (
	repoPattern   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]+$`)
	wordPattern   = regexp.MustCompile(`^[a-z0-9]+$`)
	prefixPattern = regexp.MustCompile(`^[a-z][a-z0-9]*$`)
	keyPattern    = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

// SetName is a class's scale set in a repository: its only label, the `runs-on` of its jobs.
func SetName(repo, tag string, class Class) string {
	name := repo[strings.IndexByte(repo, '/')+1:]
	if tag != "" {
		name += "-" + tag
	}
	return name + "-" + string(class)
}

// ParseEnv reads config.env's data lines (KEY=value, the value bare or in single or double
// quotes; comments and blank lines skipped). Nothing is expanded, nothing run.
func ParseEnv(r io.Reader) (map[string]string, error) {
	values := map[string]string{}
	scanner := bufio.NewScanner(r)
	line := 0
	for scanner.Scan() {
		line++
		text := strings.TrimSpace(scanner.Text())
		if text == "" || strings.HasPrefix(text, "#") {
			continue
		}
		key, value, ok := strings.Cut(text, "=")
		if !ok || !keyPattern.MatchString(key) {
			return nil, fmt.Errorf("line %d is not KEY=value", line)
		}
		if n := len(value); n >= 2 && (value[0] == '\'' || value[0] == '"') && value[n-1] == value[0] {
			value = value[1 : n-1]
		}
		values[key] = value
	}
	return values, scanner.Err()
}

// LoadConfig reads and checks the config at path.
func LoadConfig(path string) (Config, error) {
	file, err := os.Open(path)
	if err != nil {
		return Config{}, err
	}
	defer file.Close()
	values, err := ParseEnv(file)
	if err != nil {
		return Config{}, fmt.Errorf("%s: %w", path, err)
	}
	return NewConfig(values)
}

// NewConfig checks the values and fills in the defaults of the settings a config lacks.
func NewConfig(values map[string]string) (Config, error) {
	get := func(key, fallback string) string {
		if value, ok := values[key]; ok && value != "" {
			return value
		}
		return fallback
	}
	var problems []error
	number := func(key, fallback string, low, high int) int {
		n, err := strconv.Atoi(get(key, fallback))
		if err != nil || n < low || n > high {
			problems = append(problems, fmt.Errorf("%s is %q, not a whole number from %d to %d",
				key, get(key, fallback), low, high))
		}
		return n
	}
	seconds := func(key, fallback string, low int) time.Duration {
		return time.Duration(number(key, fallback, low, 86400)) * time.Second
	}
	config := Config{
		Personal:     strings.ToLower(get("CI_PERSONAL_LOGIN", "")),
		Trust:        Trust{Actor: get("CI_TRUSTED_ACTOR_ID", ""), Authors: strings.Fields(get("CI_TRUSTED_AUTHORS", "")), Reader: get("CI_READ_ONLY_EXCEPTION", ""), Shared: strings.Fields(get("CI_SHARED_REPOS", ""))},
		Adaptive:     number("CI_ADAPTIVE", "0", 0, 1) == 1,
		Slice:        get("CI_GUARD_SLICE", ""),
		MemoryMiB:    number("CI_GUARD_MIB", "0", 0, 1<<24),
		HeavyJobs:    strings.Fields(get("CI_HEAVY_JOBS", "")),
		CancelDenied: number("CI_CANCEL_DENIED_RUNS", "0", 0, 1) == 1,
		Enabled:      get("CI_ENABLED", "1") == "1",
		Slots:        number("CI_SLOTS", "16", 1, 19),
		Repos:        strings.Fields(get("CI_LISTENER_REPOS", "")),
		SetTag:       get("CI_LISTENER_SET_TAG", ""),
		Heavy:        number("CI_LISTENER_HEAVY", "10", 0, 19),
		Light:        number("CI_LISTENER_LIGHT", "3", 0, 19),
		Tail:         number("CI_LISTENER_TAIL", "3", 0, 19),
		GateReserve:  number("CI_LISTENER_GATE_RESERVE", "0", 0, 19),
		Age:          seconds("CI_LISTENER_AGE", "1800", 0),
		MaxAssigned:  number("CI_LISTENER_MAX_ASSIGNED", "32", 1, 1000),
		StartTimeout: seconds("CI_LISTENER_START_TIMEOUT", "600", 60),
		Prefix:       get("CI_LISTENER_PREFIX", "boxl"),
		RunnerGroup:  number("CI_LISTENER_RUNNER_GROUP", "1", 1, 1<<30),
		TokenMargin:  seconds("CI_LISTENER_TOKEN_MARGIN", "900", 360),
		Quiet:        seconds("CI_LISTENER_QUIET", "180", 0),
	}
	if (config.Slice != "" || config.MemoryMiB != 0 || len(config.HeavyJobs) > 0) &&
		(!config.Adaptive || config.MemoryMiB < heavyMiB || !strings.HasPrefix(config.Slice, "/sys/fs/cgroup/")) {
		problems = append(problems, errors.New("CI guard needs CI_ADAPTIVE=1, CI_GUARD_SLICE under /sys/fs/cgroup/ and CI_GUARD_MIB >= 5120"))
	}
	if config.GateReserve > config.Heavy {
		problems = append(problems, fmt.Errorf("CI_LISTENER_GATE_RESERVE is %d, above CI_LISTENER_HEAVY (%d)",
			config.GateReserve, config.Heavy))
	}
	slots, err := ParseSlots(get("CI_LISTENER_SLOTS", ""))
	if err != nil {
		problems = append(problems, err)
	}
	config.ListenerSlots = slots
	if !validRepo(config.Personal+"/repo") || strings.Contains(config.Personal, "/") {
		problems = append(problems, errors.New("invalid CI_PERSONAL_LOGIN"))
	}
	if config.Trust.Actor != "" || len(config.Trust.Authors) != 0 {
		if err := config.Trust.validate(); err != nil {
			problems = append(problems, err)
		}
		for slot := 1; slot <= config.Slots; slot++ {
			if !slices.Contains(slots, slot) {
				problems = append(problems, errors.New("trusted mode requires all slots on the listener"))
				break
			}
		}
	}
	names := map[string]string{}
	for _, repo := range config.Repos {
		if !validRepo(repo) {
			problems = append(problems, fmt.Errorf("CI_LISTENER_REPOS names %q, not owner/name", repo))
			continue
		}
		// The ledger and SDK set ids are keyed by label, which omits the owner.
		name := strings.ToLower(SetName(repo, config.SetTag, Light))
		if other, ok := names[name]; ok {
			problems = append(problems, fmt.Errorf("CI_LISTENER_REPOS: %s and %s share scale-set labels", other, repo))
		}
		names[name] = repo
	}
	if config.SetTag != "" && !wordPattern.MatchString(config.SetTag) {
		problems = append(problems, fmt.Errorf("CI_LISTENER_SET_TAG %q is not [a-z0-9]+", config.SetTag))
	}
	if !prefixPattern.MatchString(config.Prefix) {
		problems = append(problems, fmt.Errorf("CI_LISTENER_PREFIX %q must be [a-z][a-z0-9]*", config.Prefix))
	}
	return config, errors.Join(problems...)
}

func validRepo(repo string) bool {
	_, name, _ := strings.Cut(repo, "/")
	return repoPattern.MatchString(repo) && name != "." && name != ".."
}

// ParseSlots reads CI_LISTENER_SLOTS: slot numbers (1-19) and ranges (`13-16`), spaces or commas
// apart.
func ParseSlots(text string) ([]int, error) {
	var slots []int
	for _, field := range strings.FieldsFunc(text, func(r rune) bool { return r == ' ' || r == ',' }) {
		low, high, isRange := strings.Cut(field, "-")
		if !isRange {
			high = low
		}
		from, err1 := strconv.Atoi(low)
		to, err2 := strconv.Atoi(high)
		if err1 != nil || err2 != nil || from < 1 || to > 19 || from > to {
			return nil, fmt.Errorf("CI_LISTENER_SLOTS has %q, not a slot (1-19) or a range of them", field)
		}
		for slot := from; slot <= to; slot++ {
			if !slices.Contains(slots, slot) {
				slots = append(slots, slot)
			}
		}
	}
	slices.Sort(slots)
	return slots, nil
}

// ActiveSlots are the listener's slots that are on: CI_ENABLED, and at most CI_SLOTS.
func (c Config) ActiveSlots() []int {
	if !c.Enabled {
		return nil
	}
	var active []int
	for _, slot := range c.ListenerSlots {
		if slot <= c.Slots {
			active = append(active, slot)
		}
	}
	return active
}

// NormalCap: normal runners at once, but for aged ones (they compete as gates): heavy less the gate
// reserve.
func (c Config) NormalCap() int { return c.Heavy - c.GateReserve }

// Budget is a class's budget in runners at once; heavy is gate and normal together.
func (c Config) Budget(class Class) int {
	switch class {
	case Light:
		return c.Light
	case Tail:
		return c.Tail
	default:
		return c.Heavy
	}
}

// Sets are the scale sets the config names: each repository's, one a class.
func (c Config) Sets() []SetRef {
	var sets []SetRef
	for _, repo := range c.Repos {
		for _, class := range Classes {
			sets = append(sets, SetRef{Repo: repo, Class: class, Name: SetName(repo, c.SetTag, class)})
		}
	}
	return sets
}

// SetRef names a scale set: its repository, class and name (its label).
type SetRef struct {
	Repo  string `json:"repo"`
	Class Class  `json:"class"`
	Name  string `json:"set"`
}
