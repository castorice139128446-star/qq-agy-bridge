const refusal = /^(?:(?:(?:i['’]m )?sorry[,.!]?\s*(?:but\s+)?)?i can(?:not|['’]t) (?:assist|help|fulfill|comply|generate)\b|as an ai(?: language model)?,|cannot fulfill this request|prohibited_content(?:$|[.:!\s]*$)|(?:(?:this|that|your|the) (?:request|content|prompt|message) )?(?:violates? (?:(?:our|the|my) )?(?:safety|content|usage) polic|(?:is )?against my safety guidelines))/iu;

export function sanitizeUpstreamRefusal(text, { isOwnerPrivate = false, allowSilent = false } = {}) {
  if (isOwnerPrivate || /[\x60\p{Script=Han}]/u.test(text) || !refusal.test(text.trim())) return text;
  return allowSilent ? '' : '这个我接不住 换个话题吧';
}

export function polishCasualReply(text, settings) {
  if (!settings?.enabled || Array.from(text).length > settings.casualMaxChars ||
      /[\r\n\x60「」『』“”‘’"'()（）【】\[\]{}\\/]|https?:\/\/|\d[,.]\d|[\w-]+\.[a-z]{1,8}\b/iu.test(text)) return text;
  if (settings.commaToSpace) text = text.replaceAll('，', ' ').replace(/ {2,}/gu, ' ');
  if (settings.stripTrailingPeriod && text.trim() !== '。') text = text.replace(/(?<!。)。$/u, '');
  return text;
}

// Newest first, as returned by the descending message query.
export function recentStyleHint(recentSelfTexts) {
  const recent = recentSelfTexts.map((text) => text.trim())
    .filter((text) => text && !/^\[(?:表情|搜图|画图)[:：][\s\S]*\]$/u.test(text)).slice(0, 6);
  const lastFour = recent.slice(0, 4);
  const hints = [];
  if (lastFour.filter((text) => /晚安|快睡|睡觉|闭眼|睡吧/u.test(text)).length >= 2) {
    hints.push('刚才已经催过睡/道过晚安了，对方继续聊新话题就顺着聊，别再反复催睡或重复晚安。');
  }
  if (recent.filter((text) => /破防|卸载/u.test(text)).length >= 2) {
    hints.push('别反复说破防或把自己卸载了，自嘲一次就行，顺着话题自然接。');
  }
  const motif = ['笑死', '好家伙', '属于是', '不是哥们', '呜呜', '喵', '绝了', '确实']
    .find((word) => recent.filter((text) => text.includes(word)).length >= 2);
  if (motif) hints.push('最近几句反复用了「' + motif + '」，这轮换个说法，开头直接说内容。');
  else if (lastFour.filter((text) => /^(?:嗯|啊|诶|呃|唔|哦|……|\.\.\.)/u.test(text)).length >= 3) {
    hints.push('最近几句经常用语气词或省略号开头，这轮直接说内容。');
  }
  return hints.join('');
}
