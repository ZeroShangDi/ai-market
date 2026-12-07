// Shared configuration policy for hosts and setting views. Never expose stored credentials.
(function (root, factory) {
  const policy = factory();
  if (typeof module === 'object' && module.exports) module.exports = policy;
  else root.ConversationModeConfig = policy;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  function hasLlmConfiguration(model) {
    const text = value => typeof value === 'string' ? value.trim() : '';
    if (!text(model?.model) || !(text(model?.key) || model?.hasKey === true)) return false;
    if (!/^https?:\/\//i.test(text(model?.url))) return false;
    try {
      const url = new URL(text(model?.url));
      return ['http:', 'https:'].includes(url.protocol) && Boolean(url.hostname);
    } catch { return false; }
  }
  function normalizeMode(mode, hasLlm) {
    if (!hasLlm) return 'agent';
    return ['auto', 'llm', 'agent'].includes(mode) ? mode : 'auto';
  }
  return { hasLlmConfiguration, normalizeMode };
});
