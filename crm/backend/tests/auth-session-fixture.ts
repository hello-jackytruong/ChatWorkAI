import { randomUUID } from 'node:crypto';
import type { FastifyInstance, HTTPMethods } from 'fastify';
import type { Pool } from 'pg';

export async function signFixtureAccess(
  app: FastifyInstance,
  pool: Pool,
  id: string,
  orgId: string,
) {
  const familyId = randomUUID();
  const { rows } = await pool.query<{ role: string; version: number; email: string | null }>(
    'SELECT role, jwt_token_version AS version, email FROM users WHERE id=$1 AND org_id=$2',
    [id, orgId],
  );
  const user = rows[0];
  if (!user) throw new Error('Missing fixture principal');
  await pool.query(
    `INSERT INTO refresh_tokens(id,user_id,token_hash,token_version,family_id,expires_at)
      VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes')`,
    [randomUUID(), id, randomUUID(), user.version, familyId],
  );
  return app.jwt.sign(
    { id, orgId, role: user.role, email: user.email ?? id, tv: user.version, sid: familyId, typ: 'access' },
    { expiresIn: '15m' },
  );
}

export async function injectFixtureStdio(
  app: FastifyInstance,
  browserToken: string,
  method: HTTPMethods,
  url: string,
  payload?: object,
) {
  const issued = await app.inject({
    method: 'POST', url: '/api/v1/mcp/stdio/authorize', payload: { method, url },
    headers: { authorization: 'Bearer ' + browserToken },
  });
  if (issued.statusCode !== 200) return issued;
  return app.inject({ method, url, payload, headers: { authorization: 'McpStdio ' + issued.json().credential } });
}
