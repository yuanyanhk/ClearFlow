import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import ExcelJS from 'exceljs';
import {
  SAMPLE_COFFEE_BILL_PNG_BUFFER,
  SAMPLE_COFFEE_BILL_PNG_DATA_URL,
  SAMPLE_PET_BILL_PNG_DATA_URL,
} from '../fixtures/billScreenshots.ts';
import {
  buildSuishoujiSampleBuffer,
  SUISHOUJI_SAMPLE_EXPECTED,
  SUISHOUJI_SAMPLE_ROWS,
} from '../fixtures/suishoujiSample.ts';

describe('Synthetic anonymized fixtures', () => {
  it('builds a valid 5-sheet Suishouji-format xlsx with trailing whitespace, float artifacts, multi-currency, and signed adjustments', async () => {
    const buffer = await buildSuishoujiSampleBuffer();
    assert.ok(buffer.byteLength > 1000);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as unknown as Parameters<typeof wb.xlsx.load>[0]);

    const sheetNames = wb.worksheets.map((ws) => ws.name);
    assert.deepEqual(sheetNames, ['支出', '收入', '转账', '余额变更', '负债变更']);

    let totalRows = 0;
    for (const ws of wb.worksheets) {
      totalRows += Math.max(0, ws.rowCount - 1);
    }
    assert.equal(totalRows, SUISHOUJI_SAMPLE_ROWS.length);
    assert.equal(totalRows, SUISHOUJI_SAMPLE_EXPECTED.totalImported);

    const expenseSheet = wb.getWorksheet('支出');
    assert.ok(expenseSheet);
    // Verify trailing whitespace preserved in raw fixture cell
    assert.equal(expenseSheet.getRow(2).getCell(4).value, '水果零食  ');
    assert.equal(expenseSheet.getRow(2).getCell(7).value, 19.899999999999999);
  });

  it('builds valid minimal PNG buffers and base64 data URLs for bill screenshot tests', () => {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.ok(SAMPLE_COFFEE_BILL_PNG_BUFFER.subarray(0, 8).equals(pngSig));
    assert.ok(SAMPLE_COFFEE_BILL_PNG_DATA_URL.startsWith('data:image/png;base64,'));
    assert.ok(SAMPLE_PET_BILL_PNG_DATA_URL.startsWith('data:image/png;base64,'));
  });
});
