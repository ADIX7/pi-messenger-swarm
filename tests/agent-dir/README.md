# Test agent directory

This directory is the default `PI_CODING_AGENT_DIR` for the test suite.
`vitest.setup.ts` points every test run here so tests never read live
configuration from `~/.pi/agent` (notably `pi-swarm-policy.json`, which
would otherwise make policy-dependent spawns fail or behave differently
depending on the machine running the suite).

Rules:

- **Tests must not write into this directory.** It is committed to git;
  anything written here shows up as a dirty working tree.
- Tests that need a policy (or other agent-dir content) must set
  `PI_CODING_AGENT_DIR` to a fresh temp directory for the duration of the
  test, then restore it — see `tests/swarm/model-policy.test.ts` for the
  established pattern.
- No `pi-swarm-policy.json` lives here on purpose: absent config means
  the swarm model policy is pass-through, which is the default the
  spawn tests expect.
