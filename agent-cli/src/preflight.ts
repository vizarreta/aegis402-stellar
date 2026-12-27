type AgentSnapshot = {
  active: boolean;
  expired: boolean;
  policy: { maxPerTxXlm: number; remainingDailyBudgetXlm: number; maxTxPerMinute: number };
  state: { txThisMinute: number };
};

export function evaluatePolicy(agent: AgentSnapshot | undefined, amount: number, paused: boolean, tokenAllowed: boolean, merchantAllowed: boolean) {
  const blockers: { code: number; message: string }[] = [];
  function block(code: number, name: string, reason: string) {
    blockers.push({ code, message: `${name} (#${code}): ${reason}` });
  }
  if (paused) block(1, "VaultPaused", "The owner paused all spending.");
  if (!agent) block(10, "AgentNotFound", "No matching session key registered.");
  if (agent && !agent.active) block(11, "AgentRevoked", "The owner revoked this session.");
  if (agent?.expired) block(12, "SessionExpired", "The session key has expired.");
  if (!tokenAllowed) block(13, "TokenNotAllowed", "The token is outside the allowlist.");
  if (!merchantAllowed) block(4, "MerchantNotAllowed", "The recipient is outside the allowlist.");
  if (agent) {
    const { maxPerTxXlm, remainingDailyBudgetXlm, maxTxPerMinute } = agent.policy;
    if (amount > maxPerTxXlm) block(5, "ExceedsTxLimit", `${amount} XLM exceeds the ${maxPerTxXlm} XLM cap.`);
    if (amount > remainingDailyBudgetXlm) block(6, "ExceedsDailyLimit", `Only ${remainingDailyBudgetXlm} XLM left in this window.`);
    if (agent.state.txThisMinute >= maxTxPerMinute) block(7, "RateLimitExceeded", `Limit of ${maxTxPerMinute} payments per minute reached.`);
  }
  return blockers;
}
