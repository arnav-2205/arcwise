const TABLE = 'users';
export const all = (db: Db) => db.query(`SELECT * FROM ${TABLE} WHERE active = true`);
