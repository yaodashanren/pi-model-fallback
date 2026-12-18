export function getAgentDir(): string {
	return process.env.PI_MODEL_FALLBACK_TEST_DIR ?? "/tmp";
}
