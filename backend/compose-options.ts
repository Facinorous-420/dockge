/**
 * The `docker` arguments for a compose command of a stack: `compose [--env-file ...] <command> ...`.
 * One function for the manual Update button and for auto update, so both run the same compose command.
 * `globalEnv` = stacks/global.env exists; `stackEnv` = the stack has its own .env (only used with global.env).
 */
export function composeOptions(command : string, extraOptions : string[], env : { globalEnv : boolean, stackEnv : boolean }) : string[] {
    const options = [ "compose", command, ...extraOptions ];
    if (env.globalEnv) {
        if (env.stackEnv) {
            options.splice(1, 0, "--env-file", "./.env");
        }
        options.splice(1, 0, "--env-file", "../global.env");
    }
    return options;
}
