import https from 'https';

export const call = (host: string) => https.request({ host, rejectUnauthorized: true });
export const note = 'rejectUnauthorized: false is dangerous';
