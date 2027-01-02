const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const cache = new Map();
function skill(name) {
  if (!cache.has(name)) cache.set(name, readFileSync(join(__dirname, name + '.md'), 'utf8').trim());
  return cache.get(name);
}
function sections(name) {
  const parts = skill(name).split(/^## ([a-zA-Z]+)$/m);
  const result = {};
  for (let i = 1; i < parts.length; i += 2) result[parts[i]] = parts[i+1].trim();
  return result;
}
module.exports = {skill, sections};
