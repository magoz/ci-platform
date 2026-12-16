# actions/scaleset (vendored)

`github.com/actions/scaleset` at commit `a7e9c70a89781341d40d212a16111335165af37d` ("Handle job
messages for untracked runners in dockerscaleset (#151)", 2026-11-25), MIT ([LICENSE](LICENSE)): the
root package and `listener/`, library files only (no tests, examples, internal packages or tools).

Every file below is upstream's, byte for byte: its SHA-256 at a7e9c70 (`sha256sum`, from this
folder; `ci-runner/test` checks them). Two files differ from upstream: `go.mod` (upstream's
`fa428b27988ff26e9ebce63aad8d3fd1e25accf8a2ba9aca440b71ff60aec745`: `go 1.27.3` and its whole tool
set; here `go 1.26`, Box's Go being 1.26.8, and only what these files import, `jwt/v5` and
`uuid`) and this README, which upstream does not have here.

<!-- manifest -->

```text
2510b446bc1f0cf9702453075d20cd88631e20e5642658edb7325d9c1eb534f7  LICENSE
6fcb8a04abc568f320898e00781dd2cf17ad2c1287856942f6ad4ceaf9e0b4c5  client.go
188e533cd0135fff7db868acfa69fbb143d0e0205a2383e157208d6900535171  common_client.go
0523a5302fdcba40aa681fedc906a4f69f4d4ccfcf55127ff96d467637ca3173  config.go
5d7dff8e9f99cedcc0c35f88071f4102c509c10f07b82bc7e889c9f6b3df5e03  errors.go
9d581a1a13e143785d461093ab6c947c4bf493364ac956d8e22bc52dc859b818  http_client.go
1e4ac12f3a45c991357b4feaf0d7108bc1bd7e0fa601b22483c5b7a908588017  jwt_provider.go
bb31df60f14990fdde0448aa71316a7e33f48eaa120a440e309573b0ec0c1f2e  listener/listener.go
e7eafae88c66746f8c01aa3f6f1ac061946960dd4aba1eff4a46a7dcb8e49a08  session_client.go
66cbf915fe9251ba28c2effa6f72d1c4155679720b696f838d77e6af144f73c5  types.go
```

<!-- /manifest -->

To update: check out the new commit, copy its non-test `*.go` files of the root and `listener/`
here, keep this `go.mod` (its requirements at the upstream versions), write the new manifest
(`sha256sum` of the copied files, from the upstream checkout), then `go mod tidy && go test ./...`
in `ci-runner/listener`.
