// The SystemVerilog gap survey (docs/SV-GAPS.md) as a ratchet: one small
// self-checking program per feature in sv-gaps/probes.txt, and what owaveform
// does with each today in sv-gaps/status.json. A probe that starts working
// fails this test until its status is moved to "ok", so the survey cannot go
// stale; one that stops working fails it too.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { OWAVEFORM_VERSION, ProjectError, simulateProject } from '../src/index.js';

type Status = 'ok' | 'wrong' | 'refused' | 'crash';

const dir = fileURLToPath(new URL('./sv-gaps/', import.meta.url));
const probes = readFileSync(dir + 'probes.txt', 'utf8')
  .split(/^### /m)
  .slice(1)
  .map((chunk) => {
    const nl = chunk.indexOf('\n');
    const [name, area] = chunk
      .slice(0, nl)
      .split('|')
      .map((s) => s.trim());
    const body = chunk.slice(nl + 1);
    const expected = /^\/\/EXPECT: (.*)$/m.exec(body)?.[1] ?? '';
    return { name, area, expected, source: body.replace(/^\/\/EXPECT:.*\n/m, '') };
  });

function run(probe: { expected: string; source: string }): Status {
  let printed: string;
  try {
    const res = simulateProject(
      {
        manifest: { version: 1, owaveform: OWAVEFORM_VERSION, files: ['t.sv'], top: 'tb' },
        files: { 't.sv': probe.source },
      },
      { sim: { maxTime: 1000 } },
    );
    printed = res.sim.output.join('|').trim();
  } catch (e) {
    // a refusal is an error owaveform raises on purpose
    const refusal =
      e instanceof ProjectError || (e instanceof Error && /^unsupported /.test(e.message));
    return refusal ? 'refused' : 'crash';
  }
  return probe.expected === '(n/a)' || printed === probe.expected ? 'ok' : 'wrong';
}

const statusPath = dir + 'status.json';
const recorded = JSON.parse(readFileSync(statusPath, 'utf8')) as Record<string, Status>;

describe('SystemVerilog gap survey', () => {
  const measured: Record<string, Status> = {};
  for (const p of probes) measured[p.name] = run(p);

  if (process.env.SV_GAPS_WRITE) {
    writeFileSync(statusPath, JSON.stringify(measured, null, 2) + '\n');
  }

  it('has a recorded status for every probe, and no others', () => {
    expect(Object.keys(recorded).sort()).toEqual(probes.map((p) => p.name).sort());
  });

  for (const p of probes) {
    it(`${p.area}: ${p.name} is ${recorded[p.name]}`, () => {
      expect(measured[p.name]).toBe(recorded[p.name]);
    });
  }
});
