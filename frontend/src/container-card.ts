/** Pure view logic of the container card, so it can be tested without a browser. */

export interface ImageLabel {
    kind : "image" | "built" | "both" | "unknown";
    /** Main text: "nginx:1.27", "nginx", "Built from ./app", "-" */
    text : string;
    /** Second part shown after the text for an image that is also built locally */
    note : string;
    /** Hover text with the full values */
    title : string;
    /** Image tag or digest, for the tag badge, or "" */
    tag : string;
    /** Icon to show before the text, or "" */
    icon : "" | "hammer" | "code-branch";
}

/** Split an image reference into name and tag/digest. A registry port ("host:5000/app") is not a tag. */
export function splitImage(image : string) : { name : string, tag : string } {
    const ref = image.trim();
    const at = ref.indexOf("@");
    if (at >= 0) {
        const digest = ref.slice(at + 1);
        const short = digest.includes(":") ? digest.split(":")[0] + ":" + digest.split(":")[1].slice(0, 12) : digest.slice(0, 12);
        const before = ref.slice(0, at);
        const colon = before.lastIndexOf(":");
        const hasTag = colon > before.lastIndexOf("/");
        return { name: hasTag ? before.slice(0, colon) : before,
            tag: hasTag ? `${before.slice(colon + 1)}@${short}` : short };
    }
    const colon = ref.lastIndexOf(":");
    if (colon > ref.lastIndexOf("/")) {
        return { name: ref.slice(0, colon),
            tag: ref.slice(colon + 1) };
    }
    return { name: ref,
        tag: "" };
}

function buildInfo(build : unknown) : { context : string, dockerfile : string } | null {
    if (typeof build === "string") {
        return build.trim() ? { context: build.trim(),
            dockerfile: "" } : null;
    }
    if (build && typeof build === "object") {
        const b = build as { context? : unknown, dockerfile? : unknown };
        return { context: typeof b.context === "string" && b.context.trim() ? b.context.trim() : ".",
            dockerfile: typeof b.dockerfile === "string" ? b.dockerfile : "" };
    }
    return null;
}

/** Shorten a long build context to its last two path parts, keeping a "./" prefix. */
export function shortContext(context : string) : string {
    if (context.length <= 28) {
        return context;
    }
    const parts = context.split("/").filter(Boolean);
    return ".../" + parts.slice(-2).join("/");
}

/** What the card shows where the image name and tag go. Never a bare ":". */
export function imageLabel(service : { image? : unknown, build? : unknown } | null | undefined, opts : { gitBuilt? : boolean } = {}) : ImageLabel {
    let image = typeof service?.image === "string" ? service.image.trim() : "";
    // ":tag" or ":" has no name: treat as no image rather than showing a bare colon
    if (image && !splitImage(image).name.replace(/[:@/]/g, "")) {
        image = "";
    }
    const build = buildInfo(service?.build);
    const icon = opts.gitBuilt ? "code-branch" : "hammer";
    const buildTitle = build ? `Build context: ${build.context}${build.dockerfile ? `, Dockerfile: ${build.dockerfile}` : ""}` : "";

    if (image) {
        const { name, tag } = splitImage(image);
        const text = name || image;
        if (build) {
            return { kind: "both",
                text,
                note: "built locally",
                title: `${image} (built locally). ${buildTitle}`,
                tag,
                icon };
        }
        return { kind: "image",
            text,
            note: "",
            title: image,
            tag,
            icon: "" };
    }
    if (build) {
        return { kind: "built",
            text: `Built from ${shortContext(build.context)}`,
            note: "",
            title: buildTitle + (opts.gitBuilt ? " (git repo)" : ""),
            tag: "",
            icon };
    }
    return { kind: "unknown",
        text: "-",
        note: "",
        title: "No image or build in the compose file",
        tag: "",
        icon: "" };
}

export interface CardActions {
    start : boolean;
    restart : boolean;
    stop : boolean;
    bash : boolean;
    update : boolean;
    autoUpdate : boolean;
}

/**
 * Which buttons a container card shows. The same for every card, whatever the number of containers in the stack:
 * start when stopped, restart and stop when running, bash when running, Update (always; enabled only when an update
 * is available) and the Auto update toggle while the global switch is on.
 */
export function cardActions(state : { isRunning : boolean, autoUpdateEnabled : boolean }, _serviceCount? : number) : CardActions {
    return {
        start: !state.isRunning,
        restart: state.isRunning,
        stop: state.isRunning,
        bash: state.isRunning,
        update: true,
        autoUpdate: state.autoUpdateEnabled,
    };
}
