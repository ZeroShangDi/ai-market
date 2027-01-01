// Legacy automatic mode only. A host with bound function calls owns its tool selection.
const prompt = require('./skills.cjs').skill('live-intent');

async function liveIntent(model, turn) {
  const direct = reason => ({target:'direct', reply:'voice', needsTask:false, needsSearch:false, reason});
  if (!turn.text.trim() || turn.text.length > 4000) return direct('call-clarify');
  try {
    const output = await model.complete([
      {role:'system', content:prompt},
      {role:'user', content:JSON.stringify({history:turn.history.slice(-4).map(row =>
        ({role:row.role, content:row.content.slice(0,500)})), current:turn.text})}
    ]);
    const { action, explicit } = JSON.parse(output);
    if (action === 'status' || action === 'history') {
      return {target:'read', reply:'voice', query:action, needsTask:false, needsSearch:false, reason:'call-read'};
    }
    if (explicit === true && (action === 'new' || action === 'search')) {
      return {target:'agent', reply:'voice', needsTask:action === 'new', needsSearch:action === 'search', reason:'call-request'};
    }
    if (['stop','append','resume','approval'].includes(action)) return direct('call-unbound');
    return direct(action === 'discuss' ? 'call-discussion' : 'call-clarify');
  } catch {
    return direct('call-clarify');
  }
}
module.exports = {liveIntent};
