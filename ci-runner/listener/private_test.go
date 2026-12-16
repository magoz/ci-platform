package main

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestPrivateAdmission(t *testing.T) {
	dir, err := os.MkdirTemp("", "slot")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	spool := Spool{Answers: dir, Requests: t.TempDir()}
	socket, err := net.Listen("unix", filepath.Join(dir, "private-"+nonceA))
	if err != nil {
		t.Fatal(err)
	}
	defer socket.Close()
	config := Config{Heavy: 2, GateReserve: 1}
	waiting := map[int]string{15: nonceA, 16: nonceB}
	service := &Service{ledger: &Ledger{}, spool: spool}
	service.privateCapacity(config, []int{15, 16}, waiting, []Mint{{Slot: 15, Set: SetRef{Class: Normal}}})
	if service.privateSlot != 0 {
		t.Fatal("private job borrowed the gate reserve")
	}
	service.privateCapacity(config, []int{15, 16}, waiting, []Mint{{Slot: 15, Set: SetRef{Class: Gate}}})
	if service.privateSlot != 16 || !spool.Answered(16, nonceB) {
		t.Fatal("missing private answer")
	}
	restarted := &Service{ledger: &Ledger{}, spool: spool}
	delete(waiting, 16)
	restarted.privateCapacity(config, []int{15}, waiting, nil)
	budget, free := restarted.budget(config, []int{15, 16})
	if budget.Heavy != 1 || budget.NormalCap() != 0 || len(free) != 1 || free[0] != 15 {
		t.Fatal("lost reservation after restart")
	}
	waiting[16] = nonceA
	restarted.privateCapacity(config, []int{15, 16}, waiting, nil)
	if restarted.privateSlot != 0 {
		t.Fatal("fresh nonce did not release slot")
	}
}
