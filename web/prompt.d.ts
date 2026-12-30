interface PortraitForm {
  name: string;
  role: string;
  look: string;
  profile?: Record<string, unknown>;
  portrait_extra?: string;
}
export function portraitPrompt(form: PortraitForm): string;
export function composePortraitPrompt(form: PortraitForm): string;
