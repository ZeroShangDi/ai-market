const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const testSkill = readFileSync(join(__dirname,'roundtrip.md'),'utf8').trim();
const recallSkill = readFileSync(join(__dirname,'recall.md'),'utf8').trim();
exports.steps = [
  ['environment', '环境检查'], ['startup', '启动检查'], ['create', '创建独立会话'],
  ['roundtrip', '消息往返'], ['history', '历史读取'], ['continuation', '同一会话续聊']
];
// One flow for every controller and agent. No provider names or transport details.
exports.run = async ({ control, waitForReply, waitForSession, marker, step, session }) => {
  let status;
  await step('environment', '环境检查', async () => {
    status = await control.getStatus();
    const deadline = Date.now() + 15000;
    while (status.checking && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 500));
      status = await control.getStatus();
    }
    if (!status.installed) throw Error('未安装对应工具');
    if (!status.connected) throw Error(status.reason || '控制器未连接');
    if (!status.workspace?.exists || !status.workspace?.writable) throw Error('默认工作目录不存在或不可访问');
    return '安装、控制器接入和工作目录正常';
  });
  await step('startup', '启动检查', async () => {
    if (!status.available) throw Error(status.reason || 'Agent 当前不可用，请完成登录或处理原应用提示');
    return status.running ? '执行端正在运行' : '执行端支持按需启动，将在创建会话时验证';
  });
  for (const key of ['create', 'send', 'read']) {
    if (!status.capabilities[key]) { const error = Error(`控制器未支持 ${key} 能力`); error.code = 'UNSUPPORTED'; throw error; }
  }
  const prompt = testSkill.replaceAll('{marker}',marker);
  let created; let baseline = ''; let first;
  await step('create', '创建独立会话', async () => {
    created = await control.createSession(`连接测试 ${marker}`, prompt);
    session(created.id);
    if (!created.id) throw Error('未返回有效会话标识');
    return created.initialMessageSent ? '测试会话已建立，并已发送首条测试消息' : '测试会话已建立';
  });
  await step('roundtrip', '消息往返', async () => {
    if (!created.initialMessageSent) {
      await control.prepareSession(created.id);
      baseline = (await waitForSession(control, created.id)).answer.fingerprint;
      await control.sendMessage(created.id, prompt);
    }
    first = await waitForReply(control, created.id, baseline);
    if (!first.answer.text.includes(marker)) throw Error('本轮回复未包含测试标记');
    return '收到本轮回复，随机标记匹配';
  });
  await step('history', '历史读取', async () => {
    const view = await control.readSession(created.id);
    if (!view.messages.some(row => row.role === 'user' && row.text.includes(marker)) ||
        !view.messages.some(row => ['assistant', 'agent', 'bot'].includes(row.role) && row.text.includes(marker))) throw Error('重新读取的历史中缺少测试消息或回复');
    return '重新读取后，测试消息和回复均存在';
  });
  await step('continuation', '同一会话续聊', async () => {
    await control.prepareSession(created.id);
    const before = await waitForSession(control, created.id);
    await control.sendMessage(created.id, recallSkill);
    const view = await waitForReply(control, created.id, before.answer.fingerprint);
    if (!view.answer.text.includes(marker)) throw Error('续聊未能正确复述上一轮标记');
    return '同一会话上下文保留，续聊标记匹配';
  });
};
