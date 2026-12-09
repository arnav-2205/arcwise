export const shuffle = <T>(arr: T[]) => [...arr].sort(() => Math.random() - 0.5);
export const color = () => (Math.random() > 0.5 ? 'red' : 'blue');
export const tokenCount = Math.floor(Math.random() * 5);
