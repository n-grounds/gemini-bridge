export interface ChatMessage {
  role?: string;
  content?: unknown;
  name?: string;
}

/** Flattens an OpenAI content field (string or array of parts) into plain text. */
export function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        const value = part as Record<string, unknown>;
        if (typeof value.text === 'string') return value.text;
        if (value.type === 'image_url' || value.type === 'input_image') return '[image omitted]';
      }
      return '';
    })
    .filter((chunk) => chunk !== '')
    .join('\n');
}

/**
 * Turns a chat-completions message list into a single prompt for the Gemini web
 * input box. Gemini's own history is not used: every request gets a fresh chat
 * and the whole conversation is flattened into the prompt.
 */
export function buildPrompt(messages: ChatMessage[]): string {
  const system: string[] = [];
  const turns: { role: 'user' | 'assistant'; text: string }[] = [];

  for (const message of messages) {
    const text = contentToText(message.content).trim();
    if (!text) continue;
    if (message.role === 'system' || message.role === 'developer') system.push(text);
    else if (message.role === 'assistant') turns.push({ role: 'assistant', text });
    else turns.push({ role: 'user', text });
  }

  const instructions = system.join('\n\n');
  if (turns.length === 1 && turns[0]!.role === 'user') {
    return instructions ? `${instructions}\n\n${turns[0]!.text}` : turns[0]!.text;
  }

  const blocks: string[] = [];
  if (instructions) blocks.push(instructions);
  for (const turn of turns) blocks.push(`${turn.role === 'user' ? 'User' : 'Assistant'}: ${turn.text}`);
  return blocks.join('\n\n');
}

/** Rough token estimate, only used to fill the usage block. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}
