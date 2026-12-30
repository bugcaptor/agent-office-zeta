export interface Part { kind: 'text' | 'aoz' | 'summary'; text: string }
export function blocks(text: string): { parts: Part[]; skipped: number; open: boolean };
