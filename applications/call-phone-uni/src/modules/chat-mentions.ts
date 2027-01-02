// Only tokens selected from the member list can address an execution environment.
export function mentionParts(text: string, selected: Iterable<string>) {
  const tokens = [...selected].sort((a, b) => b.length - a.length);
  const parts: Array<{ text: string; mention: boolean }> = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '@') continue;
    const token = tokens.find(value => text.startsWith(value, i) &&
      !/^[\p{L}\p{N}_-]/u.test(text.slice(i + value.length)));
    if (!token) continue;
    if (i > start) parts.push({ text: text.slice(start, i), mention: false });
    parts.push({ text: token, mention: true });
    start = i + token.length;
    i = start - 1;
  }
  if (start < text.length) parts.push({ text: text.slice(start), mention: false });
  return parts;
}
