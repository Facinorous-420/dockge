<template>
    <div class="shadow-box big-padding mb-3 container">
        <div class="card-main">
            <div class="card-info">
                <div class="card-head">
                    <h4 class="card-name" :title="name">{{ name }}</h4>
                    <span
                        v-if="!isEditMode"
                        class="card-status"
                        :class="statusClass"
                        :title="statusLine"
                        data-testid="card-status"
                    >{{ statusLine }}</span>
                </div>

                <!-- Live numbers: CPU ring, memory, and cumulative disk / network totals. Dashes while stopped or without a sample. -->
                <div v-if="!isEditMode" class="card-stats" data-testid="card-stats">
                    <div
                        class="ring"
                        :class="'lvl-' + view.cpuLevel"
                        role="img"
                        :aria-label="view.cpuLabel"
                        :title="cpuTitle"
                        data-testid="cpu-ring"
                    >
                        <svg viewBox="0 0 40 40" aria-hidden="true" focusable="false">
                            <circle class="ring-track" cx="20" cy="20" r="17" />
                            <circle
                                v-if="view.arc.visible"
                                class="ring-arc"
                                cx="20"
                                cy="20"
                                r="17"
                                :stroke-dasharray="view.arc.dash + ' ' + view.arc.circumference"
                                :transform="'rotate(' + view.arc.rotate + ' 20 20)'"
                            />
                        </svg>
                        <span class="ring-text" aria-hidden="true">{{ view.cpuText }}</span>
                        <span v-if="view.cpuLevel === 'warning' || view.cpuLevel === 'danger'" class="ring-flag" aria-hidden="true">!</span>
                    </div>

                    <div class="mem" :title="memTitle" data-testid="mem">
                        <span class="lbl">{{ $t("memoryLabel") }}</span>
                        <span class="val"><b>{{ view.mem.value }}</b><small>{{ view.mem.unit }}</small></span>
                        <span
                            v-if="view.memFraction !== null"
                            class="membar"
                            role="progressbar"
                            aria-valuemin="0"
                            aria-valuemax="100"
                            :aria-valuenow="Math.round(view.memFraction * 100)"
                            :aria-label="memTitle"
                            data-testid="mem-bar"
                        ><span class="fill" :style="{ width: Math.round(view.memFraction * 100) + '%' }"></span></span>
                    </div>

                    <div class="io" :title="$t('statsTotalSinceStart')" data-testid="io">
                        <span class="io-cell" :aria-label="$t('statsDiskRead') + ' ' + ioText(view.read)" :title="$t('statsDiskRead') + ' (' + $t('statsTotalSinceStart') + ')'"><i class="glyph" aria-hidden="true">R</i><b>{{ view.read.value }}</b><small>{{ view.read.unit }}</small></span>
                        <span class="io-cell" :aria-label="$t('statsDiskWrite') + ' ' + ioText(view.write)" :title="$t('statsDiskWrite') + ' (' + $t('statsTotalSinceStart') + ')'"><i class="glyph" aria-hidden="true">W</i><b>{{ view.write.value }}</b><small>{{ view.write.unit }}</small></span>
                        <span class="io-cell" :aria-label="$t('statsNetSent') + ' ' + ioText(view.tx)" :title="$t('statsNetSent') + ' (' + $t('statsTotalSinceStart') + ')'"><i class="glyph" aria-hidden="true">&uarr;</i><b>{{ view.tx.value }}</b><small>{{ view.tx.unit }}</small></span>
                        <span class="io-cell" :aria-label="$t('statsNetReceived') + ' ' + ioText(view.rx)" :title="$t('statsNetReceived') + ' (' + $t('statsTotalSinceStart') + ')'"><i class="glyph" aria-hidden="true">&darr;</i><b>{{ view.rx.value }}</b><small>{{ view.rx.unit }}</small></span>
                    </div>
                </div>

                <!-- One compact line: image, ports, update badge. Wraps instead of widening the card. -->
                <div class="card-meta">
                    <div class="image" :class="'image-' + label.kind" :title="label.title" data-testid="image-label">
                        <font-awesome-icon v-if="label.icon" :icon="label.icon" class="image-icon" />
                        <span class="image-name">{{ label.text }}</span><span v-if="label.tag" class="image-sep">:</span><span v-if="label.tag" class="tag">{{ label.tag }}</span><span v-if="label.note" class="image-note">({{ label.note }})</span>
                    </div>
                    <template v-if="!isEditMode">
                        <a v-for="port in (ports ?? envsubstService.ports)" :key="port" :href="parsePort(port).url" target="_blank">
                            <span class="badge bg-secondary">{{ parsePort(port).display }}</span>
                        </a>
                        <span v-if="badge.kind !== 'none'" class="update-line" data-testid="update-status">
                            <span class="badge" :class="badge.kind === 'update' ? 'bg-warning text-dark' : 'bg-secondary'" :title="badge.tooltip">{{ updateStatusText }}</span>
                            <span v-if="badge.tooltip && badge.kind !== 'update'" class="form-text update-reason" :title="badge.tooltip">{{ badge.tooltip }}</span>
                        </span>
                    </template>
                </div>
            </div>
            <!-- Actions: one row below the info, wraps on narrow widths. Order: bash, start/restart/stop, update, auto update. -->
            <div v-if="!isEditMode" class="card-actions">
                <div class="function">
                    <router-link v-if="actions.bash" class="btn btn-normal" :to="terminalRouteLink" disabled="">
                        <font-awesome-icon icon="terminal" />
                        Bash
                    </router-link>
                    <button
                        v-if="actions.start"
                        class="btn btn-primary"
                        :disabled="processing"
                        @click="startService"
                    >
                        <font-awesome-icon icon="play" class="me-1" />
                        {{ $t("startStack") }}
                    </button>
                    <button
                        v-if="actions.restart"
                        class="btn btn-normal"
                        :disabled="processing"
                        @click="restartService"
                    >
                        <font-awesome-icon icon="rotate" class="me-1" />
                        {{ $t("restartStack") }}
                    </button>
                    <button
                        v-if="actions.stop"
                        class="btn btn-normal"
                        :disabled="processing"
                        @click="stopService"
                    >
                        <font-awesome-icon icon="stop" class="me-1" />
                        {{ $t("stopStack") }}
                    </button>
                    <!-- The hint sits on a wrapper: a disabled button has pointer-events: none, so a title on it would never show -->
                    <span
                        v-if="actions.update"
                        class="update-wrap"
                        :title="badge.kind !== 'update' ? $t('updateContainerNone') : gitBuilt ? $t('updateContainerGitHint') : $t('updateContainerHint')"
                        data-testid="update-container-wrap"
                    >
                        <button
                            class="btn btn-normal"
                            :disabled="processing || gitBuilt || badge.kind !== 'update'"
                            data-testid="update-container"
                            @click="updateService"
                        >
                            <font-awesome-icon icon="arrow-up" class="me-1" />
                            {{ $t("updateShort") }}
                        </button>
                    </span>
                    <button
                        v-if="actions.autoUpdate"
                        class="btn btn-normal auto-toggle"
                        :class="{ 'is-on': autoUpdateOn }"
                        :aria-pressed="autoUpdateOn"
                        :title="$t('autoUpdateContainerHint')"
                        data-testid="auto-update-toggle"
                        @click="$emit('set-auto-update', name, !autoUpdateOn)"
                    >
                        <span class="auto-dot" aria-hidden="true"></span>
                        {{ $t("autoUpdateShort") }}: {{ autoUpdateOn ? $t("On") : $t("Off") }}
                    </button>
                </div>
            </div>
        </div>

        <div v-if="isEditMode" class="mt-2">
            <button class="btn btn-normal me-2" @click="showConfig = !showConfig">
                <font-awesome-icon icon="edit" />
                {{ $t("Edit") }}
            </button>
            <button v-if="false" class="btn btn-normal me-2">Rename</button>
            <button class="btn btn-danger me-2" @click="remove">
                <font-awesome-icon icon="trash" />
                {{ $t("deleteContainer") }}
            </button>
        </div>

        <transition name="slide-fade" appear>
            <div v-if="isEditMode && showConfig" class="config mt-3">
                <!-- Image -->
                <div class="mb-4">
                    <label class="form-label">
                        {{ $t("dockerImage") }}
                    </label>
                    <div class="input-group mb-3">
                        <input
                            v-model="service.image"
                            class="form-control"
                            list="image-datalist"
                        />
                    </div>

                    <!-- TODO: Search online: https://hub.docker.com/api/content/v1/products/search?q=louislam%2Fuptime&source=community&page=1&page_size=4 -->
                    <datalist id="image-datalist">
                        <option value="louislam/uptime-kuma:1" />
                    </datalist>
                    <div class="form-text"></div>
                </div>

                <!-- Ports -->
                <div class="mb-4">
                    <label class="form-label">
                        {{ $tc("port", 2) }}
                    </label>
                    <ArrayInput name="ports" :display-name="$t('port')" placeholder="HOST:CONTAINER" />
                </div>

                <!-- Volumes -->
                <div class="mb-4">
                    <label class="form-label">
                        {{ $tc("volume", 2) }}
                    </label>
                    <ArrayInput name="volumes" :display-name="$t('volume')" placeholder="HOST:CONTAINER" />
                </div>

                <!-- Restart Policy -->
                <div class="mb-4">
                    <label class="form-label">
                        {{ $t("restartPolicy") }}
                    </label>
                    <select v-model="service.restart" class="form-select">
                        <option value="always">{{ $t("restartPolicyAlways") }}</option>
                        <option value="unless-stopped">{{ $t("restartPolicyUnlessStopped") }}</option>
                        <option value="on-failure">{{ $t("restartPolicyOnFailure") }}</option>
                        <option value="no">{{ $t("restartPolicyNo") }}</option>
                    </select>
                </div>

                <!-- Environment Variables -->
                <div class="mb-4">
                    <label class="form-label">
                        {{ $tc("environmentVariable", 2) }}
                    </label>
                    <ArrayInput name="environment" :display-name="$t('environmentVariable')" placeholder="KEY=VALUE" />
                </div>

                <!-- Container Name -->
                <div v-if="false" class="mb-4">
                    <label class="form-label">
                        {{ $t("containerName") }}
                    </label>
                    <div class="input-group mb-3">
                        <input
                            v-model="service.container_name"
                            class="form-control"
                        />
                    </div>
                    <div class="form-text"></div>
                </div>

                <!-- Network -->
                <div class="mb-4">
                    <label class="form-label">
                        {{ $tc("network", 2) }}
                    </label>

                    <div v-if="networkList.length === 0 && service.networks && service.networks.length > 0" class="text-warning mb-3">
                        {{ $t("NoNetworksAvailable") }}
                    </div>

                    <ArraySelect name="networks" :display-name="$t('network')" placeholder="Network Name" :options="networkList" />
                </div>

                <!-- Depends on -->
                <div class="mb-4">
                    <label class="form-label">
                        {{ $t("dependsOn") }}
                    </label>
                    <ArrayInput name="depends_on" :display-name="$t('dependsOn')" :placeholder="$t(`containerName`)" />
                </div>
            </div>
        </transition>
    </div>
</template>

<script>
import { defineComponent } from "vue";
import { FontAwesomeIcon } from "@fortawesome/vue-fontawesome";
import { parseDockerPort } from "../../../common/util-common";
import { containerBadge } from "../update-ui";
import { statsView } from "../../../common/container-stats";
import { cardActions, imageLabel } from "../container-card";

export default defineComponent({
    components: {
        FontAwesomeIcon,
    },
    props: {
        name: {
            type: String,
            required: true,
        },
        isEditMode: {
            type: Boolean,
            default: false,
        },
        first: {
            type: Boolean,
            default: false,
        },
        serviceStatus: {
            type: Object,
            default: null,
        },
        /** Live stats of the stack's running containers, by container name (null = no value) */
        containerStats: {
            type: Object,
            default: () => ({}),
        },
        processing: {
            type: Boolean,
            default: false,
        },
        autoUpdateEnabled: {
            type: Boolean,
            default: false,
        },
        autoUpdateOn: {
            type: Boolean,
            default: false,
        },
        updateStatus: {
            type: Object,
            default: null,
        },
        /** When the stack was last checked (ms), for the why tooltip */
        updateCheckedAt: {
            type: Number,
            default: null,
        },
        /** Built from a git repo: updating only this service is not offered */
        gitBuilt: {
            type: Boolean,
            default: false,
        },
    },
    emits: [
        "start-service",
        "stop-service",
        "restart-service",
        "set-auto-update",
        "update-service"
    ],
    data() {
        return {
            showConfig: false,
        };
    },
    computed: {

        networkList() {
            let list = [];
            for (const networkName in this.jsonObject.networks) {
                list.push(networkName);
            }
            return list;
        },

        badge() {
            return containerBadge(this.updateStatus, this.updateCheckedAt);
        },

        updateStatusText() {
            const map = {
                update: this.$t("updateAvailable"),
                local: this.$t("localBuild"),
                unknown: this.$t("updateCheckUnknown"),
                error: this.$t("updateCheckError"),
            };
            return map[this.badge.kind] ?? this.badge.kind;
        },

        bgStyle() {
            if (this.status === "running" || this.status === "healthy") {
                return "bg-primary";
            } else if (this.status === "unhealthy") {
                return "bg-danger";
            } else if (this.status === "starting") {
                return "bg-warning";
            } else {
                return "bg-secondary";
            }
        },

        terminalRouteLink() {
            if (this.endpoint) {
                return {
                    name: "containerTerminalEndpoint",
                    params: {
                        endpoint: this.endpoint,
                        stackName: this.stackName,
                        serviceName: this.name,
                        type: "bash",
                    },
                };
            } else {
                return {
                    name: "containerTerminal",
                    params: {
                        stackName: this.stackName,
                        serviceName: this.name,
                        type: "bash",
                    },
                };
            }
        },

        endpoint() {
            return this.$parent.$parent.endpoint;
        },

        stack() {
            return this.$parent.$parent.stack;
        },

        stackName() {
            return this.$parent.$parent.stack.name;
        },

        service() {
            if (!this.jsonObject.services[this.name]) {
                return {};
            }
            return this.jsonObject.services[this.name];
        },


        jsonObject() {
            return this.$parent.$parent.jsonConfig;
        },

        envsubstJSONConfig() {
            return this.$parent.$parent.envsubstJSONConfig;
        },

        envsubstService() {
            if (!this.envsubstJSONConfig.services[this.name]) {
                return {};
            }
            return this.envsubstJSONConfig.services[this.name];
        },

        /** What is shown where the image name and tag go (image, "Built from ./app", or a dash) */
        label() {
            return imageLabel(this.envsubstService, { gitBuilt: this.gitBuilt });
        },

        /** The same buttons on every card, whatever the number of containers in the stack */
        actions() {
            return cardActions({ isRunning: this.isRunning,
                autoUpdateEnabled: this.autoUpdateEnabled });
        },
        /** Display values of the CPU ring, memory and I/O grid; dashes unless running with a sample */
        view() {
            const first = this.serviceStatus?.[0];
            const sample = first ? this.containerStats?.[first.name] : null;
            return statsView(this.isRunning, sample);
        },

        /** Docker's own status text ("up 10 hours (healthy)"), falling back to the short status */
        statusLine() {
            const first = this.serviceStatus?.[0];
            if (!first) {
                return this.status;
            }
            return (first.statusText || first.status || "").toLowerCase();
        },

        statusClass() {
            if (this.status === "unhealthy") {
                return "is-bad";
            }
            if (this.status === "starting") {
                return "is-warn";
            }
            return "";
        },

        cpuTitle() {
            const level = this.view.cpuLevel;
            const note = level === "danger" ? ` (${this.$t("statsCpuVeryHigh")})` : level === "warning" ? ` (${this.$t("statsCpuHigh")})` : "";
            return this.view.cpuLabel + note;
        },

        memTitle() {
            const v = this.view;
            if (v.memFraction === null) {
                return `${this.$t("memoryLabel")} ${this.ioText(v.mem)}` + (v.mem.unit ? ` (${this.$t("statsNoMemLimit")})` : "");
            }
            return `${this.$t("memoryLabel")} ${this.ioText(v.mem)} (${Math.round(v.memFraction * 100)}% ${this.$t("statsOfLimit")})`;
        },
        status() {
            if (!this.serviceStatus) {
                return "N/A";
            }
            return this.serviceStatus[0].status;
        },

        // The container is up, regardless of its healthcheck result (healthy / unhealthy / starting)
        isRunning() {
            if (!this.serviceStatus) {
                return false;
            }
            const s = this.serviceStatus[0];
            if (s.state) {
                return s.state === "running";
            }
            // Older agents only send the combined status
            return [ "running", "healthy", "unhealthy", "starting" ].includes(s.status);
        }
    },
    mounted() {
        if (this.first) {
            //this.showConfig = true;
        }
    },
    methods: {
        ioText(h) {
            return h.unit ? `${h.value} ${h.unit}` : h.value;
        },
        parsePort(port) {
            if (this.stack.endpoint) {
                return parseDockerPort(port, this.stack.primaryHostname);
            } else {
                let hostname = this.$root.info.primaryHostname || location.hostname;
                return parseDockerPort(port, hostname);
            }
        },
        remove() {
            delete this.jsonObject.services[this.name];
        },
        startService() {
            this.$emit("start-service", this.name);
        },
        stopService() {
            this.$emit("stop-service", this.name);
        },
        updateService() {
            this.$emit("update-service", this.name);
        },
        restartService() {
            this.$emit("restart-service", this.name);
        }

    }
});
</script>

<style scoped lang="scss">
@import "../styles/vars";

.container {
    // The card is tighter than the default big-padding box: it is a dense status row, not a form.
    &.shadow-box.big-padding {
        padding: 10px 14px;
    }

    .card-main {
        // LAYOUT: a column, info on top and the action row below it.
        display: flex;
        flex-direction: column;
        align-items: stretch;
        gap: 0.375rem;
        // The info block switches to one row on wide cards (see the container query below)
        container-type: inline-size;
    }

    // Info block on top; min-width: 0 so long text is clipped instead of widening the card.
    .card-info {
        flex: 0 1 auto;
        min-width: 0;
    }

    // Row 1: service name left, Docker status text right in grey.
    .card-head {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 0.75rem;
        min-width: 0;
    }

    .card-name {
        flex: 1 1 auto;
        min-width: 0;
        margin: 0;
        font-size: 0.9375rem;
        line-height: 1.4;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .card-status {
        flex: 0 1 auto;
        min-width: 0;
        max-width: 60%;
        font-size: 0.8125rem;
        color: var(--muted-foreground);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-variant-numeric: tabular-nums;

        &.is-bad {
            color: var(--destructive);
            font-weight: 600;
        }

        &.is-warn {
            color: var(--warning);
        }
    }

    // Row 2: ring | memory | disk and network grid. Wraps rather than overflowing on very narrow cards.
    .card-stats {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.5rem 0.75rem;
        margin-top: 0.375rem;
        min-width: 0;
        font-variant-numeric: tabular-nums;

        b {
            font-weight: 600;
            color: var(--foreground);
        }

        small {
            margin-left: 0.15rem;
            font-size: 0.6875rem;
            color: var(--muted-foreground);
        }
    }

    // CPU ring: 40px, 3px stroke, arc from 6 o'clock clockwise, percentage in the centre.
    .ring {
        position: relative;
        flex: 0 0 40px;
        width: 40px;
        height: 40px;

        svg {
            display: block;
            width: 40px;
            height: 40px;
        }

        circle {
            fill: none;
            stroke-width: 3;
        }

        .ring-track {
            stroke: var(--input);
        }

        .ring-arc {
            stroke: var(--success);
            stroke-linecap: butt;
        }

        &.lvl-warning .ring-arc {
            stroke: var(--warning);
        }

        &.lvl-danger .ring-arc {
            stroke: var(--destructive);
        }

        .ring-text {
            position: absolute;
            inset: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 0.6875rem;
            font-weight: 600;
            color: var(--foreground);
            white-space: nowrap;
        }

        // A second signal besides the colour for high CPU
        .ring-flag {
            position: absolute;
            top: -3px;
            right: -3px;
            width: 14px;
            height: 14px;
            border-radius: 50%;
            font-size: 0.625rem;
            font-weight: 700;
            line-height: 14px;
            text-align: center;
            color: var(--card);
            background: var(--warning);
        }

        &.lvl-danger .ring-flag {
            background: var(--destructive);
        }
    }

    // Memory: small label over the value; thin bar only when a limit is set.
    .mem {
        display: flex;
        flex-direction: column;
        min-width: 3.25rem;

        .lbl {
            font-size: 0.6875rem;
            letter-spacing: 0.04em;
            color: var(--muted-foreground);
            text-transform: uppercase;
            line-height: 1.2;
        }

        .val {
            font-size: 1rem;
            line-height: 1.3;
            white-space: nowrap;
        }

        .membar {
            display: block;
            width: 100%;
            height: 3px;
            margin-top: 2px;
            border-radius: 2px;
            background: var(--border);
            overflow: hidden;

            .fill {
                display: block;
                height: 100%;
                background: var(--success);
            }
        }
    }

    // 2x2 grid: read and write in the first column, network up and down in the second.
    .io {
        display: grid;
        grid-template-columns: repeat(2, minmax(3.75rem, auto));
        grid-template-rows: repeat(2, auto);
        grid-auto-flow: column;
        gap: 0.125rem 0.75rem;
        margin-left: auto;

        .io-cell {
            display: inline-flex;
            align-items: baseline;
            gap: 0.25rem;
            white-space: nowrap;
            font-size: 0.8125rem;
        }

        .glyph {
            display: inline-block;
            width: 0.85rem;
            font-style: normal;
            font-size: 0.6875rem;
            font-weight: 600;
            text-align: center;
            color: var(--muted-foreground);
        }
    }

    // Row 3: image, ports and the update badge, small and wrapping.
    .card-meta {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.25rem 0.5rem;
        margin-top: 0.375rem;
        min-width: 0;

        .badge {
            max-width: 100%;
            overflow: hidden;
            text-overflow: ellipsis;
            vertical-align: bottom;
        }

        .update-line {
            display: inline-flex;
            align-items: center;
            gap: 0.25rem;
            min-width: 0;
            max-width: 100%;
        }

        .update-reason {
            min-width: 0;
            max-width: 22rem;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-size: 0.75rem;
        }
    }

    // Wide cards: one row under the name: ring | memory | image, ports, badge | disk and network grid.
    @container (min-width: 26rem) {
        .card-info {
            display: grid;
            grid-template-columns: auto auto minmax(0, 1fr) auto;
            align-items: center;
            column-gap: 1rem;
        }

        .card-head {
            grid-column: 1 / -1;
        }

        // The stats row dissolves into the grid so the meta line can sit between memory and the I/O grid
        .card-stats {
            display: contents;
        }

        .ring,
        .mem {
            margin-top: 0.375rem;
        }

        .io {
            grid-column: 4;
            grid-row: 2;
            margin-top: 0.375rem;
        }

        .card-meta {
            grid-column: 3;
            grid-row: 2;
            margin-top: 0.375rem;
        }
    }

    // One row of buttons below the info; wraps onto more rows on narrow widths.
    .card-actions {
        flex: 0 0 auto;
        min-width: 0;
        max-width: 100%;
    }

    .function {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: flex-start;
        gap: 0.5rem;
        min-height: 36px;

        .btn-group {
            max-width: 100%;
        }

        .update-wrap {
            display: inline-flex;
        }

        .btn {
            white-space: nowrap;
        }
    }

    .image {
        display: flex;
        flex: 1 1 8rem;
        min-width: 0;
        font-size: 0.75rem;
        color: var(--muted-foreground);

        .image-name {
            flex: 0 1 auto;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .image-sep {
            flex: 0 0 auto;
            margin-right: 0.25rem;
        }

        .image-icon {
            flex: 0 0 auto;
            align-self: center;
            margin-right: 0.35rem;
        }

        .image-note {
            flex: 0 0 auto;
            margin-left: 0.35rem;
            font-style: italic;
        }

        &.image-unknown {
            opacity: 0.7;
        }

        .tag {
            flex: 0 1 auto;
            min-width: 0;
            max-width: 60%;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            color: var(--foreground);
        }
    }
}
</style>
