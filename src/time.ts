export const now = () => new Date().toISOString();
export const today = () => now().slice(0, 10);
