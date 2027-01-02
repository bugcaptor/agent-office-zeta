export type IntegrationPhase = 'approval' | 'queued' | 'integrating' | 'integrated' | 'attention';
export const INTEGRATION: Record<IntegrationPhase, string>;
