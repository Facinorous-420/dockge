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
    </div>
</template>

<script>
export default {
    name: "Updates",

    data() {
        return {
            status: {
                autoUpdate: false,
                lastCheck: null,
                checking: false,
                results: [],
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

    },
};
</script>

<style scoped lang="scss">
.interval-input {
    max-width: 120px;
}
</style>
