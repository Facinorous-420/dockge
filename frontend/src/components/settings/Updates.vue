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
                <label for="updateCheckIntervalValue" class="form-label">{{ $t("updateCheckInterval") }}</label>
                <div class="d-flex gap-2 interval-row">
                    <input id="updateCheckIntervalValue" v-model.number="intervalValue" type="number" min="1" step="1" class="form-control interval-input" :class="{ 'is-invalid': intervalError }" @change="saveInterval" />
                    <select id="updateCheckIntervalUnit" v-model="intervalUnit" class="form-select interval-unit" @change="saveInterval">
                        <option value="minutes">{{ $t("intervalMinutes") }}</option>
                        <option value="hours">{{ $t("intervalHours") }}</option>
                        <option value="days">{{ $t("intervalDays") }}</option>
                    </select>
                </div>
                <div v-if="intervalError" class="invalid-feedback d-block" data-testid="interval-error">{{ intervalError }}</div>
                <div class="form-text" data-testid="interval-summary">{{ $t("intervalSummary", [ intervalSummary ]) }} {{ $t("intervalLimits") }}</div>
            </div>
        </template>

        <div class="my-4 d-flex align-items-center gap-3">
            <button class="btn btn-primary" type="button" :disabled="status.checking" @click="checkNow">
                <span v-if="status.checking" class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>
                {{ $t("checkNow") }}
            </button>
            <span class="form-text" data-testid="check-status">
                {{ statusText }}
            </span>
        </div>

        <Confirm ref="confirmEnableAll" btn-style="btn-danger" :yes-text="$t('enableAll')" :no-text="$t('cancel')" @yes="setAll(true)">
            {{ $t("enableAllConfirm") }}
        </Confirm>
    </div>
</template>

<script>
import Confirm from "../Confirm.vue";
import { bulkButtonsVisible, checkStatusText } from "../../update-ui";
import { describeInterval, intervalFromSettings, splitInterval, toIntervalSeconds, validateIntervalSeconds } from "../../../../common/update-interval";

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
                progress: null,
                results: [],
            },
            poll: null,
            now: Date.now(),
            intervalValue: 6,
            intervalUnit: "hours",
            intervalError: "",
            intervalInitialised: false,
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
        statusText() {
            return checkStatusText(this.status, this.now);
        },
        intervalSummary() {
            return describeInterval(this.currentSeconds());
        },
    },

    watch: {
        settingsLoaded: {
            immediate: true,
            handler(loaded) {
                if (loaded && !this.intervalInitialised) {
                    // Seconds win, the old hours setting is the fallback (migrated by the server too)
                    const { value, unit } = splitInterval(intervalFromSettings(this.settings));
                    this.intervalValue = value;
                    this.intervalUnit = unit;
                    this.intervalInitialised = true;
                }
            },
        },
    },

    mounted() {
        this.load();
        this.$root.getSocket().on("updateStatusChanged", this.load);
        // Progress and "last checked X ago" stay live
        this.poll = setInterval(() => {
            this.now = Date.now();
            if (this.status.checking) {
                this.load();
            }
        }, 3000);
    },

    unmounted() {
        clearInterval(this.poll);
        this.$root.getSocket().off("updateStatusChanged", this.load);
    },

    methods: {
        load() {
            this.$root.getSocket().emit("getUpdateStatus", (res) => {
                if (res.ok) {
                    this.status = res.data;
                }
            });
        },

        currentSeconds() {
            const n = Number(this.intervalValue);
            return Number.isFinite(n) && n > 0 ? toIntervalSeconds(n, this.intervalUnit) : intervalFromSettings(this.settings);
        },

        saveInterval() {
            try {
                const seconds = validateIntervalSeconds(Math.round(toIntervalSeconds(Number(this.intervalValue), this.intervalUnit)));
                this.intervalError = "";
                this.settings.updateCheckIntervalSeconds = seconds;
                this.saveSettings();
            } catch (e) {
                // Not saved: the stored value stays as it was
                this.intervalError = e.message;
            }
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
                setTimeout(() => this.load(), 500);
            });
        },

    },
};
</script>

<style scoped lang="scss">
.interval-row {
    max-width: 320px;
}

.interval-input {
    max-width: 120px;
}

.interval-unit {
    max-width: 140px;
}
</style>
