import cors from 'cors';

export const a = cors({ origin: ['https://a.example'], credentials: true });
export const b = cors({ origin: '*' });
