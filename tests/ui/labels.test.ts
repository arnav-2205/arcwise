import { describe, expect, it } from 'vitest';
import {
  evidenceOfQuality,
  experimentsOf,
  moneyText,
  priceUnverified,
  recMoney,
  siteCostEvidence,
  validationOutcome,
  volumeBasisText,
} from '../../components/labels';
import { QUALITY_LABEL } from '../../components/theme';
import { cweUrl, DEFAULT_FINDING_QUERY, filterFindings, sortFindings } from '../../components/findings';
import { filterHistory, isSampleRepo, statusInfo } from '../../components/history';
import type { CallSite, Finding, Quality, Recommendation, ValidationReport } from '../../lib/types';

const fmt = (usd: number) => `$${usd.toFixed(2)}`;
const rec = (over: Partial<Recommendation> = {}): Recommendation => ({
  id: 'r1',
  siteId: 's1',
  kind: 'model-fit',
  title: 'Use a smaller model',
  detail: '',
  saving: { low: 10, high: 30 },
  qualityRisk: 'medium',
  status: 'unvalidated',
  change: { del: [], add: [] },
  replayable: true,
  ...over,
});
const site = (over: Partial<CallSite> = {}): CallSite =>
  ({
    id: 's1',
    file: 'a.ts',
    fn: 'classify',
    lines: [1, 2],
    provider: 'OpenAI',
    api: 'chat',
    model: 'gpt-x',
    modelResolved: 'literal',
    inLoop: false,
    maxTokens: null,
    streaming: false,
    tools: false,
    hasTimeout: false,
    hasRetry: false,
    systemPrompt: null,
    inputTokens: 100,
    outputTokens: 10,
    outputTokensSource: 'task-guess',
    callsPerMonth: 10000,
    callsSource: 'default',
    flags: [],
    quality: 'unvalidated',
    ...over,
  }) as CallSite;
const report = (over: Partial<ValidationReport> = {}): ValidationReport => ({
  id: 'v1',
  recId: 'r1',
  siteId: 's1',
  createdAt: '2026-01-01',
  inputsSource: 'uploaded',
  n: 200,
  scoring: 'exact',
  baseline: { model: 'a', costPerCall: 0.01 },
  candidate: { model: 'b', costPerCall: 0.004 },
  meanDiff: 0,
  ci: [-1, 1],
  delta: 2,
  passed: true,
  examples: [],
  errors: 0,
  monthlySaving: 60,
  ...over,
});

const forbidden = /\b(verified|proven)\b/i;

describe('evidence labels', () => {
  it('maps every quality to an honest evidence level and label', () => {
    expect(evidenceOfQuality('proven')).toBe('validated');
    expect(evidenceOfQuality('atrisk')).toBe('failed');
    expect(evidenceOfQuality('inconclusive')).toBe('inconclusive');
    expect(evidenceOfQuality('unvalidated')).toBe('estimated');
    for (const q of Object.keys(QUALITY_LABEL) as Quality[]) expect(QUALITY_LABEL[q]).not.toMatch(forbidden);
  });

  it('labels an estimate as estimated, never verified or proven', () => {
    const m = recMoney(rec());
    expect(m.evidence).toBe('estimated');
    const t = moneyText(m, fmt);
    expect(t).toBe('$10.00 to $30.00 per month, estimated, not yet validated');
    expect(t).not.toMatch(forbidden);
  });

  it('labels a validated saving with its volume basis, and says "assumed" for the default volume', () => {
    const m = recMoney(rec({ status: 'proven' }), report(), null, site());
    expect(m.evidence).toBe('validated');
    const t = moneyText(m, fmt);
    expect(t).toContain('$60.00');
    expect(t).toContain('10,000 calls/month (assumed)');
    expect(t).not.toMatch(forbidden);
  });

  it('uses experiment entries when present', () => {
    const m = recMoney(rec({ status: 'proven' }), null, {
      siteId: 's1',
      recId: 'r1',
      perCallSavingUsd: 0.002,
      callsPerMonth: 5000,
      volumeBasis: 'measured',
      monthlyUsd: 10,
    });
    expect(moneyText(m, fmt)).toBe('$10.00 per month at 5,000 calls/month (from usage data)');
  });

  it('never counts failed or inconclusive savings', () => {
    expect(recMoney(rec({ status: 'atrisk' })).evidence).toBe('failed');
    expect(moneyText(recMoney(rec({ status: 'atrisk' })), fmt)).toMatch(/^Not counted/);
    const inc = recMoney(rec({ status: 'inconclusive' }));
    expect(inc.evidence).toBe('inconclusive');
    expect(moneyText(inc, fmt)).toContain('not counted');
    expect(recMoney(rec({ saving: null })).evidence).toBe('none');
  });

  it('derives validation outcome from decision or passed', () => {
    expect(validationOutcome(report())).toBe('validated');
    expect(validationOutcome(report({ passed: false }))).toBe('failed');
    expect(validationOutcome({ ...report(), decision: 'inconclusive' } as ValidationReport)).toBe('inconclusive');
  });

  it('treats cost as measured only when volume and output tokens come from usage', () => {
    expect(siteCostEvidence(site())).toBe('estimated');
    expect(siteCostEvidence(site({ callsSource: 'usage' }))).toBe('estimated');
    expect(siteCostEvidence(site({ callsSource: 'usage', outputTokensSource: 'usage' }))).toBe('measured');
  });

  it('describes volume bases', () => {
    expect(volumeBasisText('default', 10000)).toBe('at 10,000 calls/month (assumed)');
    expect(volumeBasisText('user', 50)).toBe('at 50 calls/month (set by you)');
    expect(volumeBasisText('unknown', null)).toBe('at an unrecorded monthly volume');
  });

  it('detects an unverified price from optional fields or flags, tolerating absence', () => {
    expect(priceUnverified(site())).toBe(false);
    expect(priceUnverified(site({ flags: ['Price unverified'] }))).toBe(true);
    expect(priceUnverified({ ...site(), priceStatus: 'unverified' } as CallSite)).toBe(true);
  });

  it('reads experiments defensively', () => {
    expect(experimentsOf({})).toEqual([]);
    expect(experimentsOf({ validatedSavings: [{ siteId: 's', perCallSavingUsd: 1 }, { bad: true }] })).toHaveLength(1);
  });
});

describe('findings', () => {
  const f = (over: Partial<Finding>): Finding => ({
    id: 'f',
    rule: 'r',
    title: 't',
    severity: 'low',
    confidence: 'low',
    category: 'c',
    source: 'rule',
    file: 'a.ts',
    lines: [1, 1],
    evidence: [],
    why: '',
    ...over,
  });
  const list = [
    f({ id: '1', severity: 'high', kind: 'confirmed', ruleId: 'ARC-SEC-004', cwe: 'CWE-798', title: 'Hard-coded key' }),
    f({ id: '2', severity: 'critical', kind: 'potential', title: 'SQL injection', file: 'db.ts' }),
    f({ id: '3', severity: 'low', source: 'llm', title: 'Missing timeout' }),
  ];
  it('filters by severity, kind, source and text (rule id and CWE included)', () => {
    const q = DEFAULT_FINDING_QUERY;
    expect(filterFindings(list, q, () => false).map(x => x.id)).toEqual(['2', '1', '3']);
    expect(filterFindings(list, { ...q, kind: 'confirmed' }, () => false).map(x => x.id)).toEqual(['1']);
    expect(filterFindings(list, { ...q, source: 'llm' }, () => false).map(x => x.id)).toEqual(['3']);
    expect(filterFindings(list, { ...q, text: 'cwe-798' }, () => false).map(x => x.id)).toEqual(['1']);
    expect(filterFindings(list, { ...q, text: 'arc-sec' }, () => false).map(x => x.id)).toEqual(['1']);
    expect(filterFindings(list, q, x => x.id === '2').map(x => x.id)).toEqual(['1', '3']);
    expect(filterFindings(list, q, () => false, 'db.ts').map(x => x.id)).toEqual(['2']);
  });
  it('sorts by file and rule', () => {
    expect(sortFindings(list, 'file').map(x => x.id)).toEqual(['1', '3', '2']);
    expect(sortFindings(list, 'rule')[0].id).toBe('1');
  });
  it('links CWE ids', () => {
    expect(cweUrl('CWE-798')).toBe('https://cwe.mitre.org/data/definitions/798.html');
    expect(cweUrl('nope')).toBeNull();
    expect(cweUrl(undefined)).toBeNull();
  });
});

describe('history', () => {
  const list = [
    { repo: 'acme/api', branch: 'main', status: 'done' },
    { repo: 'acme/web', branch: 'dev', status: 'failed' },
    { repo: 'sample/helpdesk', branch: 'main', status: 'running' },
    { repo: 'other/x', branch: 'main', status: 'cancelled' },
  ];
  it('filters by text and status', () => {
    expect(filterHistory(list, { text: 'acme', status: 'all' })).toHaveLength(2);
    expect(filterHistory(list, { text: '', status: 'failed' }).map(x => x.repo)).toEqual(['acme/web']);
    expect(filterHistory(list, { text: '', status: 'active' }).map(x => x.repo)).toEqual(['sample/helpdesk']);
    expect(filterHistory(list, { text: 'dev', status: 'all' }).map(x => x.repo)).toEqual(['acme/web']);
    expect(filterHistory(list, { text: '', status: 'cancelled' })).toHaveLength(1);
  });
  it('labels statuses, including unknown future ones, and samples', () => {
    expect(statusInfo('done')).toEqual({ cls: 'proven', label: 'Ready' });
    expect(statusInfo('cancelled').label).toBe('Cancelled');
    expect(statusInfo('paused')).toEqual({ cls: 'unvalidated', label: 'Paused' });
    expect(isSampleRepo('sample/helpdesk')).toBe(true);
    expect(isSampleRepo('acme/api')).toBe(false);
  });
});
