import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
const run = promisify(execFile);

/** A private Unix socket isolates each suite, including concurrent processes using the same port. */
export async function createChatbotDb(initialMigrationConfig?: string) {
  const dir = await mkdtemp('/tmp/zcrm-chatbot-test-');
  const data = join(dir, 'data');
  const url = `postgresql://postgres@localhost:55684/postgres?host=${encodeURIComponent(dir)}`;
  const options = `-k ${dir} -p 55684 -c listen_addresses='' -c unix_socket_permissions=0700 -c timezone=UTC`;
  let started = false;
  let pool: pg.Pool | undefined;
  async function migrate(config?: string) {
    await run('npm', ['exec', '--offline', '--', 'prisma', 'migrate', 'deploy', ...(config ? ['--config', config] : [])], {
      env: { ...process.env, DATABASE_URL: url, MIGRATION_DATABASE_URL: url, DOTENV_CONFIG_PATH: '/dev/null' },
      timeout: 180_000,
    });
  }
  async function close() {
    try {
      await pool?.end();
    } finally {
      if (started) await run('pg_ctl', ['-D', data, '-w', '-m', 'fast', 'stop']);
      await rm(dir, { recursive: true, force: true });
    }
  }
  try {
    await run('initdb', ['-D', data, '-U', 'postgres', '-A', 'trust', '--no-locale', '-E', 'UTF8']);
    await run('pg_ctl', ['-D', data, '-l', join(dir, 'pg.log'), '-o', options, '-w', 'start']);
    started = true;
    await migrate(initialMigrationConfig);
    pool = new pg.Pool({ connectionString: url });
    async function restart() {
      await pool!.end();
      pool = undefined;
      await run('pg_ctl', [
        '-D',
        data,
        '-l',
        join(dir, 'pg.log'),
        '-o',
        options,
        '-m',
        'fast',
        '-w',
        'restart',
      ]);
      pool = new pg.Pool({ connectionString: url });
    }
    return {
      url,
      get pool() {
        return pool!;
      },
      restart,
      migrate,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

/** Keep provider traffic on suite-owned loopback HTTP servers. */
export function mockChatbotProviderHttp(
  actual: typeof import('../src/modules/ai/providers/provider-http.js'),
) {
  const fixture = /^http:\/\/127\.0\.0\.1:\d+(?:\/|$)/;
  return {
    ...actual,
    validateProviderBaseUrl: (url: string) => fixture.test(url) ? url : actual.validateProviderBaseUrl(url),
    providerFetch: (url: string, input: RequestInit) => {
      if (!fixture.test(url)) throw new Error('Unexpected provider request outside the chatbot fixture.');
      return fetch(url, { ...input, redirect: 'error' });
    },
  };
}
