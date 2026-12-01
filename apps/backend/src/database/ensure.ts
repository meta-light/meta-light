import { RECORDER_SQL } from './recorder';

export async function ensureSchema(
  execute: (statement: string) => Promise<void>,
): Promise<void> {
  const statements = RECORDER_SQL.split(/;\s*\n/)
    .map((statement) => statement.trim())
    .filter(Boolean);
  for (const statement of statements) {
    await execute(statement.endsWith(';') ? statement : `${statement};`);
  }
}
