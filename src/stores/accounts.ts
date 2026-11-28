import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

/** 学生账户：不同账户各自记录自己学过的 API */
export interface StudentAccount {
  id: string
  name: string
  /** 默认账户：没有单独勾选过时显示全部 API */
  isDefault?: boolean
}

const ACCOUNTS_KEY = 'bingo-student-accounts'
const ACTIVE_ACCOUNT_KEY = 'bingo-active-student-account'
/** 一次性迁移标记：把旧的「默认一个都不选」空记录清掉，让默认账户显示全部 API */
const DEFAULT_ALL_MIGRATED_KEY = 'bingo-default-account-all-apis-v1'

/** 游戏模式 API 勾选记录的存储前缀 */
export const GAME_API_SELECTION_PREFIX = 'bingo-help-selected-apis'
/** 代码模式 Python API 勾选记录的存储前缀 */
export const PYTHON_API_SELECTION_PREFIX = 'bingo-python-help-selected-apis'

/** 旧版全局 API 勾选记录（升级后迁移到默认账户，只迁移一次） */
export const LEGACY_API_SELECTION_KEY = GAME_API_SELECTION_PREFIX

/** 每个账户独立的 API 勾选记录存储键 */
export function apiSelectionStorageKey(accountId: string, prefix = GAME_API_SELECTION_PREFIX) {
  return `${prefix}:${accountId}`
}

function createAccountId() {
  return `acc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function readAccounts(): StudentAccount[] {
  try {
    const raw = localStorage.getItem(ACCOUNTS_KEY)
    const arr = raw ? JSON.parse(raw) : []
    if (!Array.isArray(arr)) return []
    return arr
      .filter(
        item =>
          item &&
          typeof item.id === 'string' &&
          typeof item.name === 'string' &&
          item.name.trim()
      )
      .map(item => ({
        id: item.id,
        name: item.name.trim(),
        ...(item.isDefault === true ? { isDefault: true } : {}),
      }))
  } catch {
    return []
  }
}

function readActiveId(): string {
  try {
    return localStorage.getItem(ACTIVE_ACCOUNT_KEY) || ''
  } catch {
    return ''
  }
}

function saveAccounts(accounts: StudentAccount[]) {
  try {
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts))
  } catch {
    // 写入失败不影响本次会话
  }
}

function saveActiveId(id: string) {
  try {
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, id)
  } catch {
    // 写入失败不影响本次会话
  }
}

/**
 * 一次性迁移：旧版本的默认状态是「一个 API 都不选」，会留下空数组记录。
 * 清掉默认账户的空记录，让它回退为「显示全部 API」；用户以后主动清空仍会被尊重。
 */
function migrateDefaultAccountSelection(defaultAccount: StudentAccount) {
  try {
    if (localStorage.getItem(DEFAULT_ALL_MIGRATED_KEY)) return
    for (const key of [
      apiSelectionStorageKey(defaultAccount.id, GAME_API_SELECTION_PREFIX),
      apiSelectionStorageKey(defaultAccount.id, PYTHON_API_SELECTION_PREFIX),
      LEGACY_API_SELECTION_KEY,
    ]) {
      const raw = localStorage.getItem(key)
      if (raw === null) continue
      const arr = JSON.parse(raw)
      if (Array.isArray(arr) && arr.length === 0) localStorage.removeItem(key)
    }
    localStorage.setItem(DEFAULT_ALL_MIGRATED_KEY, '1')
  } catch {
    // 迁移失败时按旧记录处理，不影响使用
  }
}

export const useAccountsStore = defineStore('accounts', () => {
  const stored = readAccounts()
  // 至少保留一个账户，保证 API 设置随时可用
  const accounts = ref<StudentAccount[]>(
    stored.length > 0
      ? stored
      : [{ id: createAccountId(), name: '默认账户', isDefault: true }]
  )

  // 兼容旧数据：没有默认账户标记时，把第一个账户作为默认账户
  if (accounts.value.length > 0 && !accounts.value.some(a => a.isDefault)) {
    accounts.value[0].isDefault = true
  }

  const defaultAccount = accounts.value.find(a => a.isDefault)
  if (defaultAccount) migrateDefaultAccountSelection(defaultAccount)

  const savedActiveId = readActiveId()
  const activeAccountId = ref(
    accounts.value.some(a => a.id === savedActiveId) ? savedActiveId : accounts.value[0].id
  )

  // 首次创建默认账户时立即落盘，保证账户 id 稳定
  saveAccounts(accounts.value)
  saveActiveId(activeAccountId.value)

  const activeAccount = computed(
    () => accounts.value.find(a => a.id === activeAccountId.value) ?? accounts.value[0]
  )

  function setActiveAccount(id: string) {
    if (!accounts.value.some(a => a.id === id)) return
    activeAccountId.value = id
    saveActiveId(id)
  }

  /** 新增账户并自动切换过去；名字为空或重复时返回 null */
  function addAccount(name: string): StudentAccount | null {
    const trimmed = name.trim()
    if (!trimmed) return null
    if (accounts.value.some(a => a.name === trimmed)) return null
    const account: StudentAccount = { id: createAccountId(), name: trimmed }
    accounts.value = [...accounts.value, account]
    saveAccounts(accounts.value)
    setActiveAccount(account.id)
    return account
  }

  /** 移除账户及其 API 勾选记录；最后一个账户不允许移除 */
  function removeAccount(id: string): boolean {
    if (accounts.value.length <= 1) return false
    const next = accounts.value.filter(a => a.id !== id)
    if (next.length === accounts.value.length) return false
    accounts.value = next
    saveAccounts(accounts.value)
    try {
      localStorage.removeItem(apiSelectionStorageKey(id, GAME_API_SELECTION_PREFIX))
      localStorage.removeItem(apiSelectionStorageKey(id, PYTHON_API_SELECTION_PREFIX))
    } catch {
      // 清理失败不影响移除账户
    }
    if (activeAccountId.value === id) setActiveAccount(next[0].id)
    return true
  }

  return { accounts, activeAccountId, activeAccount, setActiveAccount, addAccount, removeAccount }
})
