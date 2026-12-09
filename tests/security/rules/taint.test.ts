import { describe, expect, it } from 'vitest';
import { MAX_PER_RULE_PER_FILE } from '../../../server/security/engine';
import { scanOne } from './helpers';

describe('request-derived data tracking', () => {
  it('follows Python assignments through intermediate variables', () => {
    const text =
      'import os\nfrom flask import request\n\ndef run():\n    a = request.args["x"]\n    b = a.strip()\n    os.system("echo " + b)\n';
    const f = scanOne('app.py', text).find(x => x.ruleId === 'ARC-SEC-003');
    expect(f).toMatchObject({ confidence: 'high', lines: [7, 7] });
  });

  it('keeps JavaScript taint inside one function: a same-named variable elsewhere is not tainted', () => {
    const text = [
      "import { exec } from 'child_process';",
      'export function a(req) {',
      '  const target = req.query.t;',
      "  exec('ping ' + target);",
      '}',
      'export function b(config) {',
      '  const target = config.host;',
      "  exec('ping ' + target);",
      '}',
      '',
    ].join('\n');
    const found = scanOne('app.ts', text).filter(x => x.ruleId === 'ARC-SEC-003');
    expect(found.map(f => [f.lines[0], f.confidence])).toEqual([
      [4, 'high'],
      [8, 'medium'],
    ]);
  });

  it('stays bounded with thousands of tainted names', () => {
    const lines = ['import os', 'from flask import request'];
    for (let i = 0; i < 4000; i++) lines.push(`v${i} = request.args["k${i}"]`);
    for (let i = 0; i < 4000; i++) lines.push(`os.system("echo " + v${i})`);
    const started = Date.now();
    const found = scanOne('flood.py', lines.join('\n')).filter(x => x.ruleId === 'ARC-SEC-003');
    expect(found).toHaveLength(MAX_PER_RULE_PER_FILE);
    // generous bound: the point is that the engine does not go quadratic on a hostile file
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
