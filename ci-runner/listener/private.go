package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
)

// Only the owner writes jit/. A live submission is a listening Unix socket. Renaming it
// reserves both a heavy place and a slot before answering, also across listener restarts.
// Only a fresh request from the same slot proves its previous namespace is gone.
var pendingPrivate = regexp.MustCompile(`^private-([0-9a-f]{32})$`)
var activePrivate = regexp.MustCompile(`^active-([1-9]|1[0-9])-([0-9a-f]{32})-([0-9a-f]{32})$`)

func (s Spool) private(waiting map[int]string, candidates []int) (int, error) {
	files, err := os.ReadDir(s.Answers)
	if err != nil {
		return 0, err
	}
	var pending string
	for _, file := range files {
		if file.Type()&os.ModeSocket == 0 {
			continue
		}
		if p := pendingPrivate.FindStringSubmatch(file.Name()); p != nil {
			pending = p[1]
			continue
		}
		m := activePrivate.FindStringSubmatch(file.Name())
		if m == nil {
			continue
		}
		slot, _ := strconv.Atoi(m[1])
		switch nonce := waiting[slot]; {
		case nonce == "":
			return slot, nil
		case nonce == m[2]:
			// Crash between rename and answer. Only this nonce may consume it.
			return slot, s.privateAnswer(slot, nonce, m[3])
		default:
			return 0, os.Remove(filepath.Join(s.Answers, file.Name()))
		}
	}
	if pending == "" || len(candidates) == 0 {
		return 0, nil
	}
	// Prefer a warm slot. No slot is reserved when no private job waits.
	slot := candidates[len(candidates)-1]
	nonce := waiting[slot]
	dest := fmt.Sprintf("active-%d-%s-%s", slot, nonce, pending)
	if err := os.Rename(filepath.Join(s.Answers, "private-"+pending), filepath.Join(s.Answers, dest)); err != nil {
		return 0, err
	}
	return slot, s.privateAnswer(slot, nonce, pending)
}

func (s Spool) privateAnswer(slot int, nonce, key string) error {
	if !noncePattern.MatchString(nonce) || !noncePattern.MatchString(key) {
		return fmt.Errorf("invalid private slot or cache key")
	}
	return s.publish(slot, nonce, "private:1", "private/"+key)
}

// Account for one private job as normal heavy work, never out of the gate reserve.
// Plan GitHub demand first, then offer only capacity left over from that pass.
func (s *Service) privateCapacity(config Config, free []int, waiting map[int]string, mints []Mint) {
	used := s.ledger.Used()
	heavy, normal := used[Gate]+used[Normal], used[Normal]
	for _, m := range mints {
		if m.Set.Class == Normal || m.Set.Class == Gate {
			heavy++
		}
		if m.Set.Class == Normal {
			normal++
		}
	}
	var candidates []int
	if heavy < config.Heavy && normal < config.NormalCap() {
		candidates = free[len(mints):]
	}
	slot, err := s.spool.private(waiting, candidates)
	if err != nil {
		s.Log.Error("private slot", "error", err)
		// If we cannot read the reservation, do not release its budget.
		if slot == 0 {
			slot = -1
		}
	}
	s.privateSlot = slot
}

func (s *Service) budget(config Config, free []int) (Config, []int) {
	if s.privateSlot != 0 {
		config.Heavy--
		free = slices.DeleteFunc(free, func(n int) bool { return n == s.privateSlot })
	}
	return config, free
}
