<script setup lang="ts">
import { ref } from 'vue'
import { useAccountsStore } from '../../stores/accounts'

const emit = defineEmits<{ close: [] }>()
const accountsStore = useAccountsStore()

const nameInput = ref('')
const errorMessage = ref('')

function addAccount() {
  const name = nameInput.value.trim()
  if (!name) {
    errorMessage.value = '请输入学生名字'
    return
  }
  if (accountsStore.accounts.some(a => a.name === name)) {
    errorMessage.value = '这个名字已经存在了'
    return
  }
  accountsStore.addAccount(name)
  nameInput.value = ''
  errorMessage.value = ''
}

function removeAccount(id: string) {
  accountsStore.removeAccount(id)
}
</script>

<template>
  <Teleport to="body">
    <div class="account-overlay" @click.self="emit('close')">
      <div class="account-dialog">
        <div class="account-header">
          <span class="account-title">账户管理</span>
          <span class="account-subtitle">每个账户单独记录自己学过的 API</span>
          <button class="account-close" title="关闭" @click="emit('close')">
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path d="M1 1L13 13M13 1L1 13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
            </svg>
          </button>
        </div>

        <!-- 新增账户 -->
        <div class="account-add">
          <input
            v-model="nameInput"
            class="account-input"
            type="text"
            maxlength="20"
            placeholder="输入学生名字"
            @input="errorMessage = ''"
            @keyup.enter="addAccount"
          />
          <button class="account-add-btn" @click="addAccount">添加账户</button>
        </div>
        <p v-if="errorMessage" class="account-error">{{ errorMessage }}</p>

        <!-- 账户列表 -->
        <div class="account-list">
          <div
            v-for="account in accountsStore.accounts"
            :key="account.id"
            class="account-item"
            :class="{ 'account-item-active': account.id === accountsStore.activeAccountId }"
            @click="accountsStore.setActiveAccount(account.id)"
          >
            <span class="account-name">{{ account.name }}</span>
            <span v-if="account.isDefault" class="account-default">默认</span>
            <span v-if="account.id === accountsStore.activeAccountId" class="account-current">当前</span>
            <button
              class="account-remove"
              :disabled="accountsStore.accounts.length <= 1"
              :title="accountsStore.accounts.length <= 1 ? '至少要保留一个账户' : '移除账户'"
              @click.stop="removeAccount(account.id)"
            >移除</button>
          </div>
        </div>

        <div class="account-footer">默认账户打开时显示全部 API；其他账户只显示自己勾选过的内容。</div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.account-overlay {
  position: fixed; inset: 0; z-index: 10000;
  background: rgba(0, 0, 0, 0.55);
  display: flex; align-items: center; justify-content: center;
}

.account-dialog {
  width: 420px; max-width: 92vw; max-height: 72vh;
  display: flex; flex-direction: column;
  background: var(--bg-root);
  border: 1px solid var(--border-light);
  border-radius: 10px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
  overflow: hidden;
}

.account-header {
  display: flex; align-items: center; gap: 8px;
  padding: 14px 16px 10px;
}
.account-title { font-size: 15px; font-weight: 600; color: var(--text); }
.account-subtitle { flex: 1; font-size: 12px; color: var(--text-muted); }
.account-close {
  width: 28px; height: 28px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  border: none; background: transparent; border-radius: 4px;
  color: var(--text-muted); cursor: pointer; transition: all 0.15s;
}
.account-close:hover { background: var(--bg-hover); color: var(--text); }

.account-add {
  display: flex; gap: 8px;
  padding: 0 16px 8px;
}
.account-input {
  flex: 1; min-width: 0; height: 30px;
  padding: 0 10px;
  background: rgb(28, 28, 32);
  border: 1px solid var(--border-light); border-radius: 5px;
  color: var(--text); font-size: 13px; font-family: inherit;
  outline: none; transition: border-color 0.15s;
}
.account-input::placeholder { color: var(--text-muted); }
.account-input:focus { border-color: #4B9B5C; }
.account-add-btn {
  height: 30px; padding: 0 14px; flex-shrink: 0;
  background: #4B9B5C; border: none; border-radius: 5px;
  color: #fff; font-size: 13px; font-family: inherit;
  cursor: pointer; transition: background 0.15s;
}
.account-add-btn:hover { background: #5bc772; }

.account-error {
  margin: 0; padding: 0 16px 8px;
  font-size: 12px; color: #e06c6c;
}

.account-list {
  flex: 1; min-height: 0; overflow-y: auto;
  padding: 4px 8px 8px;
}
.account-list::-webkit-scrollbar { width: 6px; }
.account-list::-webkit-scrollbar-track { background: transparent; }
.account-list::-webkit-scrollbar-thumb { background: rgb(60, 63, 70); border-radius: 3px; }

.account-item {
  display: flex; align-items: center; gap: 8px;
  height: 36px; padding: 0 8px;
  border-radius: 6px; cursor: pointer;
  transition: background 0.12s;
}
.account-item:hover { background: rgba(255, 255, 255, 0.04); }
.account-item-active { background: rgba(75, 155, 92, 0.14); }
.account-name {
  flex: 1; min-width: 0;
  font-size: 13px; color: var(--text);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.account-default {
  flex-shrink: 0; padding: 1px 6px;
  font-size: 11px; color: var(--text-muted);
  background: rgba(255, 255, 255, 0.07);
  border-radius: 3px;
}
.account-current {
  flex-shrink: 0; padding: 1px 6px;
  font-size: 11px; color: #5BFB84;
  background: rgba(91, 251, 132, 0.12);
  border-radius: 3px;
}
.account-remove {
  flex-shrink: 0; height: 24px; padding: 0 8px;
  background: transparent; border: 1px solid var(--border-light); border-radius: 4px;
  color: var(--text-muted); font-size: 12px; font-family: inherit;
  cursor: pointer; transition: all 0.15s;
}
.account-remove:hover:not(:disabled) { background: var(--danger); border-color: var(--danger); color: var(--text); }
.account-remove:disabled { opacity: 0.35; cursor: not-allowed; }

.account-footer {
  padding: 8px 16px 12px;
  border-top: 1px solid var(--border);
  font-size: 11.5px; color: var(--text-muted); line-height: 1.6;
}
</style>
