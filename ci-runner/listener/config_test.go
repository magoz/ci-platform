package main

import (
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestParseEnvReadsDataOnly(t *testing.T) {
	values, err := ParseEnv(strings.NewReader(`# a comment
CI_REPOS='acme/web acme/notes'
CI_SLOTS=16

CI_LISTENER_SET_TAG="proof"
CI_X=$(touch /tmp/never)
`))
	if err != nil {
		t.Fatal(err)
	}
	if values["CI_REPOS"] != "acme/web acme/notes" || values["CI_SLOTS"] != "16" ||
		values["CI_LISTENER_SET_TAG"] != "proof" || values["CI_X"] != "$(touch /tmp/never)" {
		t.Fatalf("values: %v", values)
	}
	if _, err := ParseEnv(strings.NewReader("not a line\n")); err == nil {
		t.Fatal("a line that is not KEY=value must be refused")
	}
}

func TestParseSlots(t *testing.T) {
	slots, err := ParseSlots("13-16, 2 14")
	if err != nil || !slices.Equal(slots, []int{2, 13, 14, 15, 16}) {
		t.Fatalf("slots %v, err %v", slots, err)
	}
	if slots, err := ParseSlots(""); err != nil || len(slots) != 0 {
		t.Fatalf("empty: %v %v", slots, err)
	}
	for _, bad := range []string{"0", "20", "16-13", "a", "13-"} {
		if _, err := ParseSlots(bad); err == nil {
			t.Errorf("%q must be refused", bad)
		}
	}
}

func TestNewConfigDefaultsAndChecks(t *testing.T) {
	config, err := NewConfig(map[string]string{"CI_PERSONAL_LOGIN": "acme", "CI_LISTENER_SLOTS": "13-16", "CI_LISTENER_REPOS": "acme/web"})
	if err != nil {
		t.Fatal(err)
	}
	if config.Heavy != 10 || config.Light != 3 || config.Tail != 3 || config.Age != 30*time.Minute ||
		config.Prefix != "boxl" || config.MaxAssigned != 32 || config.StartTimeout != 10*time.Minute ||
		!config.Enabled || config.Slots != 16 || config.GateReserve != 0 {
		t.Fatalf("defaults: %+v", config)
	}
	sets := config.Sets()
	names := []string{}
	for _, set := range sets {
		names = append(names, set.Name)
	}
	if !slices.Equal(names, []string{"web-gate", "web-normal", "web-tail", "web-light"}) {
		t.Fatalf("sets: %v", names)
	}
	if SetName("acme/web", "proof", Light) != "web-proof-light" {
		t.Fatal("the set tag goes between the repository and the class")
	}
	for name, values := range map[string]map[string]string{
		"a bad prefix":          {"CI_LISTENER_PREFIX": "Box-1"},
		"a bad repository":      {"CI_LISTENER_REPOS": "web"},
		"a path as owner":       {"CI_LISTENER_REPOS": "../project"},
		"shared set labels":     {"CI_LISTENER_REPOS": "acme/web example/WEB"},
		"a bad tag":             {"CI_LISTENER_SET_TAG": "Proof!"},
		"a bad budget":          {"CI_LISTENER_LIGHT": "-1"},
		"a reserve above heavy": {"CI_LISTENER_HEAVY": "6", "CI_LISTENER_GATE_RESERVE": "7"},
		"a short timeout":       {"CI_LISTENER_START_TIMEOUT": "5"},
		"a bad slot":            {"CI_LISTENER_SLOTS": "21"},
	} {
		if _, err := NewConfig(values); err == nil {
			t.Errorf("%s must be refused", name)
		}
	}
}

func TestActiveSlotsDrainAndCount(t *testing.T) {
	config, _ := NewConfig(map[string]string{"CI_PERSONAL_LOGIN": "acme", "CI_LISTENER_SLOTS": "13-16", "CI_SLOTS": "14"})
	if !slices.Equal(config.ActiveSlots(), []int{13, 14}) {
		t.Fatalf("slots above CI_SLOTS are off: %v", config.ActiveSlots())
	}
	config.Enabled = false
	if len(config.ActiveSlots()) != 0 {
		t.Fatal("CI_ENABLED=0 drains")
	}
}

func TestCancelDeniedOptIn(t *testing.T) {
	for _, value := range []string{"", "0", "1", "2", "x"} {
		values := map[string]string{"CI_PERSONAL_LOGIN": "acme"}
		if value != "" {
			values["CI_CANCEL_DENIED_RUNS"] = value
		}
		cfg, err := NewConfig(values)
		if (err != nil) != (value == "2" || value == "x") || cfg.CancelDenied != (value == "1") {
			t.Fatalf("value %q: enabled %t, error %v", value, cfg.CancelDenied, err)
		}
	}
}

// The same parser accepts both the standalone fixture and a deployment's configuration.
func TestRepositoryConfig(t *testing.T) {
	path := "../testdata/config.env"
	if _, err := os.Stat("../config.env"); err == nil {
		path = "../config.env"
	}
	config, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	if config.Prefix == "box" {
		t.Fatalf("config: %+v", config)
	}
}
