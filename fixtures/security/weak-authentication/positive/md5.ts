import crypto from 'crypto';

export const hashPw = (password: string) => crypto.createHash('md5').update(password).digest('hex');
