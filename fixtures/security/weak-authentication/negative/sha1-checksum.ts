import crypto from 'crypto';

export const checksum = (fileBuffer: Buffer) => crypto.createHash('sha1').update(fileBuffer).digest('hex');
