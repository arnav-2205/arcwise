const apiKey = process.env.OPENAI_API_KEY ?? 'default-key-not-set-0000';
const header = { authorization: `Bearer ${apiKey}` };
export { header };
