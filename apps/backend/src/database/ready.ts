import { closeDatabase, connectDatabase, queryObjects } from './client';

async function main() {
  await connectDatabase();
  const tables = await queryObjects<{ count: number }>(
    "select count(*) as count from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '\\_cf\\_%' escape '\\'",
  );
  console.log(`D1 ready. Tables: ${Number(tables[0]?.count ?? 0)}`);
  await closeDatabase();
}

main().catch(async (error) => {
  console.error(error);
  await closeDatabase().catch(() => undefined);
  process.exit(1);
});
