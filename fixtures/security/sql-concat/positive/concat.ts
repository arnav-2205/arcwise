export async function listByStatus(db: Db, status: string) {
  const q = "SELECT * FROM tickets WHERE status = '" + status + "'";
  return db.query(q);
}
