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
 * input box. This is what a fresh Gemini chat gets: the whole conversation is
 * flattened into the prompt because that chat has no history of its own.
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

/**
 * System instructions plus only the newest user turn. This is what an existing
 * Gemini chat gets: it already holds the earlier turns, so flattening the whole
 * conversation again would duplicate them in the thread.
 */
export function buildTurnPrompt(messages: ChatMessage[]): string {
  const system: string[] = [];
  let latest: string | undefined;

  for (const message of messages) {
    const text = contentToText(message.content).trim();
    if (!text) continue;
    if (message.role === 'system' || message.role === 'developer') system.push(text);
    else if (message.role === 'assistant') continue;
    else latest = text;
  }

  if (!latest) return buildPrompt(messages);
  const instructions = system.join('\n\n');
  return instructions ? `${instructions}\n\n${latest}` : latest;
}

/**
 * Open WebUI sends its own background calls (chat title, tags, follow-up
 * questions) through the same completions endpoint. They announce themselves as
 * `metadata.task` when the connector forwards metadata, and otherwise follow a
 * "### Task: ... ### Guidelines:" prompt template. Neither may join a
 * conversation's Gemini chat.
 */
export function taskKind(metadata: unknown, prompt: string): string | undefined {
  if (metadata && typeof metadata === 'object') {
    const task = (metadata as Record<string, unknown>).task;
    if (typeof task === 'string' && task.trim()) return task.trim();
    if (task && typeof task === 'object') {
      const kinds = Object.keys(task);
      if (kinds.length > 0) return kinds.join('/');
    }
  }
  const head = prompt.slice(0, 800);
  if (/###\s*Task:/i.test(head) && /###\s*Guidelines:/i.test(head)) return 'prompt-template task';
  return undefined;
}

/** Rough token estimate, only used to fill the usage block. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}
