/**
 * 終了の処理(設計書 §13 T44)。SIGTERM・SIGINT で、次の順に行う。
 * 1. 新しい接続を止める(listen を閉じ、待機中の接続を閉じる)
 * 2. 処理中のリクエストを終える
 * 3. WebSocket を閉じる(app.close の preClose で、全接続を閉じる)
 * 4. 削除キューの定期処理を止め、DB の接続を閉じる
 * 時間内に終わらなければ、強制的に終了する(終了コード 1)。
 */
export interface ShutdownDeps {
  app: {
    close(): Promise<unknown>;
    log: { info(msg: string): void; error(obj: unknown, msg?: string): void };
  };
  /** 削除キューの定期処理 */
  deletionWorker: { stop(): void };
  /** DB の接続を閉じる */
  closeDb: () => Promise<unknown>;
  /**
   * 処理が終わって、待機状態(keep-alive)になった接続を、閉じる。
   * server.close() は、待機中の接続が、自分で閉じるまで(数秒〜)待つため、閉じている間、繰り返し呼ぶ。
   */
  closeIdleConnections?: () => void;
  exit: (code: number) => void;
  /** 強制終了までの時間(ミリ秒)。既定は 15 秒 */
  timeoutMs?: number;
}

export function createShutdown(deps: ShutdownDeps) {
  let running: Promise<void> | undefined;

  return function shutdown(signal: string): Promise<void> {
    // 合図が重ねて届いても、処理は 1 回だけ
    if (running) return running;
    deps.app.log.info(`${signal} を受け取りました。終了します`);
    running = (async () => {
      const timer = setTimeout(() => {
        deps.app.log.error({ signal }, '終了が間に合わなかったため、強制終了します');
        deps.exit(1);
      }, deps.timeoutMs ?? 15_000);
      timer.unref();
      let code = 0;
      try {
        deps.deletionWorker.stop();
        const idleTimer = setInterval(() => deps.closeIdleConnections?.(), 100);
        try {
          await deps.app.close();
        } finally {
          clearInterval(idleTimer);
        }
        await deps.closeDb();
      } catch (error) {
        deps.app.log.error({ err: error }, '終了の処理に失敗しました');
        code = 1;
      }
      clearTimeout(timer);
      deps.exit(code);
    })();
    return running;
  };
}
