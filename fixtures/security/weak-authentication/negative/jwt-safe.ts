import jwt from 'jsonwebtoken';

export const check = (token: string) => jwt.verify(token, process.env.JWT_SECRET!, { algorithms: ['HS256'] });
