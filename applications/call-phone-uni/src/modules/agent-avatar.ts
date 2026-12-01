/** Built-in product icons remain usable without a desktop connection. */
export function agentAvatar(binding: { agentId: string; icon?: string }, connected = true): string {
  const product = binding.agentId.startsWith('codex') ? 'codex' : binding.agentId.startsWith('claude') ? 'claude' : binding.agentId === 'dsh' ? 'dsh' : '';
  const icon = binding.icon || '';
  if (connected && /^(data:image\/|https?:\/\/)/.test(icon)) return icon;
  const builtin = connected && ['dsh', 'codex', 'claude'].includes(icon) ? icon : product;
  return builtin ? `/static/agent-icons/${builtin}.png` : '';
}
