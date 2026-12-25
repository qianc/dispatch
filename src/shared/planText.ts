// The plan of a planning session goes in front of every message its agent gets (DISP-317): it does
// not depend on what the chat still remembers. The chat keeps the message as it was typed.
const HEADER = 'The plan as it stands now (kept by Dispatch):';
const END = '(End of the plan. The message:)';

export const withPlan = (plan: string, message: string) => `${HEADER}\n\n${plan}\n\n${END}\n\n${message}`;

/** The message alone (the fake agent answers what was typed). */
export function withoutPlan(text: string): string {
  const at = text.startsWith(HEADER) ? text.lastIndexOf(`\n\n${END}\n\n`) : -1;
  return at < 0 ? text : text.slice(at + END.length + 4);
}
