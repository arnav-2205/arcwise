import session from 'express-session';

export const mw = session({ secret: process.env.S!, cookie: { secure: false, httpOnly: false } });
