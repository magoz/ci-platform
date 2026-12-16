//go:build proof

package main

import (
	"os"
	"sync"
)

// A proof build (`go build -tags proof`, ci-runner/listener/proof): BOX_LISTENER_DROP_STARTED
// names a job display name whose first JobStarted is dropped, as if the message were lost.
func init() {
	proofNoRESTTruth = os.Getenv("BOX_LISTENER_PROOF_CONTROL") == "1"
	name := os.Getenv("BOX_LISTENER_DROP_STARTED")
	var once sync.Once
	dropped = func(job string) bool {
		hit := false
		if name != "" && job == name {
			once.Do(func() { hit = true })
		}
		return hit
	}
}
