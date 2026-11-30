import { execFile, spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * PostgreSQL の標準ツール(pg_dump・pg_restore)の呼び出し(設計書 §13 T44)。
 * - local: このマシンの pg_dump・pg_restore を使う(本番のサーバー、CI)
 * - docker: 手元の開発で、ツールを入れていないとき、docker compose の PostgreSQL のコンテナの中のツールを使う
 * パスワードは、コマンドの引数ではなく、環境変数(PGPASSWORD)で渡す。
 */
export type PgMode =
  | {
      kind: 'local';
      /** pg_dump・pg_restore のあるディレクトリ(未指定なら PATH から) */ binDir?: string;
    }
  | { kind: 'docker'; container: string };

function exec(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });
}

/**
 * 使うツールを決める。
 * 1. 環境変数 PG_DOCKER_CONTAINER があれば、そのコンテナ
 * 2. 環境変数 PG_BIN_DIR があれば、そのディレクトリの pg_dump・pg_restore(複数のバージョンを入れているとき、サーバーと同じ 16 を指定する)
 * 3. このマシンに pg_dump があれば、local
 * 4. 実行中の PostgreSQL のコンテナ(名前に postgres を含む)があれば、それ
 * どれもなければ、エラー(入れ方を示す)。
 */
export async function detectPgMode(
  env: Record<string, string | undefined> = process.env,
): Promise<PgMode> {
  if (env.PG_DOCKER_CONTAINER) return { kind: 'docker', container: env.PG_DOCKER_CONTAINER };
  if (env.PG_BIN_DIR) {
    // 指定されたのに使えないときは、黙って別のものに切り替えず、エラーにする(別のバージョンのダンプを、取らないため)
    await exec(path.join(env.PG_BIN_DIR, 'pg_dump'), ['--version']);
    return { kind: 'local', binDir: env.PG_BIN_DIR };
  }
  try {
    await exec('pg_dump', ['--version']);
    return { kind: 'local' };
  } catch {
    // 次へ
  }
  try {
    const names = (await exec('docker', ['ps', '--format', '{{.Names}}'])).split(/\r?\n/);
    const container = names.find((n) => /postgres/i.test(n));
    if (container) return { kind: 'docker', container };
  } catch {
    // docker がない
  }
  throw new Error(
    'pg_dump が見つかりません。PostgreSQL のクライアント(postgresql-client)を入れるか、PG_DOCKER_CONTAINER で、PostgreSQL のコンテナ名を指定してください',
  );
}

interface Connection {
  user: string;
  password: string;
  host: string;
  port: string;
  database: string;
}

function parseConnection(databaseUrl: string): Connection {
  const url = new URL(databaseUrl);
  return {
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    host: url.hostname,
    port: url.port || '5432',
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
  };
}

/** ツールの起動に使う、コマンドと引数(docker のときは、コンテナの中で実行する。接続先は、コンテナの中の PostgreSQL) */
function command(mode: PgMode, tool: 'pg_dump' | 'pg_restore', conn: Connection, args: string[]) {
  const env = { ...process.env, PGPASSWORD: conn.password };
  if (mode.kind === 'local') {
    return {
      file: mode.binDir ? path.join(mode.binDir, tool) : tool,
      args: [
        '--host',
        conn.host,
        '--port',
        conn.port,
        '--username',
        conn.user,
        '--dbname',
        conn.database,
        ...args,
      ],
      env,
    };
  }
  return {
    file: 'docker',
    args: [
      'exec',
      '-i',
      '-e',
      'PGPASSWORD',
      mode.container,
      tool,
      '--username',
      conn.user,
      '--dbname',
      conn.database,
      ...args,
    ],
    env,
  };
}

async function runTool(
  spec: { file: string; args: string[]; env: NodeJS.ProcessEnv },
  io: { stdoutFile?: string; stdinFile?: string },
): Promise<void> {
  const child = spawn(spec.file, spec.args, {
    env: spec.env,
    windowsHide: true,
    stdio: [io.stdinFile ? 'pipe' : 'ignore', io.stdoutFile ? 'pipe' : 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${spec.file} が失敗しました(終了コード ${code}): ${stderr.trim()}`)),
    );
  });
  const streams: Promise<void>[] = [];
  if (io.stdoutFile) streams.push(pipeline(child.stdout!, createWriteStream(io.stdoutFile)));
  if (io.stdinFile) {
    // 先に終了した(失敗した)ときの EPIPE は、終了コードの側で報告する
    streams.push(pipeline(createReadStream(io.stdinFile), child.stdin!).catch(() => undefined));
  }
  await Promise.all([done, ...streams]);
}

/** DB のダンプを、カスタム形式(pg_restore で戻せる。圧縮つき)で、ファイルに書く */
export async function dumpDatabase(databaseUrl: string, file: string, mode: PgMode): Promise<void> {
  const conn = parseConnection(databaseUrl);
  // 所有者・権限は、復元先で付け直すので、含めない(別のユーザー・別のサーバーへ戻せるように)
  const common = ['--format=custom', '--no-owner', '--no-privileges'];
  if (mode.kind === 'local') {
    await runTool(command(mode, 'pg_dump', conn, [...common, '--file', file]), {});
  } else {
    await runTool(command(mode, 'pg_dump', conn, common), { stdoutFile: file });
  }
}

export interface RestoreOptions {
  /** true なら、復元の前に、既存のオブジェクトを削除する(すでにデータがある DB に戻すとき)。既定は false(空の DB に戻す) */
  clean?: boolean;
}

/** ダンプから、DB に復元する。途中で失敗したら、そこで止める(中途半端な復元を、成功にしない) */
export async function restoreDatabase(
  databaseUrl: string,
  file: string,
  mode: PgMode,
  options: RestoreOptions = {},
): Promise<void> {
  const conn = parseConnection(databaseUrl);
  const common = [
    '--no-owner',
    '--no-privileges',
    '--exit-on-error',
    ...(options.clean ? ['--clean', '--if-exists'] : []),
  ];
  if (mode.kind === 'local') {
    await runTool(command(mode, 'pg_restore', conn, [...common, file]), {});
  } else {
    await runTool(command(mode, 'pg_restore', conn, common), { stdinFile: file });
  }
}
