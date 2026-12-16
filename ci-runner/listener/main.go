// box-listener (ci-runner.md § The listener): the operator's `box-listener.service`, beside the minter.
// GitHub's scale sets (actions/scaleset) assign it the jobs of `CI_LISTENER_REPOS` that ask for a
// set's label (`<repo>-gate`, `-normal`, `-tail`, `-light`); its allocator answers the slots of
// `CI_LISTENER_SLOTS` (the minter answers the others) with a runner config of the set whose job
// goes next, within each class's budget. Its own state in its runtime folder: state.json (the
// jobs and runners, kept across restarts) and queue.json (version 2).
//
//	box-listener                        serve (the service)
//	box-listener --check-config [FILE]  the config (FILE, else the installed one) as it would read it
//	box-listener --version              the source it was built from
//	box-listener --delete-sets          delete the sets the config names (refused while
//	                                    box-listener.service runs and serves one of them)
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// liveConfig: the config box-listener.service reads (its unit sets no CI_RUNNER_DIR).
const liveConfig = "/opt/ci-runner/config.env"

// serviceActive: whether box-listener.service runs; an answer systemctl could not give counts as
// running (refused: the safe side).
func serviceActive() bool {
	err := exec.Command("systemctl", "--user", "is-active", "--quiet", "box-listener.service").Run()
	var exit *exec.ExitError
	return err == nil || !errors.As(err, &exit)
}

// deleteGuard: why --delete-sets must not run ("" when it may): box-listener.service runs and
// serves a set the config names (its sessions and runners would go under it; the proofs' sets,
// another tag, are not its), or runs with a config that cannot be read.
func deleteGuard(config Config, active func() bool, live func() (Config, error)) string {
	if !active() {
		return ""
	}
	served, err := live()
	if err != nil {
		return fmt.Sprintf("box-listener.service runs and its config cannot be read (%v): "+
			"systemctl --user stop box-listener first", err)
	}
	var both []string
	for _, set := range config.Sets() {
		for _, its := range served.Sets() {
			if set.Name == its.Name {
				both = append(both, set.Name)
			}
		}
	}
	if len(both) == 0 {
		return ""
	}
	return fmt.Sprintf("box-listener.service runs and serves %s: systemctl --user stop box-listener "+
		"first", strings.Join(both, ", "))
}

// deleteSets deletes every set the config names, with their runners (a set has none while no job
// runs on it). For the proofs' sets, or to relabel one (labels cannot change: scaleset #140).
// Refused while box-listener.service serves one of them (deleteGuard).
func deleteSets(p Paths) error {
	config, err := LoadConfig(p.Config)
	if err != nil {
		return err
	}
	if why := deleteGuard(config, serviceActive, func() (Config, error) { return LoadConfig(liveConfig) }); why != "" {
		return errors.New(why)
	}
	tokens := installations(p.TokenDir, config.Repos, time.Now())
	for dir, token := range tokens {
		if token.Value == "" {
			return fmt.Errorf("no usable installation token in %s", dir)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	for _, repo := range config.Repos {
		token := tokens[tokenDir(p.TokenDir, repo)]
		sets, err := NewLiveSets(repo, token.Value, sourceHash)
		if err != nil {
			return err
		}
		for _, set := range config.Sets() {
			if set.Repo != repo {
				continue
			}
			if err := sets.Delete(ctx, set.Name, config.RunnerGroup); err != nil {
				return fmt.Errorf("%s: %w", set.Name, err)
			}
			fmt.Printf("deleted %s (%s)\n", set.Name, repo)
		}
	}
	return nil
}

// Set at build time (install.sh apply): a digest of the sources, which install.sh check compares.
var sourceHash = "dev"

func env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func paths() Paths {
	runtime := os.Getenv("CI_LISTENER_RUNTIME")
	if runtime == "" {
		base := env("XDG_RUNTIME_DIR", fmt.Sprintf("/run/user/%d", os.Getuid()))
		runtime = filepath.Join(base, "box-listener")
	}
	return Paths{
		Config:   filepath.Join(env("CI_RUNNER_DIR", "/opt/ci-runner"), "config.env"),
		Spool:    env("CI_RUNNER_SPOOL", "/var/lib/ci-runner"),
		Runtime:  runtime,
		TokenDir: env("CI_APP_TOKEN_DIR", "/run/ci-runner-app"),
	}
}

func main() {
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{
		// The journal stamps every line.
		ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
			if a.Key == slog.TimeKey {
				return slog.Attr{}
			}
			return a
		},
	}))
	p := paths()
	if config, err := LoadConfig(p.Config); err == nil {
		if err := os.Setenv("CI_PERSONAL_LOGIN", config.Personal); err != nil {
			log.Error("personal login", "err", err)
			os.Exit(78)
		}
	}
	switch {
	case len(os.Args) > 1 && os.Args[1] == "--version":
		fmt.Println(sourceHash)
		return
	case len(os.Args) == 3 && os.Args[1] == "--check-access":
		cfg, err := LoadConfig(p.Config)
		if err == nil {
			err = cfg.Trust.validate()
		}
		if err == nil {
			api := NewLiveREST(p.TokenDir).(liveREST)
			err = api.exclusive(context.Background(), cfg.Trust, os.Args[2])
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	case len(os.Args) > 1 && os.Args[1] == "--check-config":
		path := p.Config
		if len(os.Args) > 2 {
			path = os.Args[2]
		}
		cfg, err := LoadConfig(path)
		if err == nil && len(cfg.Repos) > 0 {
			err = cfg.Trust.validate()
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			os.Exit(1)
		}
		return
	case len(os.Args) > 1 && os.Args[1] == "--delete-sets":
		if err := deleteSets(p); err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			os.Exit(1)
		}
		return
	case len(os.Args) > 1:
		fmt.Fprintln(os.Stderr, "usage: box-listener [--check-config [FILE] | --version | --delete-sets]")
		os.Exit(2)
	}

	host, _ := os.Hostname()
	api := NewLiveREST(p.TokenDir).(liveREST)
	s := &Service{
		Authorize: api.authorize,
		Paths:     p,
		Log:       log,
		Now:       time.Now,
		NewSets:   func(repo, token string) (Sets, error) { return NewLiveSets(repo, token, sourceHash) },
		REST:      api,
		Owner:     "box-listener@" + host,
	}
	if err := s.Init(); err != nil {
		// 78 (EX_CONFIG): the unit does not restart it (RestartPreventExitStatus); fix, then start.
		log.Error("config refused: not starting", "err", err)
		os.Exit(78)
	}
	if err := s.config.Trust.validate(); err != nil {
		log.Error("missing trust policy", "err", err)
		os.Exit(78)
	}
	if len(s.config.ListenerSlots) == 0 || len(s.config.Repos) == 0 {
		log.Info("no CI_LISTENER_SLOTS or CI_LISTENER_REPOS: nothing to listen for")
		if err := s.Retire(); err != nil {
			log.Warn("removing queue.json failed", "err", err)
		}
		return
	}
	// SIGTERM (systemd's stop) closes every session, so a restart opens new ones at once (a
	// SIGKILL leaves them: GitHub answers 409 for about two minutes, which `listen` waits out).
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	if err := s.Run(ctx); err != nil {
		log.Error("saving the state failed", "err", err)
		os.Exit(1)
	}
	log.Info("stopped: sessions closed")
}
