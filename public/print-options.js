// Numeric values keep links from older desktops working.
export function plateOptions(base, name = '', date = '') {
  if (base === '1') base = 'ellipse';
  if (base === '0') base = 'none';
  if (!['ellipse','circle','paw','none'].includes(base)) throw new Error('请选择有效的底座。');
  if (typeof name !== 'string' || typeof date !== 'string') throw new Error('请检查底座文字。');
  name = name.trim();
  if (name && !/^[\u4e00-\u9fffA-Za-z0-9 ._·-]{1,10}$/.test(name)) {
    throw new Error('名字限 10 字，可用中文、英文、数字、空格、点、短横线与下划线。');
  }
  if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000')
      || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date)) {
    throw new Error('请检查纪念日期。');
  }
  if (base === 'none' && (date || name)) throw new Error('请先选择底座，再添加名字或日期。');
  return {base,name,date};
}
