<template>
    <div>
        <template v-if="settingsLoaded">
            <div class="my-4">
                <div class="form-check form-switch">
                    <input id="autoUpdate" v-model="settings.autoUpdate" class="form-check-input" type="checkbox" @change="saveSettings()" />
                    <label class="form-check-label" for="autoUpdate">{{ $t("autoUpdate") }}</label>
                </div>
                <div class="form-text">{{ $t("autoUpdateHint") }}</div>
            </div>

            <div class="my-4">
                <label for="updateCheckIntervalHours" class="form-label">{{ $t("updateCheckInterval") }}</label>
                <input id="updateCheckIntervalHours" v-model.number="settings.updateCheckIntervalHours" type="number" min="1" max="720" class="form-control interval-input" placeholder="6" @change="saveSettings()" />
            </div>
        </template>

        <div class="my-4 d-flex align-items-center gap-3">
            <button class="btn btn-primary" type="button" :disabled="status.checking" @click="checkNow">
                {{ $t("checkNow") }}
            </button>
            <span class="form-text">
                {{ status.checking ? $t("checking") : lastCheckText }}
            </span>
        </div>

        <div v-if="status.results.length === 0" class="form-text">{{ $t("noUpdateResults") }}</div>

        <div v-for="result in status.results" :key="result.stack" class="shadow-box mb-3 p-3">
            <div class="d-flex align-items-center mb-2">
                <strong>{{ result.stack }}</strong>
                <span v-if="result.updateAvailable" class="badge bg-warning text-dark ms-2">{{ $t("updateAvailable") }}</span>
            </div>

            <div v-for="c in result.containers" :key="c.container" class="form-check form-switch">
                <input :id="`au-${result.stack}-${c.service}`" class="form-check-input" type="checkbox" :checked="isOn('containers', result.stack + '/' + c.service)" @change="setFlag('container', result.stack, c.service, $event.target.checked)" />
                <label class="form-check-label" :for="`au-${result.stack}-${c.service}`">
                    {{ c.service }} <span class="text-muted">({{ c.image }})</span>
                    <span v-if="c.status === 'update'" class="badge bg-warning text-dark ms-1">{{ $t("updateAvailable") }}</span>
                    <span v-else-if="c.status === 'error' || c.status === 'skipped'" class="text-muted ms-1" :title="c.reason">— {{ c.status }}</span>
                </label>
            </div>

            <div v-if="result.git.length > 0" class="form-check form-switch">
                <input :id="`au-git-${result.stack}`" class="form-check-input" type="checkbox" :checked="isOn('git', result.stack)" @change="setFlag('git', result.stack, null, $event.target.checked)" />
                <label class="form-check-label" :for="`au-git-${result.stack}`">
                    {{ $t("autoUpdateGit") }}
                    <span v-if="gitBehind(result) > 0" class="badge bg-warning text-dark ms-1">{{ $t("gitBehind", [ gitBehind(result) ]) }}</span>
                </label>
            </div>
        </div>
    </div>
</template>

<script>
export default {
    name: "Updates",

    data() {
        return {
            status: {
                lastCheck: null,
                checking: false,
                results: [],
                flags: {
                    containers: {},
                    git: {},
                },
            },
            poll: null,
        };
    },

    computed: {
        settings() {
            return this.$parent.$parent.$parent.settings;
        },
        saveSettings() {
            return this.$parent.$parent.$parent.saveSettings;
        },
        settingsLoaded() {
            return this.$parent.$parent.$parent.settingsLoaded;
        },
        lastCheckText() {
            return this.status.lastCheck ? this.$t("lastChecked", [ new Date(this.status.lastCheck).toLocaleString() ]) : this.$t("neverChecked");
        },
    },

    mounted() {
        this.load();
        // Refresh while a manual check is running
        this.poll = setInterval(() => {
            if (this.status.checking) {
                this.load();
            }
        }, 3000);
    },

    unmounted() {
        clearInterval(this.poll);
    },

    methods: {
        load() {
            this.$root.getSocket().emit("getUpdateStatus", (res) => {
                if (res.ok) {
                    this.status = res.data;
                }
            });
        },

        checkNow() {
            this.status.checking = true;
            this.$root.getSocket().emit("checkUpdatesNow", (res) => {
                this.$root.toastRes(res);
                setTimeout(() => this.load(), 1000);
            });
        },

        isOn(map, key) {
            return this.status.flags[map][key] === true;
        },

        setFlag(kind, stack, service, enabled) {
            this.$root.getSocket().emit("setAutoUpdateFlag", kind, stack, service, enabled, (res) => {
                if (!res.ok) {
                    this.$root.toastRes(res);
                }
                this.load();
            });
        },

        gitBehind(result) {
            return result.git.reduce((n, g) => n + g.behind, 0);
        },
    },
};
</script>

<style scoped lang="scss">
.interval-input {
    max-width: 120px;
}
</style>
