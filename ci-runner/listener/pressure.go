package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type pressure struct {
	CPU         float64 `json:"cpu"`
	Memory      float64 `json:"memory"`
	IO          float64 `json:"io"`
	SliceIO     float64 `json:"sliceIO"`
	SliceMemory float64 `json:"sliceMemory"`
	ResidentMiB int     `json:"residentMiB"`
	High        uint64  `json:"high"`
	Missing     bool    `json:"missing,omitempty"`
}

func samplePressure(slice string) pressure {
	var p pressure
	read := func(path string, sustained bool) float64 {
		data, err := os.ReadFile(path)
		var short, minute float64
		if err == nil {
			if _, err := fmt.Sscanf(string(data), "some avg10=%f avg60=%f", &short, &minute); err == nil {
				if sustained {
					return short
				}
				return max(short, minute)
			}
		}
		p.Missing = true
		return 0
	}
	p.CPU = read("/proc/pressure/cpu", false)
	p.Memory = read("/proc/pressure/memory", false)
	p.IO = read("/proc/pressure/io", false)
	if slice != "" {
		p.SliceIO = read(filepath.Join(slice, "io.pressure"), true)
		p.SliceMemory = read(filepath.Join(slice, "memory.pressure"), true)
		data, err := os.ReadFile(filepath.Join(slice, "memory.current"))
		resident, parse := strconv.ParseUint(strings.TrimSpace(string(data)), 10, 64)
		// Exclude inactive file cache. A warm cache must not close admission
		// forever after the last job has left.
		stats, statErr := os.ReadFile(filepath.Join(slice, "memory.stat"))
		var inactive uint64
		found := false
		for line := range strings.SplitSeq(string(stats), "\n") {
			if _, err := fmt.Sscanf(line, "inactive_file %d", &inactive); err == nil {
				found = true
				break
			}
		}
		p.ResidentMiB = int((resident - min(resident, inactive)) >> 20)
		events, e := os.ReadFile(filepath.Join(slice, "memory.events"))
		var low uint64
		_, high := fmt.Sscanf(string(events), "low %d\nhigh %d", &low, &p.High)
		p.Missing = p.Missing || err != nil || parse != nil || e != nil || high != nil || statErr != nil || !found
	}
	return p
}

// Hard stop before proportional reductions. A missing reading blocks new work,
// but can never justify stopping a job.
func (p pressure) paused() bool {
	return p.Missing || p.Memory >= 30 || p.IO >= 60 || p.SliceMemory >= 30 || p.SliceIO >= 60
}

func (p pressure) limit(c Config) Config {
	if c.Slice != "" && p.paused() {
		c.Heavy, c.Light, c.Tail, c.GateReserve = 0, 0, 0, 0
		return c
	}
	div := 1
	switch {
	case p.Memory >= 30 || p.CPU >= 75:
		div = 4
	case p.Memory >= 15 || p.CPU >= 45:
		div = 2
	default:
		return c
	}
	scale := func(n int) int { return (n + div - 1) / div }
	normal := c.NormalCap()
	c.Heavy, c.Light, c.Tail = scale(c.Heavy), scale(c.Light), scale(c.Tail)
	c.GateReserve = min(scale(c.GateReserve), c.Heavy-min(1, normal))
	return c
}
