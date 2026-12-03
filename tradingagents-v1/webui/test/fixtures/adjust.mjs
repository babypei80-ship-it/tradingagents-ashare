// 构造最小的通达信除权除息文件与财务文件。
export function gpRecords(records) {
  const buffer = Buffer.alloc(records.length * 13);
  for (const [index, [type, date, cash, bonus]] of records.entries()) {
    const pos = index * 13;
    buffer.writeUInt8(type, pos);
    buffer.writeUInt32LE(date, pos + 1);
    buffer.writeFloatLE(cash, pos + 5);
    buffer.writeFloatLE(bonus, pos + 9);
  }
  return buffer;
}

export function financeRecords(period, records) {
  const start = 20 + 11 * records.length;
  const size = 238 * 4;
  const buffer = Buffer.alloc(start + size * records.length);
  buffer.writeUInt32LE(period, 2);
  buffer.writeUInt16LE(records.length, 6);
  buffer.writeUInt32LE(size, 12);
  for (const [index, [code, shares]] of records.entries()) {
    const pos = 20 + index * 11, offset = start + size * index;
    buffer.write(code, pos, 6, 'ascii');
    buffer.writeUInt32LE(offset, pos + 7);
    buffer.writeFloatLE(shares, offset + 237 * 4);
  }
  return buffer;
}
