/** Rates are supplied by the installation, since hosted and negotiated provider prices differ. */
export function estimateUsd(
  provider: string,
  model: string,
  usage: Record<string, number>,
  ratesJson = process.env.CHATBOT_MODEL_PRICES_JSON,
) {
  if (
    !ratesJson ||
    !Number.isSafeInteger(usage.prompt_tokens) ||
    !Number.isSafeInteger(usage.completion_tokens)
  )
    return null;
  try {
    const rates = JSON.parse(ratesJson)?.[provider + '/' + model];
    if (!rates) return null;
    const {
      inputUsdPerMillion: input,
      outputUsdPerMillion: output,
      cachedInputUsdPerMillion: cachedRate = input,
    } = rates;
    if (![input, output, cachedRate].every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0))
      return null;
    const cached = usage.cached_tokens ?? 0;
    if (cached < 0 || cached > usage.prompt_tokens || usage.completion_tokens < 0) return null;
    return (
      ((usage.prompt_tokens - cached) * input + cached * cachedRate + usage.completion_tokens * output) /
      1_000_000
    );
  } catch {
    return null;
  }
}
