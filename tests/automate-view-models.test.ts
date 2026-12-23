// Automate view: the job model override comes from the model catalog
// (GET /api/providers/models) with a free-text fallback, not a hard-coded list.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(__dirname, '../packages/web/ui/src/views/automate-view.ts'), 'utf-8');

describe('automate view model override', () => {
  it('loads model ids from the catalog endpoint', () => {
    expect(source).toContain("'/api/providers/models'");
    expect(source).toContain('modelOptions');
  });

  it('drops the hard-coded model options', () => {
    for (const id of ['gpt-4o-mini', 'claude-sonnet-4-20250514', 'claude-opus-4-20250514', 'claude-3-5-haiku-20241022']) {
      expect(source).not.toContain(`<option value="${id}"`);
    }
  });

  it('keeps a free-text input backed by a datalist and an empty default', () => {
    const start = source.indexOf('id="job-form-model"');
    expect(start).toBeGreaterThan(-1);
    const field = source.slice(source.lastIndexOf('<', start), source.indexOf('</datalist>', start));
    expect(field).toMatch(/^<input/);
    expect(field).toContain('list="job-form-model-options"');
    expect(field).toContain('<datalist id="job-form-model-options">');
    // Empty input still means "use the runtime default".
    expect(source).toContain('model: this.formModel.trim() || undefined');
  });
});
