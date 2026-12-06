// 存储封装（ADR-012）：所有写入带 schemaVersion，读取时版本不符即视为失效。
//
// 只做最小能力：get / set / remove / listKeys。缓存淘汰（LRU）在 M1.3 才需要，
// 此处不提前实现，避免为不存在的需求写代码。
import { SCHEMA_VERSION } from '@shared/constants';
import { wrapStored, type StoredEnvelope } from '@shared/types';

function hasChromeStorage(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
}

/** 测试环境下的内存回退，保证纯函数可单测 */
const memory = new Map<string, unknown>();

async function rawGet(key: string): Promise<unknown> {
  if (hasChromeStorage()) {
    const all = await chrome.storage.local.get(key);
    return all[key];
  }
  return memory.get(key);
}

async function rawSet(key: string, value: unknown): Promise<void> {
  if (hasChromeStorage()) {
    await chrome.storage.local.set({ [key]: value });
    return;
  }
  memory.set(key, value);
}

async function rawRemove(key: string): Promise<void> {
  if (hasChromeStorage()) {
    await chrome.storage.local.remove(key);
    return;
  }
  memory.delete(key);
}

/**
 * 读取带版本封装的记录。
 * 版本不匹配或结构不符时返回 null，由调用方走「缓存未命中」路径。
 */
export async function readStored<T>(key: string, isValid: (v: unknown) => v is T): Promise<T | null> {
  const raw = await rawGet(key);
  if (!raw || typeof raw !== 'object') return null;

  const env = raw as Partial<StoredEnvelope<unknown>>;
  if (env.schemaVersion !== SCHEMA_VERSION) return null;
  if (!isValid(env.payload)) return null;
  return env.payload;
}

export async function writeStored<T>(key: string, payload: T): Promise<void> {
  await rawSet(key, wrapStored(payload));
}

export async function removeStored(key: string): Promise<void> {
  await rawRemove(key);
}

/** 仅供测试使用：清空内存回退 */
export function __clearMemoryStorage(): void {
  memory.clear();
}
