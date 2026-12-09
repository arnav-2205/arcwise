import { weakAuthentication } from './auth';
import { commandInjection } from './command';
import { codeEval, insecureDeserialization } from './eval';
import { unsafeFileOperation } from './files';
import {
  emptyCatch,
  floatingPromise,
  httpNoTimeout,
  llmNoErrorHandling,
  llmNoMaxTokens,
  llmUnvalidatedJson,
  untestedCentral,
} from './legacy';
import { sensitiveLogging } from './logging';
import { insecureRandomness } from './random';
import { hardcodedSecret } from './secrets';
import { sqlConcat } from './sql';
import { ssrf } from './ssrf';
import type { SecurityRule } from './types';
import { xssSink } from './xss';

export type { SecurityRule, SecurityContext, RuleContext, FileView, Hit } from './types';

/** Every rule, in id order. Adding a rule means adding it here and adding fixtures under fixtures/security/<slug>/. */
export const SECURITY_RULES: readonly SecurityRule[] = [
  hardcodedSecret,
  sqlConcat,
  commandInjection,
  codeEval,
  insecureDeserialization,
  insecureRandomness,
  weakAuthentication,
  unsafeFileOperation,
  xssSink,
  sensitiveLogging,
  ssrf,
  llmNoMaxTokens,
  llmUnvalidatedJson,
  llmNoErrorHandling,
  emptyCatch,
  floatingPromise,
  httpNoTimeout,
  untestedCentral,
];

const byId = new Map(SECURITY_RULES.map(r => [r.id, r]));
const bySlug = new Map(SECURITY_RULES.map(r => [r.slug, r]));

export function ruleById(id: string): SecurityRule | undefined {
  return byId.get(id);
}

export function ruleBySlug(slug: string): SecurityRule | undefined {
  return bySlug.get(slug);
}
