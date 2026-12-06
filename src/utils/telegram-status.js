const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createTelegramStatusEditor(api, chatId, initialMessageId, {
  minIntervalMs = 1100,
  maxRateLimitRetries = 3
} = {}) {
  let messageId = initialMessageId;
  let lastEditAt = 0;
  let queue = Promise.resolve();
  let lastText = "";

  const editMessageText = (_chatId, _messageId, text, options = {}) => {
    const content = String(text ?? "");
    queue = queue.then(async () => {
      if (content === lastText) return true;
      const wait = Math.max(0, minIntervalMs - (Date.now() - lastEditAt));
      if (wait) await sleep(wait);

      for (let attempt = 0; attempt <= maxRateLimitRetries; attempt++) {
        try {
          await api.editMessageText(chatId, messageId, content, options);
          lastEditAt = Date.now();
          lastText = content;
          return true;
        } catch (error) {
          const description = String(error?.description || error?.message || error);
          const retryAfterRaw = error?.parameters?.retry_after ?? error?.error?.parameters?.retry_after;
          const hasRetryAfter = retryAfterRaw !== undefined && retryAfterRaw !== null && Number.isFinite(Number(retryAfterRaw));
          const retryAfter = hasRetryAfter ? Math.max(0, Number(retryAfterRaw)) : 0;
          if (/message is not modified/i.test(description)) {
            lastText = content;
            lastEditAt = Date.now();
            return true;
          }
          if ((hasRetryAfter || /too many requests|flood control/i.test(description)) && attempt < maxRateLimitRetries) {
            console.warn("[BEGG] Telegram rate limit; retrying status update after", retryAfter, "seconds.");
            await sleep((retryAfter + 0.25) * 1000);
            continue;
          }
          if (/message to edit not found|message can't be edited|message identifier is not specified/i.test(description)) {
            try {
              const sent = await api.sendMessage(chatId, content, options);
              messageId = sent.message_id;
              lastText = content;
              lastEditAt = Date.now();
              console.warn("[BEGG] Status message recreated after Telegram rejected the previous message.");
              return true;
            } catch (sendError) {
              console.error("[BEGG] Telegram status notification failed:", sendError?.message || sendError);
              return false;
            }
          }
          console.error("[BEGG] Telegram status notification failed:", description);
          return false;
        }
      }
    }).catch(error => {
      console.error("[BEGG] Telegram status queue failed:", error?.message || error);
      return false;
    });
    return queue;
  };

  return { editMessageText };
}
