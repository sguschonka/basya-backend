import { Injectable, OnApplicationShutdown } from "@nestjs/common";
import { Pool, PoolClient } from "pg";

export function makePool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    application_name: "basya-backend",
    max: 8,
    connectionTimeoutMillis: 3500,
    idleTimeoutMillis: 15000,
    statement_timeout: 10000,
    lock_timeout: 3000,
    idle_in_transaction_session_timeout: 12000,
    query_timeout: 12000,
  });
  pool.on("error", () => process.stderr.write("DATABASE_CONNECTION_LOST\n"));
  return pool;
}

@Injectable()
export class Database implements OnApplicationShutdown {
  readonly pool: Pool;
  private closing?: Promise<void>;

  constructor(connectionString: string) {
    this.pool = makePool(connectionString);
  }

  async transaction<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  close() {
    return (this.closing ??= this.pool.end());
  }

  onApplicationShutdown() {
    return this.close();
  }
}
