<template>
    <router-link :to="url" :class="{ 'dim' : !stack.isManagedByDockge }" class="item">
        <span class="update-slot"><span v-if="listBadge.show" class="update-pill tone-warning" :title="listBadge.tooltip || $t('updateAvailable')" data-testid="update-badge">{{ $t("updateShort") }}</span></span>
        <Uptime :stack="stack" :fixed-width="true" class="me-2" />
        <div class="title">
            <span>{{ stackName }}</span>
        </div>
    </router-link>
</template>

<script>
import Uptime from "./Uptime.vue";
import { stackListBadge } from "../update-ui";

export default {
    components: {
        Uptime
    },
    props: {
        /** Stack this represents */
        stack: {
            type: Object,
            default: null,
        },
        /** If the user is in select mode */
        isSelectMode: {
            type: Boolean,
            default: false,
        },
        /** How many ancestors are above this stack */
        depth: {
            type: Number,
            default: 0,
        },
        /** Callback to determine if stack is selected */
        isSelected: {
            type: Function,
            default: () => {}
        },
        /** Callback fired when stack is selected */
        select: {
            type: Function,
            default: () => {}
        },
        /** Callback fired when stack is deselected */
        deselect: {
            type: Function,
            default: () => {}
        },
    },
    data() {
        return {
            isCollapsed: true,
        };
    },
    computed: {
        endpointDisplay() {
            return this.$root.endpointDisplayFunction(this.stack.endpoint);
        },
        url() {
            if (this.stack.endpoint) {
                return `/compose/${this.stack.name}/${this.stack.endpoint}`;
            } else {
                return `/compose/${this.stack.name}`;
            }
        },
        depthMargin() {
            return {
                marginLeft: `${31 * this.depth}px`,
            };
        },
        stackName() {
            return this.stack.name;
        },
        listBadge() {
            return stackListBadge(this.stack);
        }
    },
    watch: {
        isSelectMode() {
            // TODO: Resize the heartbeat bar, but too slow
            // this.$refs.heartbeatBar.resize();
        }
    },
    beforeMount() {

    },
    methods: {
        /**
         * Changes the collapsed value of the current stack and saves
         * it to local storage
         * @returns {void}
         */
        changeCollapsed() {
            this.isCollapsed = !this.isCollapsed;

            // Save collapsed value into local storage
            let storage = window.localStorage.getItem("stackCollapsed");
            let storageObject = {};
            if (storage !== null) {
                storageObject = JSON.parse(storage);
            }
            storageObject[`stack_${this.stack.id}`] = this.isCollapsed;

            window.localStorage.setItem("stackCollapsed", JSON.stringify(storageObject));
        },

        /**
         * Toggle selection of stack
         * @returns {void}
         */
        toggleSelection() {
            if (this.isSelected(this.stack.id)) {
                this.deselect(this.stack.id);
            } else {
                this.select(this.stack.id);
            }
        },
    },
};
</script>

<style lang="scss" scoped>
@import "../styles/vars.scss";

.small-padding {
    padding-left: 5px !important;
    padding-right: 5px !important;
}

.collapse-padding {
    padding-left: 8px !important;
    padding-right: 2px !important;
}

// Base look (hover = muted, active = accent + 2px primary bar) lives in main.scss `.stack-list .item`.
.item {
    text-decoration: none;
    display: flex;
    align-items: center;
    min-height: 40px;
    border-radius: var(--radius-sm);
    transition: background-color 0.15s ease;
    width: 100%;
    padding: 6px 10px;
    &.disabled {
        opacity: 0.3;
    }
    .title {
        font-size: 14px;
        font-weight: 500;
        color: var(--foreground);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .endpoint {
        font-size: 12px;
        color: $dark-font-color3;
    }
}

// Fixed slot so the status badges and names line up whether or not a row has an update
.update-slot {
    flex: 0 0 auto;
    width: 52px;
    margin-right: 4px;
}

// Same pill as the status badge (Uptime.vue), warning tone
.update-pill {
    display: inline-block;
    flex: 0 0 auto;
    border: 1px solid transparent;
    border-radius: var(--radius-xs);
    padding: 2px 6px;
    font-size: 11px;
    font-weight: 500;
    line-height: 16px;
    text-align: center;
    vertical-align: middle;
}

.tone-warning {
    color: var(--warning);
    background-color: color-mix(in srgb, var(--warning) 10%, transparent);
    border-color: color-mix(in srgb, var(--warning) 30%, transparent);
}

.collapsed {
    transform: rotate(-90deg);
}

.animated {
    transition: all 0.2s $easing-in;
}

.select-input-wrapper {
    float: left;
    margin-top: 15px;
    margin-left: 3px;
    margin-right: 10px;
    padding-left: 4px;
    position: relative;
    z-index: 15;
}

.dim {
    opacity: 0.5;
}

</style>
