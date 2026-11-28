import { computed, ref, watch } from 'vue'
import {
  useAccountsStore,
  apiSelectionStorageKey,
} from '../stores/accounts'

export interface ApiFuncItem {
  label: string
}

export interface ApiCategoryItem {
  name: string
  color: string
  funcs: ApiFuncItem[]
}

/** 一个 API 的稳定标识：分类名 + API 名称 */
export function apiKey(catName: string, label: string) {
  return `${catName}::${label}`
}

/**
 * API 显示范围的共享逻辑：按学生账户分别保存勾选记录。
 * - 默认账户没有记录时显示全部 API
 * - 其他账户没有记录时一个都不显示
 */
export function useApiSelection(
  categories: ApiCategoryItem[],
  storagePrefix: string,
  legacyKey?: string
) {
  const accountsStore = useAccountsStore()
  const accountOptions = computed(() =>
    accountsStore.accounts.map(a => ({ label: a.name, value: a.id }))
  )

  function allApiKeys(): Set<string> {
    const keys = new Set<string>()
    for (const cat of categories) {
      for (const f of cat.funcs) keys.add(apiKey(cat.name, f.label))
    }
    return keys
  }

  function loadSelection(accountId: string): Set<string> {
    try {
      const key = apiSelectionStorageKey(accountId, storagePrefix)
      let raw = localStorage.getItem(key)
      // 升级迁移：旧版全局勾选记录归到当前账户一次
      if (raw === null && legacyKey) {
        const legacy = localStorage.getItem(legacyKey)
        if (legacy !== null) {
          raw = legacy
          localStorage.setItem(key, legacy)
          localStorage.removeItem(legacyKey)
        }
      }
      // 默认账户还没有自己的勾选记录时，显示全部 API
      if (raw === null) {
        const account = accountsStore.accounts.find(a => a.id === accountId)
        return account?.isDefault ? allApiKeys() : new Set()
      }
      const arr = JSON.parse(raw)
      return new Set(Array.isArray(arr) ? arr.filter((k): k is string => typeof k === 'string') : [])
    } catch {
      return new Set()
    }
  }

  const selectedApis = ref<Set<string>>(loadSelection(accountsStore.activeAccountId))

  watch(
    () => accountsStore.activeAccountId,
    accountId => {
      selectedApis.value = loadSelection(accountId)
    }
  )

  function saveSelection() {
    localStorage.setItem(
      apiSelectionStorageKey(accountsStore.activeAccountId, storagePrefix),
      JSON.stringify([...selectedApis.value])
    )
  }

  function isSelected(catName: string, label: string) {
    return selectedApis.value.has(apiKey(catName, label))
  }

  function categorySelectedCount(cat: ApiCategoryItem) {
    return cat.funcs.reduce((n, f) => n + (isSelected(cat.name, f.label) ? 1 : 0), 0)
  }

  function toggleApi(catName: string, label: string) {
    const next = new Set(selectedApis.value)
    const key = apiKey(catName, label)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    selectedApis.value = next
    saveSelection()
  }

  // 整组勾选 / 取消勾选
  function toggleCategory(cat: ApiCategoryItem) {
    const next = new Set(selectedApis.value)
    const allSelected = categorySelectedCount(cat) === cat.funcs.length
    for (const f of cat.funcs) {
      const key = apiKey(cat.name, f.label)
      if (allSelected) next.delete(key)
      else next.add(key)
    }
    selectedApis.value = next
    saveSelection()
  }

  const allApiCount = computed(() => categories.reduce((n, cat) => n + cat.funcs.length, 0))
  const selectedCount = computed(() =>
    categories.reduce((n, cat) => n + categorySelectedCount(cat), 0)
  )
  const hasSelection = computed(() => selectedCount.value > 0)

  function selectAllApis() {
    selectedApis.value = allApiKeys()
    saveSelection()
  }

  function clearAllApis() {
    selectedApis.value = new Set()
    saveSelection()
  }

  return {
    accountsStore,
    accountOptions,
    selectedApis,
    isSelected,
    categorySelectedCount,
    toggleApi,
    toggleCategory,
    allApiCount,
    selectedCount,
    hasSelection,
    selectAllApis,
    clearAllApis,
  }
}
