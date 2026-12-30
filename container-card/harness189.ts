import "../../common/util-common";
import { createApp, defineComponent, h } from "vue";
import { createRouter, createWebHashHistory } from "vue-router";
import { i18n } from "./i18n";
import { FontAwesomeIcon } from "./icon.js";
import "bootstrap";
import "@fontsource-variable/inter";
import "@fontsource/jetbrains-mono";
import "./styles/main.scss";
import Container from "./components/Container.vue";

const q = new URLSearchParams(location.search);
document.body.classList.add(q.get("theme") ?? "dark");
const scenario = q.get("scenario") ?? "worst";

const LONG_NAME = "demo-service-with-an-extremely-long-container-name-that-keeps-going-and-going";
const LONG_IMAGE = "registry.example.invalid:5000/some-organisation/some-very-long-repository-name/sub-component-image-name:2026.12.29-build.123456-rc.1-amd64-extra-long-tag";
const PORTS = [ "8080:80", "8443:443", "127.0.0.1:9090:9090", "5432:5432/tcp", "6379:6379", "3000-3010:3000-3010", "53:53/udp", "1883:1883", "9001:9001" ];

const defs : any = {
    worst: { name: LONG_NAME, image: LONG_IMAGE, ports: PORTS, state: "running", status: "running", st: { service: LONG_NAME, status: "update" }, on: true },
    normal: { name: "web", image: "nginx:1.27", ports: [ "8080:80" ], state: "running", status: "running", st: { service: "web", status: "update" }, on: true },
    stopped: { name: LONG_NAME, image: LONG_IMAGE, ports: PORTS, state: "exited", status: "exited", st: { service: LONG_NAME, status: "unknown", reason: "registry did not answer, a rather long explanatory reason text that goes on" }, on: false },
};
const d = defs[scenario];
const other = { image: "postgres:16", ports: [ "5432:5432" ] };

const Mid = defineComponent({ render() { return h("div", this.$slots.default?.()); } });

const Outer = defineComponent({
    data() {
        const mk = (x : any) => ({ image: x.image, ports: x.ports });
        const s : any = { [d.name]: mk(d), db: mk(other) };
        return { isMobile: false, info: { primaryHostname: "demo.example.invalid" }, single: { stack: { name: "demo-blog" }, jsonConfig: { services: s }, envsubstJSONConfig: { services: s }, endpoint: "" } };
    },
    computed: {
        stack() { return this.single.stack; },
        jsonConfig() { return this.single.jsonConfig; },
        envsubstJSONConfig() { return this.single.envsubstJSONConfig; },
        endpoint() { return ""; },
    },
    render() {
        // Same grid as Dashboard.vue > Compose.vue
        return h("main", [ h("div", { class: "container-fluid" }, [ h("div", { class: "row" }, [
            h("div", { class: "col-12 col-md-3 col-xl-2" }, [ h("div", { class: "shadow-box", style: "height:60px" }, "list") ]),
            h("div", { class: "col-12 col-md-8 col-xl-9 mb-3" }, [ h("div", { class: "row" }, [ h("div", { class: "col-lg-6", id: "cards" }, [
                h("h4", { class: "mb-3" }, "Containers"),
                h(Mid, null, { default: () => [
                    h(Container, { name: d.name, serviceStatus: [ { name: "x-1", status: d.status, state: d.state } ], dockerStats: {}, autoUpdateEnabled: true, autoUpdateOn: d.on, updateStatus: d.st }),
                    h(Container, { name: "db", serviceStatus: [ { name: "db-1", status: "running", state: "running" } ], dockerStats: {}, autoUpdateEnabled: true, autoUpdateOn: false, updateStatus: { service: "db", status: "current" } }),
                ] }),
            ]) ]) ]),
        ]) ]) ]);
    },
});

const router = createRouter({ history: createWebHashHistory(), routes: [ { path: "/", component: { render: () => h("div") } }, { path: "/:pathMatch(.*)*", component: { render: () => h("div") } } ] });
const app = createApp(Outer);
app.use(router); app.use(i18n);
app.component("FontAwesomeIcon", FontAwesomeIcon);
app.mount("#app");
