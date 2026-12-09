export async function find(db: Db, id: string) {
  const rows = await db.query(`
    SELECT * FROM users
    WHERE id = '${id}'
  `);
  return rows;
}
