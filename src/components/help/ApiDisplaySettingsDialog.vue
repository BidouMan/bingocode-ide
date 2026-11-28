<script setup lang="ts">
import { computed } from 'vue'
import iconSettings from '../../assets/icons/icon--settings.svg'
import { apiKey, type ApiCategoryItem } from '../../composables/useApiSelection'

const props = defineProps<{
  visible: boolean
  categories: ApiCategoryItem[]
  selectedApis: Set<string>
  title?: string
  hint?: string
}>()

const emit = defineEmits<{
  close: []
  'toggle-api': [catName: string, label: string]
  'toggle-category': [catName: string]
  'select-all': []
  'clear-all': []
}>()

const allApiCount = computed(() => props.categories.reduce((n, cat) => n + cat.funcs.length, 0))

function categorySelectedCount(cat: ApiCategoryItem) {
  return cat.funcs.reduce(
    (n, f) => n + (props.selectedApis.has(apiKey(cat.name, f.label)) ? 1 : 0),
    0
  )
}

const selectedCount = computed(() =>
  props.categories.reduce((n, cat) => n + categorySelectedCount(cat), 0)
)
</script>

<template>
  <Teleport to="body">
    <Transition name="api-settings-fade">
      <div v-if="visible" class="api-settings-overlay" @click.self="emit('close')">
        <div class="api-settings-panel">
          <div class="api-settings-header">
            <div class="api-settings-title-row">
              <img :src="iconSettings" width="18" height="18" />
              <span class="api-settings-title">{{ title || 'API 显示设置' }}</span>
              <span class="api-settings-count">已选 {{ selectedCount }} / {{ allApiCount }}</span>
            </div>
            <button class="api-settings-close" title="关闭" @click="emit('close')">
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                <path d="M1 1L13 13M13 1L1 13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
              </svg>
            </button>
          </div>

          <div class="api-settings-toolbar">
            <span class="api-settings-hint">{{ hint || '勾选你学过的 API，未勾选的不会显示在帮助面板里。' }}</span>
            <div class="api-settings-actions">
              <button class="api-settings-action" @click="emit('select-all')">全选</button>
              <button class="api-settings-action" @click="emit('clear-all')">清空</button>
            </div>
          </div>

          <div class="api-settings-body">
            <div v-for="cat in categories" :key="cat.name" class="api-settings-group">
              <div class="api-settings-group-header">
                <span class="api-settings-group-dot" :style="{ background: cat.color }"></span>
                <span class="api-settings-group-name" :style="{ color: cat.color }">{{ cat.name }}</span>
                <span class="api-settings-group-count">{{ categorySelectedCount(cat) }}/{{ cat.funcs.length }}</span>
                <button class="api-settings-group-all" @click="emit('toggle-category', cat.name)">
                  {{ categorySelectedCount(cat) === cat.funcs.length ? '取消全选' : '全选' }}
                </button>
              </div>
              <div class="api-settings-list">
                <label
                  v-for="func in cat.funcs"
                  :key="func.label"
                  class="api-settings-item"
                  :class="{ 'api-settings-item-on': selectedApis.has(apiKey(cat.name, func.label)) }"
                >
                  <input
                    type="checkbox"
                    class="api-settings-input"
                    :checked="selectedApis.has(apiKey(cat.name, func.label))"
                    @change="emit('toggle-api', cat.name, func.label)"
                  />
                  <span class="api-settings-box" aria-hidden="true">
                    <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
                      <path d="M2 6.2 4.8 9 10 3.4" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </span>
                  <span class="api-settings-label">{{ func.label }}</span>
                </label>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.api-settings-fade-enter-active,
.api-settings-fade-leave-active { transition: opacity 0.18s ease; }
.api-settings-fade-enter-active .api-settings-panel,
.api-settings-fade-leave-active .api-settings-panel { transition: transform 0.2s cubic-bezier(0.16, 1, 0.3, 1); }
.api-settings-fade-enter-from,
.api-settings-fade-leave-to { opacity: 0; }
.api-settings-fade-enter-from .api-settings-panel,
.api-settings-fade-leave-to .api-settings-panel { transform: scale(0.96); }

.api-settings-overlay {
  position: fixed; inset: 0; z-index: 9500;
  display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.5);
}
.api-settings-panel {
  display: flex; flex-direction: column;
  width: 640px; max-width: 92vw; max-height: 82vh;
  background: var(--bg-root);
  border: 1px solid var(--border-light); border-radius: 10px;
  box-shadow: 0 12px 48px rgba(0, 0, 0, 0.55);
  overflow: hidden;
}
.api-settings-header {
  display: flex; align-items: center; justify-content: space-between;
  height: 44px; min-height: 44px; padding: 0 12px 0 16px;
  border-bottom: 1px solid var(--border);
}
.api-settings-title-row { display: flex; align-items: center; gap: 8px; }
.api-settings-title { font-size: 14px; font-weight: 600; color: #fff; }
.api-settings-count { font-size: 12px; color: var(--text-muted); }
.api-settings-close {
  display: flex; align-items: center; justify-content: center;
  width: 28px; height: 28px;
  background: transparent; border: none; border-radius: 4px;
  color: var(--text-secondary); cursor: pointer; transition: all 0.15s;
}
.api-settings-close:hover { background: var(--bg-hover); color: #fff; }
.api-settings-toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--border);
}
.api-settings-hint { font-size: 12px; color: var(--text-muted); }
.api-settings-actions { display: flex; gap: 6px; flex-shrink: 0; }
.api-settings-action {
  padding: 4px 12px;
  background: transparent; border: 1px solid var(--border-light); border-radius: 5px;
  color: var(--text-secondary); font-size: 12px; font-family: inherit;
  cursor: pointer; transition: all 0.15s;
}
.api-settings-action:hover { background: var(--bg-hover); color: #fff; }

.api-settings-body {
  flex: 1; min-height: 0; overflow-y: auto;
  padding: 14px 16px 18px;
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
  align-content: start; gap: 16px 20px;
}
.api-settings-body::-webkit-scrollbar { width: 6px; }
.api-settings-body::-webkit-scrollbar-track { background: transparent; }
.api-settings-body::-webkit-scrollbar-thumb { background: rgb(60, 63, 70); border-radius: 3px; }

.api-settings-group { min-width: 0; }
.api-settings-group-header {
  display: flex; align-items: center; gap: 6px;
  padding-bottom: 6px; margin-bottom: 4px;
  border-bottom: 1px solid var(--border-light);
}
.api-settings-group-dot {
  width: 10px; height: 10px; min-width: 10px;
  border-radius: 50%; flex-shrink: 0;
}
.api-settings-group-name { font-size: 13px; font-weight: 700; white-space: nowrap; }
.api-settings-group-count { font-size: 11px; color: var(--text-muted); }
.api-settings-group-all {
  margin-left: auto;
  background: transparent; border: none;
  color: var(--text-muted); font-size: 11px; font-family: inherit;
  cursor: pointer; padding: 2px 4px; border-radius: 4px;
  transition: all 0.15s;
}
.api-settings-group-all:hover { background: var(--bg-hover); color: #fff; }

.api-settings-list { display: flex; flex-direction: column; gap: 1px; }
.api-settings-item {
  display: flex; align-items: center; gap: 8px;
  padding: 4px 6px; border-radius: 5px;
  cursor: pointer; transition: background 0.12s;
}
.api-settings-item:hover { background: rgba(255, 255, 255, 0.04); }
.api-settings-input {
  position: absolute; width: 1px; height: 1px;
  opacity: 0; pointer-events: none;
}
.api-settings-box {
  display: flex; align-items: center; justify-content: center;
  width: 16px; height: 16px; flex-shrink: 0;
  background: rgb(28, 28, 32);
  border: 1px solid var(--border-light); border-radius: 4px;
  transition: all 0.15s;
}
.api-settings-box svg { opacity: 0; transition: opacity 0.12s; }
.api-settings-item-on .api-settings-box {
  background: #4B9B5C; border-color: #4B9B5C;
}
.api-settings-item-on .api-settings-box svg { opacity: 1; }
.api-settings-label {
  font-size: 12.5px; color: rgb(210, 210, 210);
  font-family: 'SF Mono', 'Menlo', 'Consolas', monospace;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.api-settings-item-on .api-settings-label { color: #fff; }
</style>
