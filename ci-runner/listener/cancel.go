package main

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"slices"
	"time"
)

// The App only reads Actions. The operator opts in to using gh for this one write.
func cancelRun(ctx context.Context, repo string, id int64) error {
	if !validRepo(repo) || id <= 0 {
		return errors.New("invalid cancellation target")
	}
	path := fmt.Sprintf("repos/%s/actions/runs/%d/cancel", repo, id)
	return exec.CommandContext(ctx, "gh", "api", "--hostname", "github.com", "--method", "POST", "--silent", path).Run()
}

// Return whether the original denial still stands. The merge queue can act on
// published denials. Only GitHub's confirmation removes demand from the ledger.
func (s *Service) cancelDenied(ctx context.Context, set SetRef, policy Trust, denied *trustDenial) bool {
	if s.CancelRun == nil || denied.queuedAttempt <= 0 || denied.repoID == 0 || denied.run <= 0 {
		return true
	}
	current := func(config Config) bool {
		return config.CancelDenied && config.Enabled && policy.equal(config.Trust) && slices.Contains(config.Sets(), set)
	}
	waiting := func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		if !current(s.config) {
			return false
		}
		for _, job := range s.ledger.Waiting(set.Name) {
			if job.Repo == set.Repo && job.Run == denied.run && !job.Placeholder {
				return true
			}
		}
		return false
	}
	s.mu.Lock()
	enabled := s.config.CancelDenied
	s.mu.Unlock()
	if !enabled {
		return true
	}
	if !waiting() {
		return false
	}
	// Repeat both the repository and run checks. A rerun reuses the run ID.
	check, done := context.WithTimeout(ctx, 10*time.Second)
	defer done()
	err := s.Authorize(check, policy, set.Repo, []int64{denied.run})
	var again *trustDenial
	if !errors.As(err, &again) || again.run != denied.run || again.repoID != denied.repoID ||
		again.queuedAttempt != denied.queuedAttempt {
		return false
	}
	// Config reloads between passes. Honor a drain or opt-out during the checks too.
	config, err := LoadConfig(s.Paths.Config)
	if err != nil || !current(config) || !waiting() || check.Err() != nil {
		return false
	}
	if err := s.CancelRun(check, set.Repo, denied.run); err != nil {
		s.Log.Warn("cancelling rejected run failed", "repo", set.Repo, "run", denied.run, "err", err)
		return true
	}
	s.Log.Info("requested cancellation of rejected run", "repo", set.Repo, "run", denied.run, "attempt", denied.queuedAttempt)
	return true
}
