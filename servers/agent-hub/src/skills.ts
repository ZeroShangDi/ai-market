import copyText from './resources/skills.json';
/** Conservative TTS guard: style belongs to the skill; this only removes things a voice should not read. */
export function cleanForSpeech(text: string): string {
  let value = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.、)]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/(?:https?:\/\/|www\.)\S+/gi, '')
    .replace(/\[\d{1,3}\]/g, '')
    .replace(/^\s*(?:[•●▪◆▶]|\d+[、）])\s*/gm, '')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D`*_~|【】「」『』]/gu, '')
    .replace(/[→⇒]/g, copyText.range)
    .replace(/\s+/g, ' ')
    .trim();
  if (value.length > 1200) {
    const cut = value.slice(0, 1200);
    const stop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'));
    value = stop > 200 ? cut.slice(0, stop + 1) : cut + '。';
  }
  return value;
}
