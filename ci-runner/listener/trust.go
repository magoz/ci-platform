package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

type Trust struct {
	Actor   string
	Authors []string
	Reader  string // exact owner/repo:numeric-id, never a trusted actor
	// owner/repo:id[,id...]: accounts that may hold any role there, never trusted actors.
	Shared []string
}

// Only explicit policy decisions can stop a gate. API and token failures remain retryable.
// Run zero means the repository itself failed the access policy.
type trustDenial struct {
	run    int64
	reason string
	// Only a complete, explicitly rejected queued attempt may be cancelled.
	queuedAttempt int64
	repoID        uint64
}

func (d *trustDenial) Error() string { return d.reason }

func (t Trust) validate() error {
	id, err := strconv.ParseUint(t.Actor, 10, 64)
	if err != nil || id == 0 || len(t.Authors) == 0 {
		return errors.New("set CI_TRUSTED_ACTOR_ID and CI_TRUSTED_AUTHORS")
	}
	if t.Reader != "" {
		repo, reader, _ := strings.Cut(t.Reader, ":")
		other, err := strconv.ParseUint(reader, 10, 64)
		if !validRepo(repo) || err != nil || other == 0 || other == id {
			return errors.New("invalid CI_READ_ONLY_EXCEPTION: expected owner/repo:reader-id")
		}
	}
	seen := map[string]bool{}
	for _, entry := range t.Shared {
		repo, members, _ := strings.Cut(entry, ":")
		if !validRepo(repo) || seen[strings.ToLower(repo)] {
			return errors.New("invalid CI_SHARED_REPOS: expected each owner/repo:id[,id...] once")
		}
		seen[strings.ToLower(repo)] = true
		for _, member := range strings.Split(members, ",") {
			other, err := strconv.ParseUint(member, 10, 64)
			if err != nil || other == 0 || other == id || strconv.FormatUint(other, 10) != member {
				return errors.New("invalid CI_SHARED_REPOS: expected numeric ids other than the trusted actor's")
			}
		}
	}
	return nil
}

// members are the accounts named for a shared repository, nil for any other.
func (t Trust) members(repo string) []string {
	for _, entry := range t.Shared {
		if name, members, _ := strings.Cut(entry, ":"); name == repo {
			return strings.Split(members, ",")
		}
	}
	return nil
}

func (t Trust) equal(other Trust) bool {
	return t.Actor == other.Actor && t.Reader == other.Reader && slices.Equal(t.Authors, other.Authors) &&
		slices.Equal(t.Shared, other.Shared)
}

// A JIT runner is bound to a set, not a workflow run. Check the entire waiting
// set, including reassignments. A statistics-only placeholder has no proof.
func waitingRuns(l *Ledger, set string) []int64 {
	var ids []int64
	for _, job := range l.Waiting(set) {
		ids = append(ids, job.Run)
	}
	slices.Sort(ids)
	return slices.Compact(ids)
}

type actor struct {
	ID uint64 `json:"id"`
}
type repository struct {
	ID      uint64 `json:"id"`
	Name    string `json:"full_name"`
	Private bool   `json:"private"`
}
type workflowRun struct {
	ID      int64      `json:"id"`
	Attempt int64      `json:"run_attempt"`
	Status  string     `json:"status"`
	Branch  string     `json:"head_branch"`
	Actor   actor      `json:"actor"`
	Trigger actor      `json:"triggering_actor"`
	Repo    repository `json:"repository"`
	Head    repository `json:"head_repository"`
	Event   string     `json:"event"`
	Commit  struct {
		Author struct {
			Email string `json:"email"`
		} `json:"author"`
	} `json:"head_commit"`
}

const (
	collaborators     = "collaborators?per_page=100"
	collaboratorsPage = 100
)

type collaborator struct {
	actor
	Role        string          `json:"role_name"`
	Permissions map[string]bool `json:"permissions"`
}

func (u collaborator) readOnly() bool {
	if u.Role != "read" || !u.Permissions["pull"] {
		return false
	}
	for _, permission := range []string{"push", "admin", "maintain", "triage"} {
		if granted, ok := u.Permissions[permission]; !ok || granted {
			return false
		}
	}
	return true
}

func (r liveREST) exclusive(ctx context.Context, t Trust, repo string) error {
	var users []collaborator
	if err := r.call(ctx, "GET", repo, collaborators, &users); err != nil {
		return err
	}
	if len(users) >= collaboratorsPage {
		return &trustDenial{reason: "repository has more collaborators than one page lists"}
	}
	exception, reader, _ := strings.Cut(t.Reader, ":")
	members := t.members(repo)
	found := false
	for _, user := range users {
		id := strconv.FormatUint(user.ID, 10)
		if id == t.Actor {
			found = true
			continue
		}
		if !slices.Contains(members, id) &&
			(len(users) != 2 || repo != exception || id != reader || !user.readOnly()) {
			return &trustDenial{reason: "repository has an unapproved collaborator or writer"}
		}
	}
	// GitHub leaves an organization's private members out for an App that cannot read them.
	if dir := tokenDir(r.tokenDir, repo); members != nil && dir != r.tokenDir {
		if _, err := os.Stat(filepath.Join(dir, "members")); err != nil {
			return &trustDenial{reason: "the App cannot read the organization's members, so others with access may be unseen"}
		}
	}
	if len(users) > 1 || members != nil {
		var metadata struct {
			AllowForking *bool  `json:"allow_forking"`
			Private      bool   `json:"private"`
			Name         string `json:"full_name"`
		}
		if err := r.call(ctx, "GET", repo, "", &metadata); err != nil {
			return err
		}
		if metadata.Name != repo || !metadata.Private || metadata.AllowForking == nil || *metadata.AllowForking {
			return &trustDenial{reason: "access beyond the owner requires a private repository with forks disabled"}
		}
	}
	if !found {
		return &trustDenial{reason: "missing trusted collaborator"}
	}
	return nil
}

func (r liveREST) authorize(ctx context.Context, t Trust, repo string, ids []int64) error {
	if err := t.validate(); err != nil {
		return err
	}
	if len(ids) == 0 || ids[0] <= 0 {
		return errors.New("unknown workflow run")
	}
	if err := r.exclusive(ctx, t, repo); err != nil {
		return err
	}
	for _, id := range ids {
		var run workflowRun
		if err := r.call(ctx, "GET", repo, fmt.Sprintf("runs/%d", id), &run); err != nil {
			return err
		}
		if run.ID != id || !run.Repo.Private || run.Repo.ID == 0 || !strings.EqualFold(run.Repo.Name, repo) ||
			run.Head.ID == 0 || run.Actor.ID == 0 || run.Trigger.ID == 0 || run.Event == "" || run.Commit.Author.Email == "" {
			return fmt.Errorf("missing or inconsistent trust evidence for run %d", id)
		}
		allowed := run.Event == "workflow_dispatch" || run.Event == "pull_request" || run.Event == "push"
		if run.Event == "schedule" {
			// Run responses contain a minimal repository without the default branch.
			var metadata struct {
				repository
				DefaultBranch string `json:"default_branch"`
			}
			if err := r.call(ctx, "GET", repo, "", &metadata); err != nil {
				return err
			}
			if metadata.repository != run.Repo || metadata.DefaultBranch == "" || run.Branch == "" {
				return fmt.Errorf("missing or inconsistent default branch evidence for run %d", id)
			}
			allowed = run.Branch == metadata.DefaultBranch
		}
		// Neither says who wrote what it runs: a schedule keeps its starter whoever changed the default
		// branch since, and the merge queue commits another's pull request as itself.
		if t.members(repo) != nil && (run.Event == "schedule" || strings.HasPrefix(run.Branch, "gate/")) {
			allowed = false
		}
		if !allowed || run.Head.ID != run.Repo.ID || strconv.FormatUint(run.Actor.ID, 10) != t.Actor ||
			run.Trigger != run.Actor || !slices.Contains(t.Authors, run.Commit.Author.Email) {
			denial := &trustDenial{run: id, reason: fmt.Sprintf("untrusted workflow run %d", id), repoID: run.Repo.ID}
			if run.Status == "queued" && run.Attempt > 0 {
				denial.queuedAttempt = run.Attempt
			}
			return denial
		}
	}
	return nil
}
