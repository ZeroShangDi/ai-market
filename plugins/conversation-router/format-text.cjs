function formatText(template, ...values) {
  return template.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)]));
}
module.exports = { formatText };
