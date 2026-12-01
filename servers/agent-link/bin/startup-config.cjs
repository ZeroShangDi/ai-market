const MAX_CONFIG_BYTES = 12 * 1024 * 1024;

/** Explicit opt-in keeps ordinary CLI invocations from waiting on an open terminal. */
function readAgentConfig(input = process.stdin, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const finish = (error, value) => {
      clearTimeout(timer);
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      input.pause();
      if (error) reject(error); else resolve(value);
    };
    const onError = () => finish(new Error('无法读取 Agent 启动配置'));
    const onData = chunk => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_CONFIG_BYTES) return finish(new Error('Agent 启动配置超过 12 MiB 上限'));
      chunks.push(Buffer.from(chunk));
    };
    const onEnd = () => {
      let value;
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return finish(new Error('Agent 启动配置不是有效 JSON')); }
      if (!value || !Array.isArray(value.agents)) return finish(new Error('Agent 启动配置缺少 agents 数组'));
      finish(null, value.agents);
    };
    const timer = setTimeout(() => finish(new Error('读取 Agent 启动配置超时')), timeoutMs);
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('error', onError);
    input.resume();
  });
}

module.exports = { readAgentConfig };
