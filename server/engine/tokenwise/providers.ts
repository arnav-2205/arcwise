// Provider hosts and OpenAI-compatible endpoints, shared by the AST and regex detectors.

/** Host patterns for providers reachable through the OpenAI SDK (baseURL) or raw HTTP. Env-var names count as evidence too. */
const COMPAT: [RegExp, string][] = [
  [/openrouter\.ai|OPENROUTER|@openrouter\//i, 'OpenRouter'],
  [/api\.groq\.com|GROQ_API_KEY/, 'Groq'],
  [/api\.together\.xyz|TOGETHER_API_KEY/, 'Together'],
  [/api\.deepseek\.com|DEEPSEEK_API_KEY/, 'DeepSeek'],
  [/api\.mistral\.ai|MISTRAL_API_KEY/, 'Mistral'],
  [/api\.x\.ai|XAI_API_KEY/, 'xAI'],
  [/api\.perplexity\.ai|PERPLEXITY_API_KEY/, 'Perplexity'],
  [/api\.fireworks\.ai|FIREWORKS_API_KEY/, 'Fireworks'],
];

export function compatProvider(text: string): string | null {
  for (const [re, name] of COMPAT) if (re.test(text)) return name;
  return null;
}

/** Provider for a URL's host, or null when the host is not a known LLM provider. */
export function providerForUrl(url: string): string | null {
  const host = /^(?:https?:\/\/)?([^/\s?#:]+)/i.exec(url)?.[1]?.toLowerCase();
  if (!host) return null;
  if (host === 'api.openai.com' || host.endsWith('.openai.azure.com')) return 'OpenAI';
  if (host === 'api.anthropic.com') return 'Anthropic';
  if (host === 'generativelanguage.googleapis.com') return 'Google';
  for (const [re, name] of COMPAT) if (re.test(host)) return name;
  return null;
}

/** URL path that looks like an LLM endpoint on a host we do not know (a self-hosted OpenAI-compatible server). */
export const LLM_PATH = /\/(?:chat\/completions|v1\/messages|completions)\/?(?:[?#].*)?$/;
