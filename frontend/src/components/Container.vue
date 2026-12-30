<template>
    <div class="shadow-box big-padding mb-3 container">
        <div class="card-main">
            <div class="card-info">
                <h4 class="card-name" :title="name">{{ name }}</h4>
                <div class="image mb-2" :title="imageName + ':' + imageTag">
                    <span class="image-name">{{ imageName }}</span><span class="image-sep">:</span><span class="tag">{{ imageTag }}</span>
                </div>
                <div v-if="!isEditMode && badge.kind !== 'none'" class="mt-2" data-testid="update-status">
                    <span class="badge me-1" :class="badge.kind === 'update' ? 'bg-warning text-dark' : 'bg-secondary'" :title="badge.tooltip">{{ updateStatusText }}</span>
                    <span v-if="badge.tooltip && badge.kind !== 'update'" class="form-text">{{ badge.tooltip }}</span>
                </div>
                <div v-if="!isEditMode">
                    <span class="badge me-1" :class="bgStyle">{{ status }}</span>

                    <a v-for="port in (ports ?? envsubstService.ports)" :key="port" :href="parsePort(port).url" target="_blank">
                        <span class="badge me-1 bg-secondary">{{ parsePort(port).display }}</span>
                    </a>
                </div>
            </div>
            <!-- Actions: one row below the info, wraps on narrow widths. Order: bash, start/restart/stop, update, auto update. -->
            <div v-if="!isEditMode" class="card-actions">
                <div class="function">
                    <router-link v-if="isRunning" class="btn btn-normal" :to="terminalRouteLink" disabled="">
                        <font-awesome-icon icon="terminal" />
                        Bash
                    </router-link>
                    <button
                        v-if="serviceCount > 1 && !isRunning"
                        class="btn btn-primary"
                        :disabled="processing"
                        @click="startService"
                    >
                        <font-awesome-icon icon="play" class="me-1" />
                        {{ $t("startStack") }}
                    </button>
                    <button
                        v-if="serviceCount > 1 && isRunning"
                        class="btn btn-normal"
                        :disabled="processing"
                        @click="restartService"
                    >
                        <font-awesome-icon icon="rotate" class="me-1" />
                        {{ $t("restartStack") }}
                    </button>
                    <button
                        v-if="serviceCount > 1 && isRunning"
                        class="btn btn-normal"
                        :disabled="processing"
                        @click="stopService"
                    >
                        <font-awesome-icon icon="stop" class="me-1" />
                        {{ $t("stopStack") }}
                    </button>
                    <!-- The hint sits on a wrapper: a disabled button has pointer-events: none, so a title on it would never show -->
                    <span
                        v-if="badge.kind === 'update'"
                        class="update-wrap"
                        :title="gitBuilt ? $t('updateContainerGitHint') : $t('updateContainerHint')"
                        data-testid="update-container-wrap"
                    >
                        <button
                            class="btn btn-normal"
                            :disabled="processing || gitBuilt"
                            data-testid="update-container"
                            @click="updateService"
                        >
                            <font-awesome-icon icon="arrow-up" class="me-1" />
                            {{ $t("updateShort") }}
                        </button>
                    </span>
                    <button
                        v-if="autoUpdateEnabled"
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
        <div v-else-if="statsInstances.length > 0" class="mt-2">
            <div class="d-flex align-items-center gap-3">
                <template v-if="!expandedStats">
                    <div class="stats">
                        {{ $t('CPU') }}: {{ statsInstances[0].CPUPerc }}
                    </div>
                    <div class="stats">
                        {{ $t('memoryAbbreviated') }}: {{ statsInstances[0].MemUsage }}
                    </div>
                </template>
                <div class="d-flex flex-grow-1 justify-content-end">
                    <button class="btn btn-sm btn-normal" @click="expandedStats = !expandedStats">
                        <font-awesome-icon :icon="expandedStats ? 'chevron-up' : 'chevron-down'" />
                    </button>
                </div>
            </div>
            <transition name="slide-fade" appear>
                <div v-if="expandedStats" class="d-flex flex-column gap-3 mt-2">
                    <DockerStat
                        v-for="stat in statsInstances"
                        :key="stat.Name"
                        :stat="stat"
                    />
                </div>
            </transition>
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
import DockerStat from "./DockerStat.vue";
import { containerBadge } from "../update-ui";

export default defineComponent({
    components: {
        FontAwesomeIcon,
        DockerStat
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
        dockerStats: {
            type: Object,
            default: null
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
            expandedStats: false,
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

        serviceCount() {
            return Object.keys(this.jsonObject.services).length;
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

        imageName() {
            if (this.envsubstService.image) {
                return this.envsubstService.image.split(":")[0];
            } else {
                return "";
            }
        },

        imageTag() {
            if (this.envsubstService.image) {
                let tag = this.envsubstService.image.split(":")[1];

                if (tag) {
                    return tag;
                } else {
                    return "latest";
                }
            } else {
                return "";
            }
        },
        statsInstances() {
            if (!this.serviceStatus) {
                return [];
            }

            return this.serviceStatus
                .map(s => this.dockerStats[s.name])
                .filter(s => !!s)
                .sort((a, b) => a.Name.localeCompare(b.Name));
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
    .card-main {
        // LAYOUT: the card is a column, info on top and the action row below it. To change the look
        // (part 2 redesign) edit only this block and the .card-info / .card-actions blocks below.
        display: flex;
        flex-direction: column;
        align-items: stretch;
        gap: 0.75rem;
    }

    // Info block on top; min-width: 0 so long text is clipped instead of widening the card.
    .card-info {
        flex: 0 1 auto;
        min-width: 0;
    }

    .card-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    // Badges (status, ports, update) wrap as a row and may not exceed the info block.
    .card-info .badge {
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
        vertical-align: bottom;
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
        min-width: 0;
        font-size: 0.8rem;
        color: #6c757d;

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

        .tag {
            flex: 0 1 auto;
            min-width: 0;
            max-width: 60%;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            color: #33383b;
        }
    }

    .stats {
        font-size: 0.8rem;
        color: #6c757d;
    }
}
</style>
