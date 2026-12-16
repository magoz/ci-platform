module box/ci-runner/listener

go 1.26

require github.com/actions/scaleset v0.5.0

require (
	github.com/golang-jwt/jwt/v5 v5.3.1 // indirect
	github.com/google/uuid v1.6.0 // indirect
)

// The SDK at a7e9c70, vendored with its go directive lowered (third_party/scaleset/README.md).
replace github.com/actions/scaleset => ./third_party/scaleset
