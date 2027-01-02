const decisionPrompt = require('node:fs').readFileSync(require('node:path').join(__dirname,'decision.md'),'utf8');
async function decide(direct, message, question, signal, facts = [], responsibility) {
  if (!direct?.request) return;
  const timeout = AbortSignal.timeout(20000);
  try {
    const sources = facts.length ? facts : [message];
    const candidates = sources.flatMap(text=>text.split(/[。！？，；\n]/u))
      .map(text=>text.trim()).filter(text=>text && text.length<=120)
      .map((text,index)=>({index,text}));
    const reply = await direct.request([
      {role:'system',content:decisionPrompt},
      {role:'user',content:JSON.stringify({responsibility,message,question,facts,candidates})}
    ],undefined,signal ? AbortSignal.any([signal,timeout]) : timeout);
    if (reply.tool_calls?.length) return;
    const choice = JSON.parse(reply.content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1'));
    if (choice.kind === 'fact' && Number.isInteger(choice.index))
      return candidates[choice.index]?.text;
    if (choice.kind === 'fact' && typeof choice.answer === 'string' &&
        choice.answer.trim() && choice.answer.length <= 120 && [message,...facts].some(text=>text.includes(choice.answer)))
      return choice.answer;
    if (choice.kind === 'local' && typeof choice.answer === 'string' && choice.answer.trim() && choice.answer.length <= 240)
      return choice.answer.trim();
  } catch { /* Uncertain decisions stay with the user. */ }
}
module.exports = { decide };
