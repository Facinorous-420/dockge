import { test } from "node:test";
import assert from "node:assert/strict";
import yaml from "yaml";
import { cardActions, imageLabel, splitImage } from "../frontend/src/container-card";

const OWNER_COMPOSE = `
services:
  app:
    container_name: cloudchain-app
    # A very long comment line inside the service block, describing why this is built from the repo and not pulled from a registry, with: colons, "quotes" and #hashes
    build:
      context: ./app
      # another long comment: the Dockerfile lives next to the sources and is not named Dockerfile.prod
      dockerfile: Dockerfile
    user: \${PUID:-1000}:\${PGID:-1000}
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:16
`;

test("owner compose with long comments parses, and the built service shows where it comes from, not ':'", () => {
    const app = yaml.parse(OWNER_COMPOSE).services.app;
    const label = imageLabel(app, { gitBuilt: false });
    assert.equal(label.kind, "built");
    assert.equal(label.text, "Built from ./app");
    assert.match(label.title, /Build context: \.\/app, Dockerfile: Dockerfile/);
    assert.equal(label.icon, "hammer");
    assert.equal(label.tag, "");
});

test("git-built service gets the branch icon", () => {
    assert.equal(imageLabel({ build: "./app" }, { gitBuilt: true }).icon, "code-branch");
});

test("build as a string and build without context both work", () => {
    assert.equal(imageLabel({ build: "./app" }).text, "Built from ./app");
    assert.equal(imageLabel({ build: { dockerfile: "D" } }).text, "Built from .");
});

test("image and build together: image name plus a built locally note", () => {
    const l = imageLabel({ image: "ghcr.io/x/app:2",
        build: { context: "./app" } });
    assert.equal(l.kind, "both");
    assert.equal(l.text, "ghcr.io/x/app");
    assert.equal(l.tag, "2");
    assert.equal(l.note, "built locally");
});

test("image without tag shows the image only; registry port is not a tag; digest is shortened", () => {
    assert.deepEqual(splitImage("nginx"), { name: "nginx",
        tag: "" });
    assert.deepEqual(splitImage("localhost:5000/app"), { name: "localhost:5000/app",
        tag: "" });
    assert.deepEqual(splitImage("localhost:5000/app:v1"), { name: "localhost:5000/app",
        tag: "v1" });
    const d = splitImage("nginx@sha256:" + "a".repeat(64));
    assert.equal(d.name, "nginx");
    assert.equal(d.tag, "sha256:aaaaaaaaaaaa");
    assert.equal(imageLabel({ image: "nginx" }).tag, "");
});

test("empty or unknown value is a dash, never ':'", () => {
    for (const s of [ null, undefined, {}, { image: "" }, { image: "  " }, { build: "" }, { image: 5 }]) {
        const l = imageLabel(s as never);
        assert.equal(l.text, "-");
        assert.equal(l.kind, "unknown");
    }
});

test("no label text is ever a bare colon", () => {
    for (const s of [{}, { image: ":" }, { image: ":latest" }, { build: "./a" }, { image: "a",
        build: "." }]) {
        const l = imageLabel(s as never);
        assert.notEqual(l.text.trim(), ":");
        assert.ok(l.text.length > 0);
    }
});

test("long build context is shortened, full value in the tooltip", () => {
    const l = imageLabel({ build: { context: "./very/long/path/to/some/service/app",
        dockerfile: "D" } });
    assert.match(l.text, /^Built from \.\.\.\/service\/app$/);
    assert.match(l.title, /very\/long\/path/);
});

test("every card shows the same buttons for 1, 2 and many containers", () => {
    for (const isRunning of [ true, false ]) {
        for (const autoUpdateEnabled of [ true, false ]) {
            const one = cardActions({ isRunning,
                autoUpdateEnabled }, 1);
            assert.deepEqual(cardActions({ isRunning,
                autoUpdateEnabled }, 2), one);
            assert.deepEqual(cardActions({ isRunning,
                autoUpdateEnabled }, 25), one);
            assert.equal(one.update, true);
            assert.equal(one.autoUpdate, autoUpdateEnabled);
        }
    }
    const running = cardActions({ isRunning: true,
        autoUpdateEnabled: true }, 1);
    assert.deepEqual([ running.start, running.restart, running.stop, running.bash ], [ false, true, true, true ]);
    const stopped = cardActions({ isRunning: false,
        autoUpdateEnabled: true }, 1);
    assert.deepEqual([ stopped.start, stopped.restart, stopped.stop, stopped.bash ], [ true, false, false, false ]);
});

test("tag and digest together keep the tag: nginx:1.27@sha256:aaaaaaaaaaaa", () => {
    const d = splitImage("nginx:1.27@sha256:" + "a".repeat(64));
    assert.equal(d.name, "nginx");
    assert.equal(d.tag, "1.27@sha256:aaaaaaaaaaaa");
    const r = splitImage("localhost:5000/app:v1@sha256:" + "b".repeat(64));
    assert.equal(r.name, "localhost:5000/app");
    assert.equal(r.tag, "v1@sha256:bbbbbbbbbbbb");
});
