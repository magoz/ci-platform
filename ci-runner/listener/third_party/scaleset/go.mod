// github.com/actions/scaleset at a7e9c70 (2026-11-25, main: v0.5.0 and five fixes), its library
// files only (no tests, examples or tools), MIT (LICENSE). The go directive is lowered from 1.27.3
// to 1.26 (Box's Go is 1.26.8; the spike built it so). Update: README.md here.
module github.com/actions/scaleset

go 1.26

require (
	github.com/golang-jwt/jwt/v5 v5.3.1
	github.com/google/uuid v1.6.0
)
