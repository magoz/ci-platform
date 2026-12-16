// A stand-in for `merge-queue`, for `smoke.test.ts`: prints its version, then serves the way `MODE`
// says (`exit`: says why and exits 3 before it answers; `good`: answers as `merge-queue` would,
// echoing its nonce; `nostatus`: as `good`, but `merge-queue status` prints no status; otherwise it
// answers with another nonce). Plain Bun: a test fixture, not Effect code.
const [command, , port, , nonce] = process.argv.slice(2)

const version = '9.9.9+test'

const status = { version, updatedAt: 0, github: { used: 0, budget: 1500 }, queues: [] }

if (command === '--version') {
  console.log(`merge-queue v${version}`)
} else if (command === 'status') {
  if (process.env.MODE !== 'nostatus') console.log(JSON.stringify(status))
} else if (process.env.MODE === 'exit') {
  console.error('the state folder is locked')
  process.exit(3)
} else {
  const own = process.env.MODE === 'good' || process.env.MODE === 'nostatus'

  Bun.serve({
    hostname: '127.0.0.1',
    port: Number(port),
    fetch: request => {
      if (new URL(request.url).pathname === '/api/status') {
        return process.env.MODE === 'nostatus'
          ? new Response('no', { status: 404 })
          : Response.json(status)
      }

      return Response.json({ ok: true, version, nonce: own ? nonce : 'someone-else' })
    }
  })
}
