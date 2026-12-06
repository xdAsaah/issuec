// 长任务状态持久化（ADR-014）。
//
// 解决的问题：MV3 SW 空闲约 30 秒被终止，sidepanel 的回调永远不会返回，
// 用户看到永久 loading。这里把任务状态落盘，让 sidepanel 能主动查询。
//
// 明确边界：只保证「UI 不卡死」，不保证「任务跨 SW 重启续跑」。
// 真正的断点续跑需要把任务拆成可重入阶段，成本远高于收益。
import { PROMPT_VERSION, STORAGE_KEYS } from '@shared/constants';
import {
  JobRecordSchema,
  type IssueKey,
  type JobRecord,
  type JobStatus,
  type TriageStage,
} from '@shared/types';

import { readStored, removeStored, writeStored } from './storage';

function jobKeyOf(key: IssueKey): string {
  return STORAGE_KEYS.jobKey(key.owner, key.repo, key.number);
}

export async function startJob(key: IssueKey, now = Date.now()): Promise<JobRecord> {
  const record: JobRecord = {
    key,
    status: 'running',
    stage: 'fetching',
    startedAt: now,
    updatedAt: now,
    errorCode: null,
    promptVersion: PROMPT_VERSION,
  };
  await writeStored(jobKeyOf(key), record);
  return record;
}

export async function updateJobStage(
  key: IssueKey,
  stage: TriageStage,
  now = Date.now()
): Promise<void> {
  const current = await readStored<JobRecord>(
    jobKeyOf(key),
    (v): v is JobRecord => JobRecordSchema.safeParse(v).success
  );
  if (!current || current.status !== 'running') return;
  await writeStored(jobKeyOf(key), { ...current, stage, updatedAt: now });
}

export async function finishJob(key: IssueKey, now = Date.now()): Promise<void> {
  await settle(key, 'done', null, now);
}

export async function failJob(key: IssueKey, errorCode: string, now = Date.now()): Promise<void> {
  await settle(key, 'failed', errorCode, now);
}

async function settle(
  key: IssueKey,
  status: JobStatus,
  errorCode: string | null,
  now: number
): Promise<void> {
  const current = await readStored<JobRecord>(
    jobKeyOf(key),
    (v): v is JobRecord => JobRecordSchema.safeParse(v).success
  );
  const base: JobRecord = current ?? {
    key,
    status: 'running',
    stage: null,
    startedAt: now,
    updatedAt: now,
    errorCode: null,
    promptVersion: PROMPT_VERSION,
  };
  await writeStored(jobKeyOf(key), { ...base, status, stage: null, errorCode, updatedAt: now });
}

export async function getJob(key: IssueKey): Promise<JobRecord | null> {
  return readStored<JobRecord>(jobKeyOf(key), (v): v is JobRecord =>
    JobRecordSchema.safeParse(v).success
  );
}

export async function clearJob(key: IssueKey): Promise<void> {
  await removeStored(jobKeyOf(key));
}

/**
 * 判断 job 是否已失效（ADR-014）。
 *
 * running 且超过 JOB_STALE_MS 未更新 → 视为 SW 已被终止，任务不会再有结果。
 * 调用方据此把 UI 从 loading 切到「可重试」状态，而不是无限等待。
 */
export function isStale(job: JobRecord, staleMs: number, now = Date.now()): boolean {
  return job.status === 'running' && now - job.updatedAt > staleMs;
}
