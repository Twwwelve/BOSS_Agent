import test from 'node:test';
import assert from 'node:assert/strict';
import { attachSalaryFonts, sampleSalaryFonts } from '../../extension/capture/salary-fonts.js';

test('font binding removes internal CSS hints, preserves raw digits, and never guesses unknown fonts', () => {
  const data = { jobs: [{ salary: '\ue034\ue031K', _salary_style: 'known' }, { salary: '\ue031K', _salary_style: 'new' }, { salary: '100元/天' }] };
  const result = attachSalaryFonts(data, [{ style: 'known', id: 'testhash', chars: '\ue031', png: 'data' }]);
  assert.equal(result.jobs[0].salary_font, 'testhash');
  assert.equal(result.jobs[0].salary, '\ue034\ue031K');
  assert.equal(result.jobs[1].salary_font, '');
  assert.equal(result.jobs[2].salary, '100元/天');
  assert.ok(!JSON.stringify(result).includes('_salary_style'));
  assert.ok(!('style' in result.salary_fonts[0]));
});

test('unavailable fonts remain pending rather than generating a default mapping', async () => {
  globalThis.document = { fonts: { load: async () => { throw new Error('unavailable'); } } };
  assert.deepEqual(await sampleSalaryFonts([{ style: JSON.stringify(['test-font', '400', 'normal']), raw: '\ue031' }]), []);
});
