export interface AccountLimits { device: string; backend: string; windows: { name: string; usedPercent: number; resetsAt: number | null }[]; account?: string; at: number; read?: number; error?: string; note?: string; spent?: { day: number; month: number } }
export function accounts(limits: AccountLimits[] | null, devices: { id: string; name: string }[]): (AccountLimits & { on: string[] })[];
export function same(a: AccountLimits, b: AccountLimits): boolean;
