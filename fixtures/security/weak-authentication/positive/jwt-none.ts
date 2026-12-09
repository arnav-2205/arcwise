import jwt from 'jsonwebtoken';

export const check = (token: string, key: string) => jwt.verify(token, key, { algorithms: ['none'] });
