import * as jwt from 'jsonwebtoken';

export const issue = (id: string) => jwt.sign({ id }, 'supersecret');
