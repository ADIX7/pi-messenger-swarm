import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Point every test run at the committed test agent directory so tests never
// read live configuration from ~/.pi/agent (e.g. pi-swarm-policy.json).
// getAgentDir() reads PI_CODING_AGENT_DIR on every call (the SDK documents
// it as "do not cache at module load"), and setupFiles run before test
// modules are imported, so this takes effect for the whole suite.
//
// Tests that need agent-dir content (policy files, etc.) override
// PI_CODING_AGENT_DIR with a temp directory per test and restore it in
// afterEach — see tests/agent-dir/README.md.
const testAgentDir = fileURLToPath(new URL('./tests/agent-dir', import.meta.url));
mkdirSync(testAgentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = testAgentDir;
