export const byId = (db: Db, id: string) => db.query('SELECT * FROM users WHERE id = $1', [id]);
