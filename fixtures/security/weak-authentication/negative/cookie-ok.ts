import session from 'express-session';

export const mw = session({ secret: process.env.S!, cookie: { secure: process.env.NODE_ENV === 'production', httpOnly: true } });
export const flags = { secure: false };
