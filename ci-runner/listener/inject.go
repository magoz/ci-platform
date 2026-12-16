package main

// dropped: whether a JobStarted of this job is dropped, a missed message injected for the proofs.
// Always false but in a proof build (`-tags proof`, inject_proof.go).
var dropped = func(string) bool { return false }

// proofNoRESTTruth: the proofs' control (`-tags proof`, BOX_LISTENER_PROOF_CONTROL=1): the listener
// as before M1, a job GitHub says runs never marked running from REST and a busy runner timed out
// all the same, so a missed JobStarted shows what it cost. Always false but in a proof build.
var proofNoRESTTruth = false
