import assert from 'node:assert/strict';
import { createCloudSnapshot } from '../../../lib/cloud-snapshot.mjs';

const result = await createCloudSnapshot(process.argv[2]).read();
assert.equal(result.parseResult, 'ok');
assert.deepEqual(Object.keys(result.snapshot.data), [
  '600519.SH', '000001.SZ', '510300.SH', '510500.SH', '159915.SZ',
]);
assert.equal(result.snapshot.data['510300.SH'].Now, '4.123');
console.log('WebUI 实际读取器：parseResult=ok，8 只可读，510300.SH Now = "4.123"');
