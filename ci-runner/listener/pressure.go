package main

import (
	"fmt"
	"os"
)

type pressure struct {
	CPU    float64 `json:"cpu"`
	Memory float64 `json:"memory"`
}

func samplePressure() pressure {
	read := func(name string) float64 {
		data, err := os.ReadFile("/proc/pressure/" + name)
		var short, minute float64
		if err == nil {
			if _, err := fmt.Sscanf(string(data), "some avg10=%f avg60=%f", &short, &minute); err == nil {
				return max(short, minute)
			}
		}
		return 0
	}
	return pressure{CPU: read("cpu"), Memory: read("memory")}
}

// PSI measures stalled work, not utilization. Keep a lane for each kind of
// work, including a non-reserved heavy slot. Never evict existing runners.
func (p pressure) limit(c Config) Config {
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
