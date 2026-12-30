/**
 * The environment every docker/compose child gets. The UI terminal (node-pty) and the headless
 * auto update both use this one function, so a build that works from the Update button runs with
 * the same PATH, DOCKER_HOST, COMPOSE_* and BUILDKIT_* variables when auto update runs it.
 */
export function commandEnv(base : NodeJS.ProcessEnv = process.env) : Record<string, string> {
    const env : Record<string, string> = {};
    for (const [ k, v ] of Object.entries(base)) {
        if (v !== undefined) {
            env[k] = v;
        }
    }
    return env;
}
