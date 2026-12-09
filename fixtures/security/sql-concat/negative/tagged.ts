import { sql } from './sql';
export const byId = (db: Db, id: string) => db.query(sql`SELECT * FROM users WHERE id = ${id}`);
