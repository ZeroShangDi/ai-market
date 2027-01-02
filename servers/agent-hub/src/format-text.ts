export function formatText(template: string, ...values: unknown[]): string {
  return template.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)]));
}
