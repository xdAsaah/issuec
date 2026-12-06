// 设置与凭据读写（background 独占）。
//
// 约定：凭据只在 background 内使用，对外只暴露 AuthStatus（无 token）。
import { DEFAULT_SETTINGS, type AuthRecord, type AuthStatus, type Settings } from '@shared/types';
import { AuthRecordSchema, AuthStatusSchema, SettingsSchema } from '@shared/types';
import { STORAGE_KEYS } from '@shared/constants';

import { readStored, removeStored, writeStored } from './storage';

export async function getSettings(): Promise<Settings> {
  const stored = await readStored<Settings>(STORAGE_KEYS.SETTINGS, (v): v is Settings =>
    SettingsSchema.safeParse(v).success
  );
  return stored ?? DEFAULT_SETTINGS;
}

export async function saveSettings(settings: Settings): Promise<void> {
  await writeStored(STORAGE_KEYS.SETTINGS, settings);
}

export async function getAuthRecord(): Promise<AuthRecord | null> {
  return readStored<AuthRecord>(STORAGE_KEYS.AUTH, (v): v is AuthRecord =>
    AuthRecordSchema.safeParse(v).success
  );
}

/** 对外可见的认证状态，剥离 token */
export async function getAuthStatus(): Promise<AuthStatus> {
  const record = await getAuthRecord();
  if (!record) {
    return AuthStatusSchema.parse({
      connected: false,
      login: null,
      method: null,
      scopes: [],
    });
  }
  return AuthStatusSchema.parse({
    connected: true,
    login: record.login,
    method: record.method,
    scopes: record.scopes,
  });
}

export async function savePat(token: string): Promise<AuthStatus> {
  const login = await verifyToken(token);
  const record: AuthRecord = {
    connected: true,
    login,
    method: 'pat',
    scopes: [],
    token,
  };
  await writeStored(STORAGE_KEYS.AUTH, record);
  return AuthStatusSchema.parse({
    connected: true,
    login,
    method: 'pat',
    scopes: [],
  });
}

export async function logout(): Promise<void> {
  await removeStored(STORAGE_KEYS.AUTH);
}

/** 用 /user 验证 token 并取登录名——失败即说明 token 不可用 */
async function verifyToken(token: string): Promise<string> {
  const res = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
    },
  });
  if (!res.ok) {
    throw new Error(`token 验证失败（${res.status}）`);
  }
  const json = (await res.json()) as { login?: string };
  if (!json.login) throw new Error('token 验证失败：未返回登录名');
  return json.login;
}
