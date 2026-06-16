import PgBoss from "pg-boss";

export function createBoss(databaseUrl: string) {
  const boss = new PgBoss(databaseUrl);
  boss.on("error", (error) => {
    console.error("pg-boss error", error);
  });

  return boss;
}

export async function startBoss(databaseUrl: string) {
  const boss = createBoss(databaseUrl);
  await boss.start();
  return boss;
}

