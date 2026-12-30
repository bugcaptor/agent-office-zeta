type Id = 'claude' | 'codex' | 'pi' | 'agy' | 'openrouter';
export const EFFORTS: Record<Id, string[]>;
export function encodedEffort(backend: Id, model: string | null): string | null;
export function namedEffort(backend: Id, effort: unknown): string | null;
export const RECEIVER: Record<Id, string>;
