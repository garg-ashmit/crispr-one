import type { Redis } from 'ioredis';

// oidc-provider storage adapter on Valkey. Every model is one JSON string with a TTL, plus small index keys:
// grant -> its tokens (revoke a whole grant at once), session uid -> session id, user code -> device code.
const GRANTABLE = new Set(['AccessToken', 'AuthorizationCode', 'RefreshToken', 'DeviceCode', 'BackchannelAuthenticationRequest']);

const key = (model: string, id: string): string => `oidc:${model}:${id}`;
const grantKey = (id: string): string => `oidc:grant:${id}`;
const uidKey = (uid: string): string => `oidc:uid:${uid}`;
const userCodeKey = (code: string): string => `oidc:userCode:${code}`;

type Payload = Record<string, unknown> & { grantId?: string; uid?: string; userCode?: string; consumed?: number };

export function valkeyAdapter(redis: Redis) {
  return class ValkeyAdapter {
    constructor(private readonly model: string) {}

    async upsert(id: string, payload: Payload, expiresIn: number): Promise<void> {
      const k = key(this.model, id);
      const m = redis.multi();
      m.set(k, JSON.stringify(payload), 'EX', expiresIn);
      if (GRANTABLE.has(this.model) && payload.grantId) {
        const gk = grantKey(payload.grantId);
        m.rpush(gk, k);
        // the index lives as long as its longest token
        const ttl = await redis.ttl(gk);
        if (ttl < expiresIn) m.expire(gk, expiresIn);
      }
      if (payload.uid) m.set(uidKey(payload.uid), id, 'EX', expiresIn);
      if (payload.userCode) m.set(userCodeKey(payload.userCode), id, 'EX', expiresIn);
      await m.exec();
    }

    async find(id: string): Promise<Payload | undefined> {
      const raw = await redis.get(key(this.model, id));
      return raw ? (JSON.parse(raw) as Payload) : undefined;
    }

    async findByUid(uid: string): Promise<Payload | undefined> {
      const id = await redis.get(uidKey(uid));
      return id ? this.find(id) : undefined;
    }

    async findByUserCode(code: string): Promise<Payload | undefined> {
      const id = await redis.get(userCodeKey(code));
      return id ? this.find(id) : undefined;
    }

    async consume(id: string): Promise<void> {
      const k = key(this.model, id);
      const raw = await redis.get(k);
      if (!raw) return;
      const p = JSON.parse(raw) as Payload;
      p.consumed = Math.floor(Date.now() / 1000);
      await redis.set(k, JSON.stringify(p), 'KEEPTTL');
    }

    async destroy(id: string): Promise<void> {
      await redis.del(key(this.model, id));
    }

    async revokeByGrantId(grantId: string): Promise<void> {
      const gk = grantKey(grantId);
      const keys = await redis.lrange(gk, 0, -1);
      if (keys.length) await redis.del(...keys);
      await redis.del(gk);
    }
  };
}
