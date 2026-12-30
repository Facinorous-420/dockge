<template>
    <div>
        <template v-if="settingsLoaded">
            <div class="my-4">
                <div class="form-check form-switch">
                    <input id="autoUpdate" v-model="settings.autoUpdate" class="form-check-input" type="checkbox" @change="saveSettings()" />
                    <label class="form-check-label" for="autoUpdate">{{ $t("autoUpdate") }}</label>
                </div>
                <div class="form-text">{{ $t("autoUpdateHint") }}</div>
                <div v-if="bulkVisible" class="mt-2 d-flex gap-2">
                    <button id="enableAll-btn" class="btn btn-outline-primary btn-sm" type="button" :disabled="!bulkVisible" @click="$refs.confirmEnableAll.show()">{{ $t("enableAll") }}</button>
                    <button id="disableAll-btn" class="btn btn-outline-secondary btn-sm" type="button" :disabled="!bulkVisible" @click="setAll(false)">{{ $t("disableAll") }}</button>
                </div>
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

        <Confirm ref="confirmEnableAll" btn-style="btn-danger" :yes-text="$t('enableAll')" :no-text="$t('cancel')" @yes="setAll(true)">
            {{ $t("enableAllConfirm") }}
        </Confirm>
    </div>
</template>

<script>
import Confirm from "../Confirm.vue";
import { bulkButtonsVisible } from "../../update-ui";

export default {
    name: "Updates",

    components: {
        Confirm,
    },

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
        bulkVisible() {
            return bulkButtonsVisible(this.settings);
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

        setAll(enabled) {
            this.$root.getSocket().emit("setAllAutoUpdateFlags", enabled, (res) => {
                this.$root.toastRes(res);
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
