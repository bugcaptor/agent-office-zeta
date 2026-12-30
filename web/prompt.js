// 화면과 데몬이 함께 쓴다.
/** 기존 Agent Office의 초상화 프롬프트(buildCodexPortraitPrompt). 색을 무작위로 고르던 줄만 뺐다. */
export function portraitPrompt({ name, role, look }) {
  return [
    'A bust-up character portrait in the visual style of an early-1990s Japanese PC bishoujo game (PC-98 era).',
    'Low-resolution pixel art, visible dithering, a limited indexed color palette, a hand-drawn anime face with a friendly smile, and soft CRT-like shading.',
    'Bright and cute mood: cheerful pastel color grading and soft warm light.',
    'Vertical 3:4 aspect ratio, head-and-shoulders framing, the character facing the viewer.',
    `Character: ${name}, ${/^[aeiou]/i.test(role || 'office worker') ? 'an' : 'a'} ${role || 'office worker'}.`,
    look ? `Appearance details: ${look}.` : '',
    'Generate a single PNG image, portrait orientation, 1024x1536. No text, no watermark, no border.',
  ].filter(Boolean).join('\n');
}
