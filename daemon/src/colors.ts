/**
 * Workflow colors. The emoji matters as much as the hex: phone notifications show only
 * text, so the emoji is what tells workflows apart on a lock screen. The hex colors the
 * Slack side bar and the web app.
 */
export const palette = [
  { name: 'blue', hex: '#3B82F6', emoji: '🔵' },
  { name: 'orange', hex: '#F97316', emoji: '🟠' },
  { name: 'green', hex: '#22C55E', emoji: '🟢' },
  { name: 'purple', hex: '#A855F7', emoji: '🟣' },
  { name: 'red', hex: '#EF4444', emoji: '🔴' },
  { name: 'yellow', hex: '#EAB308', emoji: '🟡' },
  { name: 'brown', hex: '#A16207', emoji: '🟤' },
  { name: 'black', hex: '#334155', emoji: '⚫' },
] as const;

export const colorFor = (index: number) => palette[((index % palette.length) + palette.length) % palette.length];
