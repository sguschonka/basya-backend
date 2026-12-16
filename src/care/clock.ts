import { PoolClient } from "pg";

export type CareClock = (transaction: PoolClient) => Promise<Date>;
export const careClock: CareClock = async (transaction) => {
  const result = await transaction.query<{ now: Date }>(
    "SELECT clock_timestamp() AS now",
  );
  return result.rows[0]!.now;
};
