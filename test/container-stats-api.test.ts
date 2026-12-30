import { test } from "node:test";
import assert from "node:assert/strict";
import { dockerEndpoint, statsRequestPath } from "../backend/container-stats";

test("dockerEndpoint: default socket, unix:// and tcp:// DOCKER_HOST, anything else is unsupported", () => {
    assert.deepEqual(dockerEndpoint(undefined), { socketPath: "/var/run/docker.sock" });
    assert.deepEqual(dockerEndpoint(""), { socketPath: "/var/run/docker.sock" });
    assert.deepEqual(dockerEndpoint("unix:///run/user/1000/docker.sock"), { socketPath: "/run/user/1000/docker.sock" });
    assert.deepEqual(dockerEndpoint("tcp://10.0.0.5:2375"), { host: "10.0.0.5",
        port: 2375 });
    assert.equal(dockerEndpoint("ssh://user@host"), null);
});

test("statsRequestPath: read-only stats GET with the container name encoded", () => {
    assert.equal(statsRequestPath("my-stack-web-1"), "/containers/my-stack-web-1/stats?stream=false");
    assert.equal(statsRequestPath("a/b ../c"), "/containers/a%2Fb%20..%2Fc/stats?stream=false");
});
