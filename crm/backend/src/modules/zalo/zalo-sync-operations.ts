import { createHash, randomUUID } from 'node:crypto';
import type { RedisClient } from '../../shared/redis-client.js';

export type SyncTarget = 'contacts' | 'history' | 'phone-probe';
export type SyncOutcome = {
  status: 'completed' | 'partial' | 'failed';
  code?: string;
  result?: Record<string, number>;
  sources?: { phone: SyncSourceResult; history: SyncSourceResult };
};
type SyncSourceResult = Pick<SyncOutcome, 'status' | 'code' | 'result'>;
export type SyncOperation = {
  operationId: string;
  accountId: string;
  target: SyncTarget;
  acceptedAt: string;
  status: 'pending' | 'interrupted' | SyncOutcome['status'];
  finishedAt: string | null;
  phase?: string;
  code?: string;
  result?: Record<string, number>;
  sources?: { phone: SyncSourceResult; history: SyncSourceResult };
};
type Job = SyncOperation & { leaseUntil: number; deadline: number; maintenance?: boolean; actorId?: string };
type Account = { orgId: string; accountId: string };
type Admission = { requestStatus: 'accepted' | 'existing' | 'busy' | 'conflict'; operation: SyncOperation };
const retentionMs = 24 * 60 * 60_000;

// Keep the active index, lookup records and idempotency mapping in one Redis slot per nick.
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const prefix = ({ orgId, accountId }: Account) => 'zalo-sync:{' + digest(orgId + '\0' + accountId) + '}:';
const redisTime = "local t = redis.call('TIME'); local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000); ";
const admit = redisTime + `
local function getJob(id)
  if not id then return nil end
  return redis.call('GET', ARGV[1] .. 'job:' .. id)
end
local new = cjson.decode(ARGV[2])
local prior = getJob(redis.call('GET', KEYS[4]))
if prior then
  local sameTarget = cjson.decode(prior).target == new.target
  return {sameTarget and 'existing' or 'conflict', prior, tostring(now)}
end
local active = getJob(redis.call('GET', KEYS[1]))
if active then
  local running = cjson.decode(active)
  if running.status == 'pending' and running.leaseUntil > now then
    if new.maintenance or running.maintenance then return {} end
    if running.target ~= new.target or new.target == 'history' then return {'busy', active, tostring(now)} end
    if new.target == 'phone-probe' and new.actorId ~= running.actorId then return {'busy', active, tostring(now)} end
    redis.call('SET', KEYS[4], running.operationId, 'PX', ARGV[3])
    return {'existing', active, tostring(now)}
  end
end
if ARGV[6] ~= '1' then return {} end
new.deadline = now + tonumber(ARGV[5])
new.leaseUntil = math.min(now + tonumber(ARGV[4]), new.deadline)
local raw = cjson.encode(new)
redis.call('SET', KEYS[5], raw, 'PX', ARGV[3])
redis.call('SET', KEYS[1], new.operationId, 'PX', ARGV[3])
if not new.maintenance then
  if new.target ~= 'phone-probe' then redis.call('SET', KEYS[2], new.operationId, 'PX', ARGV[3]) end
  for index = 3, 4 do redis.call('SET', KEYS[index], new.operationId, 'PX', ARGV[3]) end
end
return {'accepted', raw, tostring(now)}
`;
const read = redisTime + `
local id = ARGV[2] ~= '' and ARGV[2] or redis.call('GET', KEYS[1])
if not id then return {} end
local raw = redis.call('GET', ARGV[1] .. 'job:' .. id)
if not raw or cjson.decode(raw).maintenance then return {} end
if ARGV[3] ~= '' and cjson.decode(raw).actorId ~= ARGV[3] then return {} end
return {raw, tostring(now)}
`;
const mutate = redisTime + `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local raw = redis.call('GET', KEYS[2])
if not raw then return 0 end
local job = cjson.decode(raw)
if job.status ~= 'pending' or job.leaseUntil <= now then return 0 end
if ARGV[2] ~= '' then
  local outcome = cjson.decode(ARGV[2])
  for key, value in pairs(outcome) do job[key] = value end
  redis.call('DEL', KEYS[1])
  if #KEYS == 3 then redis.call('DEL', KEYS[3]) end
else
  job.leaseUntil = math.min(now + tonumber(ARGV[3]), job.deadline)
  if ARGV[4] ~= '' then
    local progress = cjson.decode(ARGV[4])
    if progress.result then job.result = progress.result end
    if progress.phase then job.phase = progress.phase end
  end
end
redis.call('SET', KEYS[2], cjson.encode(job), 'KEEPTTL')
return 1
`;

const changePhoneStage = redisTime + `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local raw = redis.call('GET', KEYS[2])
if not raw then return 0 end
local job = cjson.decode(raw)
if job.status ~= 'pending' or job.leaseUntil <= now then return 0 end
if ARGV[2] == '' then redis.call('DEL', KEYS[3]); return 1 end
local memory = redis.call('INFO', 'memory')
local used = tonumber(string.match(memory, 'used_memory:(%d+)')) or 0
local cap = tonumber(string.match(memory, 'maxmemory:(%d+)')) or 0
if cap == 0 then cap = 268435456 end
if used + #ARGV[2] > cap * 0.70 then return -1 end
redis.call('SET', KEYS[3], ARGV[2], 'EX', ARGV[3])
return 1
`;

function project(raw: string, now: string): SyncOperation {
  const { leaseUntil, deadline: _, maintenance: __, actorId: ___, ...operation } = JSON.parse(raw) as Job;
  return operation.status === 'pending' && leaseUntil <= Number(now)
    ? { ...operation, status: 'interrupted', finishedAt: new Date(leaseUntil).toISOString(), code: 'ZALO_SYNC_LEASE_EXPIRED' }
    : operation;
}

export class ZaloSyncOperations {
  constructor(
    private readonly redis: RedisClient,
    private readonly leaseMs = 60_000,
    private readonly maxRunMs = 30 * 60_000,
  ) {}

  async start(account: Account, actorId: string, target: SyncTarget, key: string, canCreate: boolean, maintenance = false): Promise<Admission | null> {
    const base = prefix(account);
    const operation = {
      operationId: randomUUID(), accountId: account.accountId, target, status: 'pending',
      acceptedAt: new Date().toISOString(), finishedAt: null, ...(maintenance && { maintenance }),
      ...(target === 'phone-probe' && { actorId }),
    };
    const request = base + 'request:' + digest(JSON.stringify([actorId, key]));
    const [requestStatus, raw, now] = await this.redis.eval(admit, 5,
      base + 'active', base + 'latest', base + 'latest:' + target + (target === 'phone-probe' ? ':' + digest(actorId) : ''),
      request, base + 'job:' + operation.operationId,
      base, JSON.stringify(operation), retentionMs, this.leaseMs, this.maxRunMs, canCreate ? '1' : '0',
    ) as [Admission['requestStatus']?, string?, string?];
    return requestStatus && raw && now ? { requestStatus, operation: project(raw, now) } : null;
  }

  async maintain<T>(account: Account, work: (checkpoint: () => Promise<void>) => Promise<T>): Promise<{ value: T } | null> {
    const job = await this.start(account, '', 'history', randomUUID(), true, true);
    if (job?.requestStatus !== 'accepted') return null;
    const state: { result: { value: T } | null } = { result: null };
    let failure: unknown;
    const outcome = await this.run(account, job.operation.operationId, async checkpoint => {
      try {
        state.result = { value: await work(checkpoint) };
        return { status: 'completed' };
      } catch (error) {
        failure = error;
        return { status: 'failed' };
      }
    });
    if (failure) throw failure;
    if (!outcome) throw new Error('ZALO_SYNC_LEASE_EXPIRED');
    return state.result;
  }

  async cancel(account: Account, operationId: string, current: SyncOperation, stageKey?: string) {
    if (current.operationId !== operationId || current.status !== 'pending') return null;
    const outcome: SyncOutcome = { status: 'partial', code: 'ZALO_SYNC_CANCELLED', result: current.result };
    return await this.update(account, operationId, outcome, undefined, stageKey) ? outcome : null;
  }

  async read(account: Account, filter: { operationId?: string; target?: SyncTarget; actorId?: string }) {
    const base = prefix(account);
    const index = base + 'latest' + (filter.target ? ':' + filter.target : '')
      + (filter.target === 'phone-probe' && filter.actorId ? ':' + digest(filter.actorId) : '');
    const [raw, now] = await this.redis.eval(read, 1, index, base, filter.operationId ?? '', filter.actorId ?? '') as [string?, string?];
    return raw && now ? project(raw, now) : null;
  }

  async changePhoneStage(account: Account, operationId: string, stageKey: string, envelope?: Buffer, ttl?: number) {
    const base = prefix(account);
    return Number(await this.redis.eval(changePhoneStage, 3, base + 'active', base + 'job:' + operationId, stageKey,
      operationId, envelope ?? '', ttl ?? 0));
  }

  /** A lost lease permanently fences this worker, even if Redis reconnects. */
  private async update(account: Account, operationId: string, outcome?: SyncOutcome, progress?: { result: Record<string, number>; phase?: string }, stageKey?: string) {
    const base = prefix(account);
    const keys = [base + 'active', base + 'job:' + operationId, ...(stageKey ? [stageKey] : [])];
    return Number(await this.redis.eval(mutate, keys.length, ...keys, operationId,
      outcome ? JSON.stringify({ ...outcome, finishedAt: new Date().toISOString() }) : '', this.leaseMs, progress ? JSON.stringify(progress) : '')) === 1;
  }

  async run(account: Account, operationId: string, work: (checkpoint: () => Promise<void>, progress: (result: Record<string, number>, phase?: string) => Promise<void>) => Promise<SyncOutcome>) {
    let lost = false;
    let pulse: Promise<void> | undefined;
    const checkpoint = async () => {
      if (lost) throw new Error('ZALO_SYNC_LEASE_EXPIRED');
      if (!pulse) pulse = this.update(account, operationId).then(alive => { lost = !alive; }).finally(() => { pulse = undefined; });
      try {
        await pulse;
      } catch (error) {
        lost = true;
        throw error;
      }
      if (lost) throw new Error('ZALO_SYNC_LEASE_EXPIRED');
    };
    const heartbeat = setInterval(() => void checkpoint().catch(() => clearInterval(heartbeat)), Math.max(100, this.leaseMs / 3));
    heartbeat.unref();
    try {
      await checkpoint();
      let outcome: SyncOutcome;
      try {
        outcome = await work(checkpoint, async (result, phase) => {
          if (lost || !await this.update(account, operationId, undefined, { result, phase })) {
            lost = true;
            throw new Error('ZALO_SYNC_LEASE_EXPIRED');
          }
        });
      } catch {
        outcome = { status: 'failed', code: 'ZALO_SYNC_FAILED' };
      }
      return !lost && await this.update(account, operationId, outcome) ? outcome : null;
    } finally {
      clearInterval(heartbeat);
      await pulse?.catch(() => {});
    }
  }
}
